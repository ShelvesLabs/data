use serde_json::{Value, json};

use crate::datasets::{Dataset, build_key, is_newer, is_record, parse_dataset_id, read_document};
use crate::files::Store;
use crate::journal::{Change, commit};
use crate::snapshots::Snapshots;
use crate::text::{compact, same};
use crate::values::increment;
use crate::{Error, Refused};

pub(crate) struct Session<'a> {
    pub records: Box<dyn Store>,
    pub datasets: Vec<&'a Dataset>,
    pub product: String,
    pub active: String,
    pub now: i64,
    pub watermark: i64,
    pub random: &'a dyn Fn(usize) -> Vec<u8>,
    pub minimum_gap: f64,
    pub warn_at: f64,
}

impl Session<'_> {
    pub fn commit(&self, changes: &[Change]) -> Result<(), Error> {
        if changes.is_empty() {
            return Ok(());
        }
        commit(self.records.as_ref(), changes)
    }

    pub fn read(&self, key: &str) -> Result<Option<Value>, Error> {
        match self.records.read(key) {
            Err(Error::Refused(_)) => Ok(None),
            other => other,
        }
    }

    pub fn snapshots(&self) -> Snapshots<'_, dyn Store> {
        Snapshots {
            store: self.records.as_ref(),
            product: &self.product,
            now: self.now,
            minimum_gap: self.minimum_gap,
            warn_at: self.warn_at,
            random: self.random,
        }
    }
}

fn read_current(store: &dyn Store, key: &str) -> Result<Option<Value>, Error> {
    match store.read(key) {
        Err(error) if error.has_code("corrupt") => Ok(None),
        Ok(Some(raw)) if is_record(&raw) => Ok(Some(raw)),
        Ok(_) => Ok(None),
        Err(error) => Err(error),
    }
}

fn check_stored(dataset: &Dataset, stored: Option<&Value>) -> Result<(), Error> {
    match stored {
        Some(stored) if is_newer(dataset, stored)? => Err(Refused::new("newer-schema")
            .with("dataset", dataset.id.as_str())
            .with("version", stored["version"].clone())
            .into()),
        _ => Ok(()),
    }
}

fn check_quota(
    store: &dyn Store,
    dataset: &Dataset,
    key: &str,
    value: &Value,
) -> Result<(), Error> {
    let Some(quota) = dataset.quota else {
        return Ok(());
    };
    let sizes = store.sizes()?;
    let mine = |name: &&String| name.as_str() != key && parse_dataset_id(name) == dataset.id;
    let others: usize = sizes
        .iter()
        .filter(|(name, _)| mine(name))
        .map(|(_, size)| size)
        .sum();
    if others + compact(value)?.len() > quota {
        let refused = Refused::new("over-quota").with("dataset", dataset.id.as_str());
        return Err(refused.with("quota", quota).into());
    }
    Ok(())
}

fn prepare_write(
    session: &Session<'_>,
    dataset: &Dataset,
    value: Value,
    account: Option<&Value>,
    id: Option<&Value>,
) -> Result<Change, Error> {
    let key = build_key(dataset, account, id)?;
    if !(dataset.validate)(&value)? {
        return Err(Refused::new("invalid-value")
            .with("dataset", dataset.id.as_str())
            .into());
    }
    let stored = read_current(session.records.as_ref(), &key)?;
    check_stored(dataset, stored.as_ref())?;
    let revision = match &stored {
        Some(stored) => increment(&stored["revision"])?,
        None => json!(1),
    };
    let record = json!({
        "version": dataset.version,
        "revision": revision,
        "updatedAt": session.now,
        "value": value,
    });
    check_quota(session.records.as_ref(), dataset, &key, &record)?;
    Ok(Change::write(key, record))
}

pub(crate) type Rewrite<'a> = Box<dyn FnOnce(Option<Value>) -> Result<Option<Value>, Error> + 'a>;

pub(crate) struct Update<'a> {
    pub account: Value,
    pub id: Value,
    pub rewrite: Rewrite<'a>,
}

fn prepare_update(
    session: &Session<'_>,
    dataset: &Dataset,
    update: Update<'_>,
) -> Result<Change, Error> {
    let (account, id) = (Some(&update.account), Some(&update.id));
    let current = read_document(session.records.as_ref(), dataset, account, id)?;
    match (update.rewrite)(current.map(|document| document.value))? {
        None => Ok(Change::remove(build_key(dataset, account, id)?)),
        Some(value) => prepare_write(session, dataset, value, account, id),
    }
}

pub(crate) fn transact(
    session: &Session<'_>,
    dataset: &Dataset,
    updates: Vec<Update<'_>>,
) -> Result<(), Error> {
    let changes = updates
        .into_iter()
        .map(|update| prepare_update(session, dataset, update))
        .collect::<Result<Vec<_>, Error>>()?;
    session.commit(&changes)
}

pub(crate) fn verify_changes(session: &Session<'_>, changes: &[Change]) -> Result<(), Error> {
    for change in changes {
        let found = session.records.read(&change.key)?.unwrap_or(Value::Null);
        if !same(&found, change.value.as_ref().unwrap_or(&Value::Null))? {
            return Err(Refused::new("corrupt")
                .with("key", change.key.as_str())
                .into());
        }
    }
    Ok(())
}
