//! Datasets as the consumer declares them, and their documents' keys and records. The rules are
//! the ones the consumer's renderer declares: same ids, versions, scopes, validators, migrations
//! and merges.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::files::Store;
use crate::values::{compare, field, is_int, is_plain_number, is_truthy};
use crate::{Error, Refused};

/// Whether a value, already migrated to the dataset's version, is one the dataset holds.
pub type Validate = Box<dyn Fn(&Value) -> Result<bool, Error> + Send + Sync>;
/// What the stored value, if any, and the incoming one make together.
pub type Rule = Box<dyn Fn(Option<&Value>, &Value) -> Result<Value, Error> + Send + Sync>;
/// A value of one version made into the next one's.
pub type Migration = Box<dyn Fn(&Value) -> Result<Value, Error> + Send + Sync>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Account,
    Device,
    Product,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Durability {
    Essential,
    Cache,
    Secret,
    Transient,
}

/// A set of values the consumer keeps.
pub struct Dataset {
    pub(crate) id: String,
    pub(crate) version: i64,
    pub(crate) scope: Scope,
    pub(crate) durability: Durability,
    pub(crate) validate: Validate,
    pub(crate) merge: Rule,
    pub(crate) replace: Rule,
    pub(crate) migrations: BTreeMap<i64, Migration>,
    pub(crate) quota: Option<usize>,
    pub(crate) section: String,
    pub(crate) observed: BTreeSet<String>,
}

fn incoming() -> Rule {
    Box::new(|_, incoming| Ok(incoming.clone()))
}

impl Dataset {
    /// A dataset whose merge and replace both take the incoming value, kept in a backup file's
    /// `documents` folder.
    pub fn new(
        id: &str,
        version: i64,
        scope: Scope,
        durability: Durability,
        validate: impl Fn(&Value) -> bool + Send + Sync + 'static,
    ) -> Self {
        Self {
            id: id.to_string(),
            version,
            scope,
            durability,
            validate: Box::new(move |value| Ok(validate(value))),
            merge: incoming(),
            replace: incoming(),
            migrations: BTreeMap::new(),
            quota: None,
            section: "documents".to_string(),
            observed: BTreeSet::new(),
        }
    }

    #[must_use]
    pub fn merge(
        mut self,
        rule: impl Fn(Option<&Value>, &Value) -> Value + Send + Sync + 'static,
    ) -> Self {
        self.merge = Box::new(move |current, incoming| Ok(rule(current, incoming)));
        self
    }

    #[must_use]
    pub fn replace(
        mut self,
        rule: impl Fn(Option<&Value>, &Value) -> Value + Send + Sync + 'static,
    ) -> Self {
        self.replace = Box::new(move |current, incoming| Ok(rule(current, incoming)));
        self
    }

    /// How a value of version `from` becomes one of the next version.
    #[must_use]
    pub fn migration(
        mut self,
        from: i64,
        next: impl Fn(&Value) -> Value + Send + Sync + 'static,
    ) -> Self {
        self.migrations
            .insert(from, Box::new(move |value| Ok(next(value))));
        self
    }

    /// The bytes every document of the dataset may take together.
    #[must_use]
    pub fn quota(mut self, bytes: usize) -> Self {
        self.quota = Some(bytes);
        self
    }

    /// Where the entry goes in a backup file.
    #[must_use]
    pub fn section(mut self, section: &str) -> Self {
        self.section = section.to_string();
        self
    }

    pub fn id(&self) -> &str {
        &self.id
    }
}

pub(crate) fn dataset_of(key: &str) -> &str {
    key.split(':').next().unwrap_or(key)
}

fn is_segment(part: &Value) -> bool {
    part.as_str().is_some_and(|text| {
        (1..=64).contains(&text.len())
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    })
}

/// Where a store key sits in its dataset: its account and its id, when they apply.
pub(crate) fn place_of(dataset: &Dataset, key: &str) -> Map<String, Value> {
    let names: &[&str] = if dataset.scope == Scope::Account {
        &["account", "id"]
    } else {
        &["id"]
    };
    let parts = key.split(':').skip(1).take(2);
    names
        .iter()
        .zip(parts)
        .map(|(name, part)| (name.to_string(), Value::from(part)))
        .collect()
}

/// `<dataset>`, then `:<account>` and `:<id>` when they apply.
pub(crate) fn key_of(
    dataset: &Dataset,
    account: Option<&Value>,
    id: Option<&Value>,
) -> Result<String, Refused> {
    let account = account.filter(|account| !account.is_null());
    let stray = dataset.scope != Scope::Account && account.is_some();
    let empty = Value::from("");
    let account = match dataset.scope {
        Scope::Account if !is_truthy(account) => Some(&empty),
        _ => account,
    };
    let parts: Vec<&Value> = [account, id.filter(|id| !id.is_null())]
        .into_iter()
        .flatten()
        .collect();
    if stray || !parts.iter().all(|part| is_segment(part)) {
        return Err(Refused::new("invalid-key").with("dataset", dataset.id.as_str()));
    }
    let parts = parts.iter().filter_map(|part| part.as_str());
    Ok([dataset.id.as_str()]
        .into_iter()
        .chain(parts)
        .collect::<Vec<_>>()
        .join(":"))
}

/// What a capture's scope holds: every account, or one.
fn in_scope(dataset: &Dataset, key: &str, scope: &Value) -> Result<bool, Error> {
    let account = field(scope, "account")?;
    Ok(place_of(dataset, key)
        .get("account")
        .is_some_and(|own| own == account))
}

/// The keys of a dataset's documents among a store's keys, in scope: `"all"` or `{account}`.
pub(crate) fn keys_of(
    keys: &[String],
    dataset: &Dataset,
    scope: Option<&Value>,
) -> Result<Vec<String>, Error> {
    let own = keys
        .iter()
        .filter(|key| !key.starts_with('_') && dataset_of(key) == dataset.id)
        .cloned();
    let every = scope.is_none_or(|scope| scope == "all");
    if every || dataset.scope != Scope::Account {
        return Ok(own.collect());
    }
    let scope = scope.unwrap_or(&Value::Null);
    let mut found = Vec::new();
    for key in own {
        if in_scope(dataset, &key, scope)? {
            found.push(key);
        }
    }
    Ok(found)
}

/// Whether a stored value is a record: a value with its version, revision and time.
pub(crate) fn is_record(raw: &Value) -> bool {
    raw.get("value").is_some()
        && is_int(raw.get("version"))
        && is_int(raw.get("revision"))
        && is_plain_number(raw.get("updatedAt"))
}

/// A document as its reader sees it.
pub(crate) struct Document {
    pub value: Value,
    pub revision: Value,
    pub updated_at: Value,
}

fn version_of(record: &Value) -> Result<i64, Error> {
    record["version"].as_i64().ok_or(Error::Invalid)
}

fn migrated(dataset: &Dataset, record: &Value) -> Result<Value, Error> {
    let mut value = record["value"].clone();
    for from in version_of(record)?..dataset.version {
        let Some(migrate) = dataset.migrations.get(&from) else {
            let refused = Refused::new("missing-migration").with("dataset", dataset.id.as_str());
            return Err(refused.with("from", from).into());
        };
        value = migrate(&value)?;
    }
    Ok(value)
}

fn unreadable(dataset: &Dataset) -> Error {
    Refused::new("unreadable")
        .with("dataset", dataset.id.as_str())
        .into()
}

/// A stored value as its reader sees it; the stored value is never touched.
pub(crate) fn decode(dataset: &Dataset, raw: &Value) -> Result<Document, Error> {
    if !is_record(raw) {
        return Err(unreadable(dataset));
    }
    let value = migrated(dataset, raw)?;
    if !(dataset.validate)(&value)? {
        return Err(unreadable(dataset));
    }
    Ok(Document {
        value,
        revision: raw["revision"].clone(),
        updated_at: raw["updatedAt"].clone(),
    })
}

/// Whether a stored record is of a version newer than the dataset's.
pub(crate) fn is_newer(dataset: &Dataset, record: &Value) -> Result<bool, Error> {
    Ok(compare(&record["version"], &Value::from(dataset.version))?.is_gt())
}

/// A document, validated and migrated, or `None` when there is none.
pub(crate) fn read_document(
    store: &dyn Store,
    dataset: &Dataset,
    account: Option<&Value>,
    id: Option<&Value>,
) -> Result<Option<Document>, Error> {
    match store.read(&key_of(dataset, account, id)?)? {
        Some(raw) => decode(dataset, &raw).map(Some),
        None => Ok(None),
    }
}

/// The ids of one account's documents in a collection, sorted.
pub(crate) fn list_documents(
    store: &dyn Store,
    dataset: &Dataset,
    account: &Value,
) -> Result<Vec<String>, Error> {
    let prefix = key_of(dataset, Some(account), None)? + ":";
    let keys = store.sorted_keys()?;
    let ids = keys.iter().filter_map(|key| key.strip_prefix(&prefix));
    Ok(ids
        .filter(|id| !id.contains(':'))
        .map(String::from)
        .collect())
}
