//! What the tests share: draws that are the same every time, a store that stops writing part
//! way, and folder contents to compare.
#![allow(dead_code)]

use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::Path;

use indexmap::IndexMap;
use serde_json::{Map, Value};
use shelveslabs_data::{
    Dataset, Durability, Error, Records, Scope, Stamp, Store, history_dataset, unpacked,
};
use tempfile::TempDir;

/// Whole numbers from a seed, the same every time.
pub struct Draws(u64);

const CHARS: &[char] = &[
    'a', 'Z', '0', ' ', '"', '\\', '\n', '\t', '\u{1}', '\u{7f}', 'é', '中', '😀', '\u{2028}',
];

impl Draws {
    pub fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1)
    }

    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    pub fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }

    /// Any finite float, from its bits.
    pub fn float(&mut self) -> f64 {
        let value = f64::from_bits(self.next());
        if value.is_finite() {
            value
        } else {
            self.float()
        }
    }

    pub fn text(&mut self) -> String {
        (0..self.below(8))
            .map(|_| CHARS[self.below(CHARS.len() as u64) as usize])
            .collect()
    }

    fn number(&mut self) -> Value {
        match self.below(4) {
            0 => Value::from(self.next() as i64),
            1 => Value::from(self.below(1000) as f64 / 8.0),
            _ => Value::from(self.float()),
        }
    }

    fn object(&mut self, depth: u32) -> Value {
        let fields = (0..self.below(4)).map(|_| (self.text(), self.value(depth + 1)));
        Value::Object(fields.collect::<Map<_, _>>())
    }

    /// A JSON value at most three levels deep.
    pub fn value(&mut self, depth: u32) -> Value {
        let kinds = if depth > 2 { 4 } else { 6 };
        match self.below(kinds) {
            0 => Value::Null,
            1 => Value::Bool(self.below(2) == 1),
            2 => self.number(),
            3 => Value::String(self.text()),
            4 => Value::Array((0..self.below(4)).map(|_| self.value(depth + 1)).collect()),
            _ => self.object(depth),
        }
    }
}

/// Records whose writes and removals stop after a number of them, as a process cut there would.
pub struct Cut {
    pub records: Records,
    pub left: Cell<u32>,
}

impl Cut {
    fn spend(&self) -> Result<(), Error> {
        let left = self.left.get();
        if left == 0 {
            return Err(io::Error::from(io::ErrorKind::StorageFull).into());
        }
        self.left.set(left - 1);
        Ok(())
    }
}

impl Store for Cut {
    fn folder(&self) -> &Path {
        self.records.folder()
    }

    fn read(&self, key: &str) -> Result<Option<Value>, Error> {
        self.records.read(key)
    }

    fn write(&self, key: &str, value: &Value) -> Result<(), Error> {
        self.spend()?;
        self.records.write(key, value)
    }

    fn remove(&self, key: &str, lasting: bool) -> Result<(), Error> {
        self.spend()?;
        self.records.remove(key, lasting)
    }

    fn has(&self, key: &str) -> Result<bool, Error> {
        self.records.has(key)
    }

    fn stamp(&self, key: &str) -> Option<Stamp> {
        self.records.stamp(key)
    }

    fn sizes(&self) -> Result<IndexMap<String, usize>, Error> {
        self.records.sizes()
    }
}

/// Every file of a folder with its bytes.
pub fn files(folder: &Path) -> BTreeMap<String, Vec<u8>> {
    let entries = fs::read_dir(folder).unwrap().map(|entry| entry.unwrap());
    entries
        .map(|entry| {
            (
                entry.file_name().into_string().unwrap(),
                fs::read(entry.path()).unwrap(),
            )
        })
        .collect()
}

/// A new folder with the same files.
pub fn copy_of(folder: &Path) -> TempDir {
    let copy = TempDir::new().unwrap();
    for (name, data) in files(folder) {
        fs::write(copy.path().join(name), data).unwrap();
    }
    copy
}

fn has(name: &'static str) -> impl Fn(&Value) -> bool + Send + Sync {
    move |value| value.get(name).is_some_and(Value::is_string)
}

fn chars(value: &Value) -> usize {
    value["text"]
        .as_str()
        .map_or(0, |text| text.chars().count())
}

fn longer(current: Option<&Value>, incoming: &Value) -> Value {
    match current {
        Some(current) if chars(current) > chars(incoming) => current.clone(),
        _ => incoming.clone(),
    }
}

fn theme(value: &Value) -> Value {
    let dark = value
        .get("dark")
        .is_some_and(|dark| !matches!(dark, Value::Null | Value::Bool(false)));
    serde_json::json!({ "theme": if dark { "dark" } else { "light" } })
}

/// The datasets the operation fixtures use; the TypeScript and Python tests declare the same.
pub fn catalog() -> Vec<Dataset> {
    vec![
        Dataset::new(
            "settings",
            2,
            Scope::Device,
            Durability::Essential,
            has("theme"),
        )
        .migration(1, theme),
        Dataset::new(
            "notes",
            1,
            Scope::Account,
            Durability::Essential,
            has("text"),
        )
        .merge(longer),
        Dataset::new("tokens", 1, Scope::Device, Durability::Secret, has("text")),
        Dataset::new("cache", 1, Scope::Device, Durability::Cache, has("text")),
        history_dataset("usage", &["battery"], None),
    ]
}

/// Bytes that count up from 1 on each call, so every snapshot id differs and repeats match.
pub fn counting_random() -> impl Fn(usize) -> Vec<u8> + Send + Sync {
    let calls = std::sync::atomic::AtomicU8::new(0);
    move |size| {
        let at = calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
        vec![at; size]
    }
}

/// A stored value as the tests compare it: a snapshot by the capture it holds, since its deflated
/// bytes depend on the compressor.
pub fn held(key: &str, value: Value) -> Value {
    if !key.starts_with("_snapshot:") || !value.get("deflated").is_some_and(Value::is_string) {
        return value;
    }
    unpacked(&value).unwrap_or(value)
}
