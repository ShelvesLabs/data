use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::files::{Records, Stamp, Store, sync_folder};
use crate::text::{compact, same, sha256};
use crate::{Error, Refused};

pub(crate) const JOURNAL: &str = "_journal";
const STAGED: &str = "_staged:";

// The journal of a commit that failed and could not be undone, by folder. It is never finished, as
// its caller may write the same again.
static REFUSED_JOURNALS: Mutex<BTreeMap<PathBuf, Stamp>> = Mutex::new(BTreeMap::new());

fn find_refused(folder: &Path) -> Option<Stamp> {
    REFUSED_JOURNALS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(folder)
        .copied()
}

fn remember_refused(store: &(impl Store + ?Sized), stamp: Option<Stamp>) {
    if let Some(stamp) = stamp {
        let mut refused = REFUSED_JOURNALS
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        refused.insert(store.folder().to_path_buf(), stamp);
    }
}

fn forget_refused(folder: &Path) {
    REFUSED_JOURNALS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(folder);
}

#[derive(Clone, Debug, PartialEq)]
pub struct Change {
    pub key: String,
    pub value: Option<Value>,
}

impl Change {
    pub fn write(key: impl Into<String>, value: Value) -> Self {
        Self {
            key: key.into(),
            value: Some(value),
        }
    }

    pub fn remove(key: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            value: None,
        }
    }

    pub fn parse(raw: &Value) -> Result<Self, Refused> {
        let key = raw.get("key").and_then(Value::as_str);
        let key = key.ok_or_else(|| Refused::new("invalid-value").with("reason", "change"))?;
        Ok(Self {
            key: key.to_string(),
            value: raw.get("value").cloned(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    None,
    Finished,
    RolledBack,
}

impl Recovery {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Finished => "finished",
            Self::RolledBack => "rolled-back",
        }
    }
}

fn build_entry(store: &(impl Store + ?Sized), at: usize, change: &Change) -> Result<Value, Error> {
    let before = match store.read(&change.key) {
        Ok(Some(value)) => json!({ "value": value }),
        Ok(None) => json!({}),
        // A corrupt value can still be written over.
        Err(error) if error.has_code("corrupt") => json!({}),
        Err(error) => return Err(error),
    };
    let mut entry = Map::new();
    entry.insert("key".into(), change.key.clone().into());
    if let Some(value) = &change.value {
        entry.insert("staged".into(), format!("{STAGED}{at}").into());
        entry.insert("sum".into(), sha256(&compact(value)?).into());
    }
    entry.insert("before".into(), before);
    Ok(Value::Object(entry))
}

fn apply_changes(store: &(impl Store + ?Sized), changes: &[Change]) -> Result<(), Error> {
    for change in changes {
        match &change.value {
            Some(value) => store.write(&change.key, value)?,
            None => store.remove(&change.key, true)?,
        }
    }
    Ok(())
}

fn clear_staged(store: &(impl Store + ?Sized)) -> Result<(), Error> {
    for key in store.sizes()?.keys().filter(|key| key.starts_with(STAGED)) {
        store.remove(key, false)?;
    }
    Ok(())
}

// The commit ends with its journal; staged values that would not go wait for the next one.
fn remove_journal(store: &(impl Store + ?Sized)) -> Result<(), Error> {
    let removed = store
        .remove(JOURNAL, true)
        .and_then(|()| clear_staged(store));
    if let Err(error) = removed {
        if !error.is_io() || store.has(JOURNAL)? {
            return Err(error);
        }
        // Gone but not synced, it could be back after a power cut, in need of what it names.
        let _ = sync_folder(store.folder());
    }
    forget_refused(store.folder());
    Ok(())
}

fn undo_recorded(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<(), Error> {
    let recorded = read_entries(store)?.map_or(Value::Null, Value::Array);
    if same(&recorded, &Value::Array(entries.to_vec()))? {
        undo_entries(store, entries)?;
    }
    Ok(())
}

fn undo_failed(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<(), Error> {
    let stamp = store.stamp(JOURNAL);
    let outcome = match stamp {
        None => clear_staged(store),
        Some(_) => undo_recorded(store, entries),
    };
    match outcome {
        Err(error) if error.is_io() || error.is_refused() => {
            remember_refused(store, stamp);
            Ok(())
        }
        other => other,
    }
}

fn write_changes(
    store: &(impl Store + ?Sized),
    changes: &[Change],
    entries: &[Value],
) -> Result<(), Error> {
    for (at, change) in changes.iter().enumerate() {
        if let Some(value) = &change.value {
            store.write(&format!("{STAGED}{at}"), value)?;
        }
    }
    store.write(JOURNAL, &json!({ "step": "apply", "entries": entries }))?;
    apply_changes(store, changes)?;
    remove_journal(store)
}

/// Applies every change or none; [`recover`] finishes one cut by a stop.
pub fn commit(store: &(impl Store + ?Sized), changes: &[Change]) -> Result<(), Error> {
    let entries = changes
        .iter()
        .enumerate()
        .map(|(at, change)| build_entry(store, at, change))
        .collect::<Result<Vec<_>, _>>()?;
    write_changes(store, changes, &entries).or_else(|error| {
        undo_failed(store, &entries)?;
        Err(error)
    })
}

fn read_staged(store: &(impl Store + ?Sized), entry: &Value) -> Result<Option<Change>, Error> {
    let key = entry["key"].as_str().unwrap_or_default();
    let Some(staged) = entry.get("staged") else {
        return Ok(Some(Change::remove(key)));
    };
    let read = match staged.as_str() {
        Some(staged) => store.read(staged),
        None => return Ok(None),
    };
    let value = match read {
        Err(error) if error.is_refused() => return Ok(None),
        other => other?,
    };
    let Some(value) = value else {
        return Ok(None);
    };
    let intact =
        entry.get("sum").and_then(Value::as_str) == Some(sha256(&compact(&value)?).as_str());
    Ok(intact.then(|| Change::write(key, value)))
}

fn is_entry(entry: &Value) -> bool {
    // A journal without `before` still reads; its commit then rolls back without undoing.
    entry.get("key").is_some_and(Value::is_string)
        && entry.get("before").is_none_or(Value::is_object)
}

fn parse_entries(journal: &Value) -> Option<Vec<Value>> {
    let entries = journal.get("entries")?.as_array()?;
    entries.iter().all(is_entry).then(|| entries.clone())
}

fn is_applied(store: &(impl Store + ?Sized), change: &Change) -> Result<bool, Error> {
    let stored = match store.read(&change.key) {
        Err(error) if error.is_refused() => return Ok(false),
        other => other?,
    };
    if stored.is_some() != change.value.is_some() {
        return Ok(false);
    }
    let null = Value::Null;
    same(
        stored.as_ref().unwrap_or(&null),
        change.value.as_ref().unwrap_or(&null),
    )
}

// Skips what is already there: writing over an equal value would need room for both.
fn apply_missing(store: &(impl Store + ?Sized), changes: Vec<Change>) -> Result<(), Error> {
    // Whoever wrote what is there, the journal included, may not have synced it.
    sync_folder(store.folder())?;
    let mut last = IndexMap::new();
    for change in changes {
        last.insert(change.key.clone(), change);
    }
    let mut pending = Vec::new();
    for change in last.into_values() {
        if !is_applied(store, &change)? {
            pending.push(change);
        }
    }
    apply_changes(store, &pending)
}

// Staged values go first and the keys go back last to first, so none needs more room.
fn undo_entries(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<(), Error> {
    clear_staged(store)?;
    let befores = entries.iter().rev().filter_map(|entry| {
        let before = entry.get("before")?;
        let key = entry["key"].as_str().unwrap_or_default().to_string();
        Some(Change {
            key,
            value: before.get("value").cloned(),
        })
    });
    apply_missing(store, befores.collect())?;
    remove_journal(store)
}

fn replay_entries(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<bool, Error> {
    let staged = entries
        .iter()
        .map(|entry| read_staged(store, entry))
        .collect::<Result<Vec<_>, _>>()?;
    let Some(changes) = staged.into_iter().collect::<Option<Vec<_>>>() else {
        return Ok(false);
    };
    match apply_missing(store, changes) {
        Err(error) if error.is_io() => return Ok(false),
        other => other?,
    }
    remove_journal(store)?;
    Ok(true)
}

fn read_entries(store: &(impl Store + ?Sized)) -> Result<Option<Vec<Value>>, Error> {
    match store.read(JOURNAL) {
        Ok(journal) => Ok(journal.as_ref().and_then(parse_entries)),
        Err(error) if error.is_refused() => Ok(None),
        Err(error) => Err(error),
    }
}

// Syncs first: staged values may go only once the journal is gone for good.
fn clear_leftovers(records: &Records) -> Result<(), Error> {
    if records.sizes()?.keys().any(|key| key.starts_with(STAGED)) {
        sync_folder(records.folder())?;
        clear_staged(records)?;
    }
    Ok(())
}

/// Finishes a commit cut by a stop, or rolls it back when a staged value is gone or does not fit.
pub fn recover(records: &Records) -> Result<Recovery, Error> {
    if !records.has(JOURNAL)? {
        match clear_leftovers(records) {
            Err(error) if !error.is_io() => return Err(error),
            _ => return Ok(Recovery::None),
        }
    }
    let Some(entries) = read_entries(records)? else {
        remove_journal(records)?;
        return Ok(Recovery::RolledBack);
    };
    let refused = find_refused(records.folder());
    if refused.is_none_or(|stamp| Some(stamp) != records.stamp(JOURNAL))
        && replay_entries(records, &entries)?
    {
        return Ok(Recovery::Finished);
    }
    undo_entries(records, &entries)?;
    Ok(Recovery::RolledBack)
}

struct RecordsBefore {
    records: Records,
    failure: Refused,
    held: IndexMap<String, Value>,
}

impl RecordsBefore {
    fn new(records: Records, failure: Refused) -> Result<Self, Error> {
        let entries = read_entries(&records)?.unwrap_or_default();
        let held = entries.iter().filter_map(|entry| {
            let key = entry["key"].as_str()?.to_string();
            Some((key, entry.get("before")?.clone()))
        });
        Ok(Self {
            held: held.collect(),
            records,
            failure,
        })
    }
}

impl Store for RecordsBefore {
    fn folder(&self) -> &Path {
        self.records.folder()
    }

    fn read(&self, key: &str) -> Result<Option<Value>, Error> {
        match self.held.get(key) {
            Some(before) => Ok(before.get("value").cloned()),
            None => self.records.read(key),
        }
    }

    fn write(&self, _: &str, _: &Value) -> Result<(), Error> {
        Err(self.failure.clone().into())
    }

    fn remove(&self, _: &str, _: bool) -> Result<(), Error> {
        Err(self.failure.clone().into())
    }

    fn has(&self, key: &str) -> Result<bool, Error> {
        match self.held.get(key) {
            Some(before) => Ok(before.get("value").is_some()),
            None => self.records.has(key),
        }
    }

    fn stamp(&self, key: &str) -> Option<Stamp> {
        self.records.stamp(key)
    }

    fn sizes(&self) -> Result<IndexMap<String, usize>, Error> {
        let mut found = self.records.sizes()?;
        found.retain(|key, _| !self.held.contains_key(key));
        for (key, before) in &self.held {
            if let Some(value) = before.get("value") {
                found.insert(key.clone(), compact(value)?.len());
            }
        }
        Ok(found)
    }

    fn sorted_keys(&self) -> Result<Vec<String>, Error> {
        let mut keys: Vec<String> = self.sizes()?.into_keys().collect();
        keys.retain(|key| key != JOURNAL && !key.starts_with(STAGED));
        keys.sort();
        Ok(keys)
    }
}

/// While a commit left behind cannot be settled, reads give the state before it and writes fail.
pub fn settle(records: Records) -> Result<(Box<dyn Store>, Recovery), Error> {
    let stamp = records.stamp(JOURNAL);
    let failure = match recover(&records) {
        Ok(outcome) => return Ok((Box::new(records), outcome)),
        Err(error) if error.is_io() || error.is_refused() => error.refusal(),
        Err(error) => return Err(error),
    };
    // What reads as undone is never finished later.
    remember_refused(&records, stamp);
    Ok((
        Box::new(RecordsBefore::new(records, failure)?),
        Recovery::RolledBack,
    ))
}

/// As [`settle`], but nothing is written.
pub fn as_settled(records: Records) -> Result<Box<dyn Store>, Error> {
    if records.has(JOURNAL)? {
        let unavailable = Refused::new("unavailable");
        return Ok(Box::new(RecordsBefore::new(records, unavailable)?));
    }
    Ok(Box::new(records))
}
