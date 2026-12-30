//! History datasets: one segment per month, with its days, and one per year.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use super::periods::{joined, overlaps, period_range};
use super::records::{identity_of, is_segment, ordered, series_of, unheld};
use crate::Error;
use crate::datasets::{Dataset, Durability, Scope, read_document};
use crate::session::Session;
use crate::text::compact;
use crate::values::{compare, field, greater, is_truthy, items, sorted_by_key};

pub(crate) fn empty() -> Value {
    json!({ "records": [], "coverage": [], "tombstones": [] })
}

/// `segment or EMPTY`.
pub(crate) fn or_empty(segment: Option<Value>) -> Value {
    segment
        .filter(|segment| is_truthy(Some(segment)))
        .unwrap_or_else(empty)
}

pub(crate) fn list_of(segment: &Value, name: &str) -> Result<Vec<Value>, Error> {
    items(field(segment, name)?)
}

fn record_range(record: &Value) -> Result<Value, Error> {
    period_range(field(record, "period")?.as_str().ok_or(Error::Invalid)?)
}

/// Whether a tombstone left by the user's removal covers a record.
pub(crate) fn removed(tombstones: &[Value], record: &Value) -> Result<bool, Error> {
    for stone in tombstones {
        if series_of(stone)? == series_of(record)?
            && overlaps(field(stone, "range")?, &record_range(record)?)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn higher(a: &Value, b: &Value) -> Result<Value, Error> {
    let newer = greater(field(b, "revision")?, field(a, "revision")?)?;
    Ok(if newer { b } else { a }.clone())
}

fn merged_records(current: &Value, incoming: &Value, revive: bool) -> Result<Vec<Value>, Error> {
    let mut kept: IndexMap<String, Value> = IndexMap::new();
    for record in list_of(current, "records")? {
        kept.insert(identity_of(&record)?, record);
    }
    let tombstones = list_of(current, "tombstones")?;
    for record in list_of(incoming, "records")? {
        if revive || !removed(&tombstones, &record)? {
            let identity = identity_of(&record)?;
            let chosen = match kept.get(&identity) {
                Some(own) => higher(own, &record)?,
                None => record,
            };
            kept.insert(identity, chosen);
        }
    }
    Ok(kept.into_values().collect())
}

/// Each origin's spans joined where they overlap or touch, in one stored order.
pub(crate) fn merged_coverage(spans: Vec<Value>) -> Result<Vec<Value>, Error> {
    let mut origins: IndexMap<String, (Value, Vec<Value>)> = IndexMap::new();
    for span in spans {
        let origin = field(&span, "origin")?;
        let found = origins
            .entry(compact(origin)?)
            .or_insert_with(|| (origin.clone(), Vec::new()));
        found.1.push(field(&span, "range")?.clone());
    }
    origins.sort_keys();
    let mut out = Vec::new();
    for (_, (origin, ranges)) in origins {
        for range in joined(ranges)? {
            out.push(json!({ "origin": origin, "range": range }));
        }
    }
    Ok(out)
}

fn span_of(stone: &Value) -> Result<String, Error> {
    let map = stone.as_object().ok_or(Error::Invalid)?;
    let rest: Map<String, Value> = map
        .iter()
        .filter(|(key, _)| *key != "at")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    compact(&Value::Object(rest))
}

/// One tombstone per series and range, the latest removal kept, in one stored order.
pub(crate) fn merged_tombstones(stones: Vec<Value>) -> Result<Vec<Value>, Error> {
    let mut every: IndexMap<String, Value> = IndexMap::new();
    for stone in stones {
        let span = span_of(&stone)?;
        let newer = match every.get(&span) {
            None => true,
            Some(own) => compare(field(&stone, "at")?, field(own, "at")?)?.is_gt(),
        };
        if newer {
            every.insert(span, stone);
        }
    }
    sorted_by_key(every.into_values().collect(), compact)
}

/// Joins two segments of one period: new identities added, the higher revision kept, nothing a
/// tombstone covers brought back, and no detail a consolidated record already counts.
pub(crate) fn merge_segments(
    current: Option<&Value>,
    incoming: &Value,
    revive: bool,
) -> Result<Value, Error> {
    let base = or_empty(current.cloned());
    let records = ordered(unheld(merged_records(&base, incoming, revive)?)?)?;
    let coverage = [list_of(&base, "coverage")?, list_of(incoming, "coverage")?].concat();
    let tombstones = [
        list_of(&base, "tombstones")?,
        list_of(incoming, "tombstones")?,
    ]
    .concat();
    Ok(json!({
        "records": records,
        "coverage": merged_coverage(coverage)?,
        "tombstones": merged_tombstones(tombstones)?,
    }))
}

/// A history dataset: account-scoped, essential, in the backup's `history` folder. Metrics in
/// `observed` are readings of one figure: a query answers the later one.
pub fn history_dataset(id: &str, observed: &[&str], quota: Option<usize>) -> Dataset {
    let mut dataset =
        Dataset::new(id, 1, Scope::Account, Durability::Essential, |_| true).section("history");
    dataset.validate = Box::new(is_segment);
    dataset.merge = Box::new(|current, incoming| merge_segments(current, incoming, false));
    dataset.quota = quota;
    dataset.observed = observed.iter().map(|metric| metric.to_string()).collect();
    dataset
}

/// The accounts a history dataset holds segments for.
pub(crate) fn accounts_of(session: &Session<'_>, dataset: &Dataset) -> Result<Vec<String>, Error> {
    let prefix = format!("{}:", dataset.id);
    let mut accounts: Vec<String> = Vec::new();
    for key in session.records.sorted_keys()? {
        let Some(rest) = key.strip_prefix(&prefix) else {
            continue;
        };
        let account = rest.split(':').next().unwrap_or_default().to_string();
        if !accounts.contains(&account) {
            accounts.push(account);
        }
    }
    Ok(accounts)
}

/// The segments among `ids` that exist, with their ids.
pub(crate) fn read_segments(
    session: &Session<'_>,
    dataset: &Dataset,
    account: &Value,
    ids: &[String],
) -> Result<Vec<(String, Value)>, Error> {
    let mut found = Vec::new();
    for id in ids {
        let id_value = Value::from(id.as_str());
        if let Some(document) = read_document(
            session.records.as_ref(),
            dataset,
            Some(account),
            Some(&id_value),
        )? {
            found.push((id.clone(), document.value));
        }
    }
    Ok(found)
}
