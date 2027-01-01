use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Map, Value};

use crate::files::Store;
use crate::values::{compare, field, is_int, is_number, is_truthy, try_filter};
use crate::{Error, Refused};

pub type Validate = Box<dyn Fn(&Value) -> Result<bool, Error> + Send + Sync>;
/// Takes the stored value, if any, and the incoming one.
pub type Rule = Box<dyn Fn(Option<&Value>, &Value) -> Result<Value, Error> + Send + Sync>;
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

fn take_incoming() -> Rule {
    Box::new(|_, incoming| Ok(incoming.clone()))
}

impl Dataset {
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
            merge: take_incoming(),
            replace: take_incoming(),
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

    /// Turns a value of version `from` into one of the next version.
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

    #[must_use]
    pub fn quota(mut self, bytes: usize) -> Self {
        self.quota = Some(bytes);
        self
    }

    #[must_use]
    pub fn section(mut self, section: &str) -> Self {
        self.section = section.to_string();
        self
    }

    pub fn id(&self) -> &str {
        &self.id
    }
}

pub(crate) fn parse_dataset_id(key: &str) -> &str {
    key.split(':').next().unwrap_or(key)
}

fn is_key_part(part: &Value) -> bool {
    part.as_str().is_some_and(|text| {
        (1..=64).contains(&text.len())
            && text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    })
}

pub(crate) fn parse_place(dataset: &Dataset, key: &str) -> Map<String, Value> {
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

pub(crate) fn build_key(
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
    if stray || !parts.iter().all(|part| is_key_part(part)) {
        return Err(Refused::new("invalid-key").with("dataset", dataset.id.as_str()));
    }
    let parts = parts.iter().filter_map(|part| part.as_str());
    Ok([dataset.id.as_str()]
        .into_iter()
        .chain(parts)
        .collect::<Vec<_>>()
        .join(":"))
}

pub(crate) fn filter_keys(
    keys: &[String],
    dataset: &Dataset,
    scope: Option<&Value>,
) -> Result<Vec<String>, Error> {
    let own = keys
        .iter()
        .filter(|key| !key.starts_with('_') && parse_dataset_id(key) == dataset.id)
        .cloned();
    let every = scope.is_none_or(|scope| scope == "all");
    if every || dataset.scope != Scope::Account {
        return Ok(own.collect());
    }
    let scope = scope.unwrap_or(&Value::Null);
    try_filter(own, |key| {
        let account = field(scope, "account")?;
        Ok(parse_place(dataset, key).get("account") == Some(account))
    })
}

pub(crate) fn is_record(raw: &Value) -> bool {
    raw.get("value").is_some()
        && is_int(raw.get("version"))
        && is_int(raw.get("revision"))
        && is_number(raw.get("updatedAt"))
}

pub(crate) struct Document {
    pub value: Value,
    pub revision: Value,
    pub updated_at: Value,
}

fn migrate_value(dataset: &Dataset, record: &Value) -> Result<Value, Error> {
    let mut value = record["value"].clone();
    let version = record["version"].as_i64().ok_or(Error::Invalid)?;
    for from in version..dataset.version {
        let Some(migrate) = dataset.migrations.get(&from) else {
            let refused = Refused::new("missing-migration").with("dataset", dataset.id.as_str());
            return Err(refused.with("from", from).into());
        };
        value = migrate(&value)?;
    }
    Ok(value)
}

fn unreadable_error(dataset: &Dataset) -> Error {
    Refused::new("unreadable")
        .with("dataset", dataset.id.as_str())
        .into()
}

pub(crate) fn decode(dataset: &Dataset, raw: &Value) -> Result<Document, Error> {
    if !is_record(raw) {
        return Err(unreadable_error(dataset));
    }
    let value = migrate_value(dataset, raw)?;
    if !(dataset.validate)(&value)? {
        return Err(unreadable_error(dataset));
    }
    Ok(Document {
        value,
        revision: raw["revision"].clone(),
        updated_at: raw["updatedAt"].clone(),
    })
}

pub(crate) fn is_newer(dataset: &Dataset, record: &Value) -> Result<bool, Error> {
    Ok(compare(&record["version"], &Value::from(dataset.version))?.is_gt())
}

pub(crate) fn read_document(
    store: &dyn Store,
    dataset: &Dataset,
    account: Option<&Value>,
    id: Option<&Value>,
) -> Result<Option<Document>, Error> {
    match store.read(&build_key(dataset, account, id)?)? {
        Some(raw) => decode(dataset, &raw).map(Some),
        None => Ok(None),
    }
}

pub(crate) fn list_documents(
    store: &dyn Store,
    dataset: &Dataset,
    account: &Value,
) -> Result<Vec<String>, Error> {
    let prefix = build_key(dataset, Some(account), None)? + ":";
    let keys = store.sorted_keys()?;
    let ids = keys.iter().filter_map(|key| key.strip_prefix(&prefix));
    Ok(ids
        .filter(|id| !id.contains(':'))
        .map(String::from)
        .collect())
}
