//! A commit over a folder of records: stage every value, record the journal, apply, then clear
//! both. Staged values are written before the journal, so a journal on disk always names a complete
//! set; the checksums catch a staged value that changed after it was written. The journal also
//! keeps what each key held, so such a commit is undone instead of left half applied, and the
//! folder still reads as it was while there is no way to undo it. The keys and the journal's shape
//! are the ones the other sides use.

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

// By folder, the journal of a commit that answered a failure and could not be undone yet: it is
// never finished, as its caller may write the same again. A later journal there is another
// commit's.
static REFUSED: Mutex<BTreeMap<PathBuf, Stamp>> = Mutex::new(BTreeMap::new());

fn refused_at(folder: &Path) -> Option<Stamp> {
    REFUSED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(folder)
        .copied()
}

fn refuse(store: &(impl Store + ?Sized), stamp: Option<Stamp>) {
    if let Some(stamp) = stamp {
        let mut refused = REFUSED.lock().unwrap_or_else(PoisonError::into_inner);
        refused.insert(store.folder().to_path_buf(), stamp);
    }
}

fn forget(folder: &Path) {
    REFUSED
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .remove(folder);
}

/// One key's change: a value to write, or none to remove the key.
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

    /// A change as the frontend sends it: `{key, value?}`.
    pub fn parse(raw: &Value) -> Result<Self, Refused> {
        let key = raw.get("key").and_then(Value::as_str);
        let key = key.ok_or_else(|| Refused::new("invalid-value").with("reason", "change"))?;
        Ok(Self {
            key: key.to_string(),
            value: raw.get("value").cloned(),
        })
    }
}

/// How a commit left behind was settled.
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

fn held_before(store: &(impl Store + ?Sized), key: &str) -> Result<Value, Error> {
    match store.read(key) {
        Ok(Some(value)) => Ok(json!({ "value": value })),
        // A value that no longer reads can still be written over; undoing the commit removes it.
        Ok(None) => Ok(json!({})),
        Err(error) if error.has_code("corrupt") => Ok(json!({})),
        Err(error) => Err(error),
    }
}

fn entry(store: &(impl Store + ?Sized), at: usize, change: &Change) -> Result<Value, Error> {
    let before = held_before(store, &change.key)?;
    let mut entry = Map::new();
    entry.insert("key".into(), change.key.clone().into());
    if let Some(value) = &change.value {
        entry.insert("staged".into(), format!("{STAGED}{at}").into());
        entry.insert("sum".into(), sha256(&compact(value)?).into());
    }
    entry.insert("before".into(), before);
    Ok(Value::Object(entry))
}

fn apply(store: &(impl Store + ?Sized), changes: &[Change]) -> Result<(), Error> {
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

/// A commit ends with its journal: staged values that would not go are left for the next one.
fn end(store: &(impl Store + ?Sized)) -> Result<(), Error> {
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
    forget(store.folder());
    Ok(())
}

fn undo_if_recorded(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<(), Error> {
    let recorded = recorded(store)?.map_or(Value::Null, Value::Array);
    if same(&recorded, &Value::Array(entries.to_vec()))? {
        undo(store, entries)?;
    }
    Ok(())
}

fn abandon(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<(), Error> {
    let stamp = store.stamp(JOURNAL);
    let outcome = match stamp {
        None => clear_staged(store),
        Some(_) => undo_if_recorded(store, entries),
    };
    match outcome {
        Err(error) if error.is_io() || error.is_refused() => {
            refuse(store, stamp);
            Ok(())
        }
        other => other,
    }
}

fn write_through(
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
    apply(store, changes)?;
    end(store)
}

/// Applies the changes whole or not at all: a failure is undone, and a cut after the journal is
/// finished by [`recover`].
pub fn commit(store: &(impl Store + ?Sized), changes: &[Change]) -> Result<(), Error> {
    let entries = changes
        .iter()
        .enumerate()
        .map(|(at, change)| entry(store, at, change))
        .collect::<Result<Vec<_>, _>>()?;
    write_through(store, changes, &entries).or_else(|error| {
        abandon(store, &entries)?;
        Err(error)
    })
}

fn staged(store: &(impl Store + ?Sized), entry: &Value) -> Result<Option<Change>, Error> {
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
    // `before` is optional, so a journal without it still reads; its commit then rolls back
    // without undoing.
    entry.get("key").is_some_and(Value::is_string)
        && entry.get("before").is_none_or(Value::is_object)
}

fn entries(journal: &Value) -> Option<Vec<Value>> {
    let entries = journal.get("entries")?.as_array()?;
    entries.iter().all(is_entry).then(|| entries.clone())
}

fn holds(store: &(impl Store + ?Sized), change: &Change) -> Result<bool, Error> {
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

/// Applies the last change of each key not there yet: writing over an equal value would need room
/// for both.
fn bring_to(store: &(impl Store + ?Sized), changes: Vec<Change>) -> Result<(), Error> {
    // What is there, the journal included, may not have been synced by whoever wrote it.
    sync_folder(store.folder())?;
    let mut last = IndexMap::new();
    for change in changes {
        last.insert(change.key.clone(), change);
    }
    let mut pending = Vec::new();
    for change in last.into_values() {
        if !holds(store, &change)? {
            pending.push(change);
        }
    }
    apply(store, &pending)
}

/// Every key back to what it held. The staged values go first and the keys go back last to first,
/// so none needs more room than the folder had.
fn undo(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<(), Error> {
    clear_staged(store)?;
    let befores = entries.iter().rev().filter_map(|entry| {
        let before = entry.get("before")?;
        let key = entry["key"].as_str().unwrap_or_default().to_string();
        Some(Change {
            key,
            value: before.get("value").cloned(),
        })
    });
    bring_to(store, befores.collect())?;
    end(store)
}

/// Whether a cut commit was finished: every staged value intact, and room for them.
fn finish(store: &(impl Store + ?Sized), entries: &[Value]) -> Result<bool, Error> {
    let staged = entries
        .iter()
        .map(|entry| staged(store, entry))
        .collect::<Result<Vec<_>, _>>()?;
    let Some(changes) = staged.into_iter().collect::<Option<Vec<_>>>() else {
        return Ok(false);
    };
    match bring_to(store, changes) {
        Err(error) if error.is_io() => return Ok(false),
        other => other?,
    }
    end(store)?;
    Ok(true)
}

/// The journal's entries; `None` without one, or with one that does not read.
fn recorded(store: &(impl Store + ?Sized)) -> Result<Option<Vec<Value>>, Error> {
    match store.read(JOURNAL) {
        Ok(journal) => Ok(journal.as_ref().and_then(entries)),
        Err(error) if error.is_refused() => Ok(None),
        Err(error) => Err(error),
    }
}

/// Clears what a commit staged before its journal, or left after it: with the journal gone for
/// good first, as it needs what it names.
fn clear_leftovers(records: &Records) -> Result<(), Error> {
    if records.sizes()?.keys().any(|key| key.starts_with(STAGED)) {
        sync_folder(records.folder())?;
        clear_staged(records)?;
    }
    Ok(())
}

/// Finishes a commit cut after its journal when every staged value is intact and fits, and
/// otherwise rolls it back, writing each key's earlier value again.
pub fn recover(records: &Records) -> Result<Recovery, Error> {
    if !records.has(JOURNAL)? {
        match clear_leftovers(records) {
            Err(error) if !error.is_io() => return Err(error),
            _ => return Ok(Recovery::None),
        }
    }
    let Some(entries) = recorded(records)? else {
        end(records)?;
        return Ok(Recovery::RolledBack);
    };
    let refused = refused_at(records.folder());
    if refused.is_none_or(|stamp| Some(stamp) != records.stamp(JOURNAL))
        && finish(records, &entries)?
    {
        return Ok(Recovery::Finished);
    }
    undo(records, &entries)?;
    Ok(Recovery::RolledBack)
}

/// The records as they were before the commit the journal holds; nothing is written.
struct Before {
    records: Records,
    failure: Refused,
    held: IndexMap<String, Value>,
}

impl Before {
    fn new(records: Records, failure: Refused) -> Result<Self, Error> {
        let entries = recorded(&records)?.unwrap_or_default();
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

impl Store for Before {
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

    /// Every key but the commit's own.
    fn sorted_keys(&self) -> Result<Vec<String>, Error> {
        let mut keys: Vec<String> = self.sizes()?.into_keys().collect();
        keys.retain(|key| key != JOURNAL && !key.starts_with(STAGED));
        keys.sort();
        Ok(keys)
    }
}

/// The records with a commit left behind settled, and how. While it cannot be, they read as they
/// were before it and refuse every write.
pub fn settle(records: Records) -> Result<(Box<dyn Store>, Recovery), Error> {
    let stamp = records.stamp(JOURNAL);
    let failure = match recover(&records) {
        Ok(outcome) => return Ok((Box::new(records), outcome)),
        Err(error) if error.is_io() || error.is_refused() => error.refusal(),
        Err(error) => return Err(error),
    };
    // What reads as undone is never finished later.
    refuse(&records, stamp);
    Ok((
        Box::new(Before::new(records, failure)?),
        Recovery::RolledBack,
    ))
}

/// The records to read from, with nothing written: as they were before a commit left behind.
pub fn as_settled(records: Records) -> Result<Box<dyn Store>, Error> {
    if records.has(JOURNAL)? {
        let unavailable = Refused::new("unavailable");
        return Ok(Box::new(Before::new(records, unavailable)?));
    }
    Ok(Box::new(records))
}
