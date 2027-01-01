use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use super::periods::{join_ranges, overlaps};
use super::records::{drop_folded, is_segment, record_key, record_range, series_key, sort_records};
use crate::Error;
use crate::datasets::{Dataset, Durability, Scope, read_document};
use crate::session::Session;
use crate::text::compact;
use crate::values::{compare, field, is_greater, is_truthy, list_items, sort_by_key};

pub(crate) fn empty() -> Value {
    json!({ "records": [], "coverage": [], "tombstones": [] })
}

pub(crate) fn or_empty(segment: Option<Value>) -> Value {
    segment
        .filter(|segment| is_truthy(Some(segment)))
        .unwrap_or_else(empty)
}

pub(crate) fn read_list(segment: &Value, name: &str) -> Result<Vec<Value>, Error> {
    list_items(field(segment, name)?)
}

fn is_removed(tombstones: &[Value], record: &Value) -> Result<bool, Error> {
    for stone in tombstones {
        if series_key(stone)? == series_key(record)?
            && overlaps(field(stone, "range")?, &record_range(record)?)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn pick_higher_revision(a: &Value, b: &Value) -> Result<Value, Error> {
    let newer = is_greater(field(b, "revision")?, field(a, "revision")?)?;
    Ok(if newer { b } else { a }.clone())
}

fn merge_records(current: &Value, incoming: &Value, revive: bool) -> Result<Vec<Value>, Error> {
    let mut kept: IndexMap<String, Value> = IndexMap::new();
    for record in read_list(current, "records")? {
        kept.insert(record_key(&record)?, record);
    }
    let tombstones = read_list(current, "tombstones")?;
    for record in read_list(incoming, "records")? {
        if revive || !is_removed(&tombstones, &record)? {
            let identity = record_key(&record)?;
            let chosen = match kept.get(&identity) {
                Some(own) => pick_higher_revision(own, &record)?,
                None => record,
            };
            kept.insert(identity, chosen);
        }
    }
    Ok(kept.into_values().collect())
}

pub(crate) fn merge_coverage(spans: Vec<Value>) -> Result<Vec<Value>, Error> {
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
        for range in join_ranges(ranges)? {
            out.push(json!({ "origin": origin, "range": range }));
        }
    }
    Ok(out)
}

fn tombstone_key(stone: &Value) -> Result<String, Error> {
    let map = stone.as_object().ok_or(Error::Invalid)?;
    let rest: Map<String, Value> = map
        .iter()
        .filter(|(key, _)| *key != "at")
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    compact(&Value::Object(rest))
}

pub(crate) fn merge_tombstones(stones: Vec<Value>) -> Result<Vec<Value>, Error> {
    let mut every: IndexMap<String, Value> = IndexMap::new();
    for stone in stones {
        let span = tombstone_key(&stone)?;
        let newer = match every.get(&span) {
            None => true,
            Some(own) => compare(field(&stone, "at")?, field(own, "at")?)?.is_gt(),
        };
        if newer {
            every.insert(span, stone);
        }
    }
    sort_by_key(every.into_values().collect(), compact)
}

pub(crate) fn merge_segments(
    current: Option<&Value>,
    incoming: &Value,
    revive: bool,
) -> Result<Value, Error> {
    let base = or_empty(current.cloned());
    let records = sort_records(drop_folded(merge_records(&base, incoming, revive)?)?)?;
    let coverage = [
        read_list(&base, "coverage")?,
        read_list(incoming, "coverage")?,
    ]
    .concat();
    let tombstones = [
        read_list(&base, "tombstones")?,
        read_list(incoming, "tombstones")?,
    ]
    .concat();
    Ok(json!({
        "records": records,
        "coverage": merge_coverage(coverage)?,
        "tombstones": merge_tombstones(tombstones)?,
    }))
}

/// Metrics in `observed` are readings of one figure: a query answers the later one.
pub fn history_dataset(id: &str, observed: &[&str], quota: Option<usize>) -> Dataset {
    let mut dataset =
        Dataset::new(id, 1, Scope::Account, Durability::Essential, |_| true).section("history");
    dataset.validate = Box::new(is_segment);
    dataset.merge = Box::new(|current, incoming| merge_segments(current, incoming, false));
    dataset.quota = quota;
    dataset.observed = observed.iter().map(|metric| metric.to_string()).collect();
    dataset
}

pub(crate) fn list_accounts(
    session: &Session<'_>,
    dataset: &Dataset,
) -> Result<Vec<String>, Error> {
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
