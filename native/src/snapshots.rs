use std::io::Write;

use base64::Engine;
use base64::engine::general_purpose::{GeneralPurpose, GeneralPurposeConfig, STANDARD};
use flate2::Compression;
use flate2::write::ZlibEncoder;
use serde_json::{Value, json};

use crate::archive::UNPACKED;
use crate::envelope::{content_digest, verify};
use crate::files::Store;
use crate::inflate::{Inflated, inflate};
use crate::journal::{Change, commit};
use crate::text::canonical;
use crate::values::is_truthy;
use crate::{Error, Refused};

const INDEX: &str = "_snapshot:index";
pub const AUTOMATIC_KEPT: usize = 5;

// Read as the Python side reads it: padding required, trailing bits ignored.
const LENIENT: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
);

fn snapshot_key(id: &str) -> String {
    format!("_snapshot:{id}")
}

pub fn packed(capture: &Value) -> Result<Value, Error> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(canonical(capture)?.as_bytes())?;
    Ok(json!({ "deflated": STANDARD.encode(encoder.finish()?) }))
}

pub fn unpacked(stored: &Value) -> Option<Value> {
    let Some(text) = stored.get("deflated").and_then(Value::as_str) else {
        return Some(stored.clone());
    };
    let data = LENIENT.decode(text).ok()?;
    match inflate(&data, true, UNPACKED).ok()? {
        Inflated::Whole(out) => serde_json::from_slice(&out).ok(),
        _ => None,
    }
}

fn is_capture(raw: &Value) -> bool {
    raw.get("manifest").is_some_and(Value::is_object)
        && raw.get("entries").is_some_and(Value::is_object)
}

/// The kept, then the dropped: manual ones are always kept.
pub fn rotated(index: Vec<Value>) -> (Vec<Value>, Vec<Value>) {
    let mut automatic = 0;
    index.into_iter().partition(|info| {
        let manual = info.get("kind").and_then(Value::as_str) == Some("manual");
        let keep = manual || automatic < AUTOMATIC_KEPT;
        automatic += usize::from(!manual);
        keep
    })
}

fn to_float(value: Option<&Value>) -> Result<f64, Error> {
    value.and_then(Value::as_f64).ok_or(Error::Invalid)
}

pub fn random_bytes(count: usize) -> Vec<u8> {
    let mut bytes = vec![0; count];
    getrandom::fill(&mut bytes).expect("the system has a random source");
    bytes
}

/// Times in milliseconds, sizes in bytes.
pub struct Snapshots<'a, S: Store + ?Sized> {
    pub store: &'a S,
    pub product: &'a str,
    pub now: i64,
    pub minimum_gap: f64,
    pub warn_at: f64,
    pub random: &'a dyn Fn(usize) -> Vec<u8>,
}

impl<S: Store + ?Sized> Snapshots<'_, S> {
    pub fn index(&self) -> Result<Vec<Value>, Error> {
        let listed = match self.store.read(INDEX)? {
            Some(Value::Array(listed)) => listed,
            _ => Vec::new(),
        };
        let is_info = |info: &Value| info.get("id").is_some_and(Value::is_string);
        Ok(listed.into_iter().filter(is_info).collect())
    }

    pub fn read(&self, id: &str) -> Result<Value, Error> {
        let Some(stored) = self.store.read(&snapshot_key(id))? else {
            return Err(Refused::new("unknown-snapshot").with("id", id).into());
        };
        let corrupt = || Refused::new("corrupt").with("id", id);
        let raw = unpacked(&stored).filter(is_capture).ok_or_else(corrupt)?;
        match verify(&raw, &[self.product], None) {
            Err(Error::Refused(refused)) => Err(corrupt().with("code", refused.code).into()),
            other => other.map(|()| raw),
        }
    }

    fn is_too_soon(&self, index: &[Value]) -> Result<bool, Error> {
        let automatic =
            |info: &&Value| info.get("kind").and_then(Value::as_str) == Some("automatic");
        let Some(last) = index.iter().find(automatic) else {
            return Ok(false);
        };
        Ok((self.now as f64) - to_float(last.get("createdAt"))? < self.minimum_gap)
    }

    fn save(
        &self,
        kind: &str,
        capture: &Value,
        index: Vec<Value>,
        counts: Value,
    ) -> Result<Value, Error> {
        let id: String = (self.random)(8)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        self.store.write(&snapshot_key(&id), &packed(capture)?)?;
        self.read(&id)?;
        let info = json!({
            "id": id,
            "kind": kind,
            "createdAt": self.now,
            "watermark": capture["manifest"].get("watermark").ok_or(Error::Invalid)?,
            "size": canonical(capture)?.len(),
            "counts": counts,
            "digest": content_digest(capture)?,
        });
        let (kept, dropped) = rotated([vec![info.clone()], index].concat());
        let mut changes = vec![Change::write(INDEX, Value::Array(kept.clone()))];
        changes.extend(
            dropped
                .iter()
                .map(|old| Change::remove(snapshot_key(old["id"].as_str().unwrap_or_default()))),
        );
        commit(self.store, &changes)?;
        let total = kept
            .iter()
            .map(|item| to_float(item.get("size")))
            .sum::<Result<f64, Error>>()?;
        if total > self.warn_at {
            let size = if total.fract() == 0.0 {
                json!(total as u64)
            } else {
                json!(total)
            };
            return Ok(json!({ "taken": info, "warning": { "size": size } }));
        }
        Ok(json!({ "taken": info }))
    }

    /// Answers `{taken}` or, for an automatic one too soon or with nothing changed, `{skipped}`.
    pub fn take(
        &self,
        kind: &str,
        counts: Option<Value>,
        capture: impl FnOnce() -> Result<Value, Error>,
    ) -> Result<Value, Error> {
        let index = self.index()?;
        if kind == "automatic" && self.is_too_soon(&index)? {
            return Ok(json!({ "skipped": "too-soon" }));
        }
        let captured = capture()?;
        let digest = content_digest(&captured)?;
        let unchanged = index
            .first()
            .and_then(|first| first.get("digest")?.as_str())
            == Some(&digest);
        if kind == "automatic" && unchanged {
            return Ok(json!({ "skipped": "unchanged" }));
        }
        let counts = counts
            .filter(|counts| is_truthy(Some(counts)))
            .unwrap_or_else(|| json!({}));
        self.save(kind, &captured, index, counts)
    }

    pub fn remove(&self, id: &str) -> Result<(), Error> {
        let index = self.index()?;
        let named = |info: &Value| info["id"].as_str() == Some(id);
        if !index.iter().any(named) {
            return Err(Refused::new("unknown-snapshot").with("id", id).into());
        }
        let kept = index.into_iter().filter(|info| !named(info)).collect();
        commit(
            self.store,
            &[
                Change::write(INDEX, Value::Array(kept)),
                Change::remove(snapshot_key(id)),
            ],
        )
    }

    /// `capture` must be partial: what does not read is named in its manifest.
    pub fn safety(
        &self,
        kind: &str,
        skip: bool,
        capture: impl FnOnce() -> Result<Value, Error>,
    ) -> Result<(), Error> {
        if skip {
            return Ok(());
        }
        match self.take(kind, None, capture) {
            Err(Error::Refused(refused)) => Err(Refused::new("safety-failed")
                .with("code", refused.code)
                .into()),
            other => other.map(drop),
        }
    }
}
