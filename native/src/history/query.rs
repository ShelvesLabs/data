//! Range queries: each metric's joined value per entity over a half-open range of local days.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use super::periods::{checked_range, clipped, inside, joined, months_of, period_range, years_of};
use super::records::{join_all, later, unheld};
use super::segments::{list_of, read_segments};
use crate::Error;
use crate::datasets::Dataset;
use crate::session::Session;
use crate::text::compact;
use crate::values::{distinct, equal, field, get, is_truthy, items};

fn segments_in(
    session: &Session<'_>,
    dataset: &Dataset,
    account: &Value,
    span: &Value,
) -> Result<Vec<Value>, Error> {
    let mut ids = months_of(span)?;
    for year in years_of(span)? {
        if inside(&period_range(&year)?, span)? {
            ids.push(year);
        }
    }
    let found = read_segments(session, dataset, account, &ids)?;
    Ok(found.into_iter().map(|(_, segment)| segment).collect())
}

/// The records that answer for a range: inside it, and not already counted by a consolidated one.
fn answering(records: Vec<Value>, span: &Value) -> Result<Vec<Value>, Error> {
    let mut found = Vec::new();
    for record in unheld(records)? {
        let period = field(&record, "period")?.as_str().ok_or(Error::Invalid)?;
        if inside(&period_range(period)?, span)? {
            found.push(record);
        }
    }
    Ok(found)
}

fn group_key(metric: &Value, entity: Option<&Value>) -> Result<String, Error> {
    let entity = entity
        .filter(|entity| is_truthy(Some(entity)))
        .cloned()
        .unwrap_or_else(|| json!(""));
    compact(&json!([metric, entity]))
}

fn grouped(records: &[Value]) -> Result<IndexMap<String, Vec<Value>>, Error> {
    let mut groups: IndexMap<String, Vec<Value>> = IndexMap::new();
    for record in records {
        let key = group_key(field(record, "metric")?, get(record, "entity")?)?;
        groups.entry(key).or_default().push(record.clone());
    }
    Ok(groups)
}

fn observed_once(records: &[Value]) -> Result<Vec<Value>, Error> {
    let mut by_period: IndexMap<String, Value> = IndexMap::new();
    for record in records {
        let period = compact(field(record, "period")?)?;
        let chosen = match by_period.get(&period) {
            Some(own) => later(own, record)?.clone(),
            None => record.clone(),
        };
        by_period.insert(period, chosen);
    }
    Ok(by_period.into_values().collect())
}

fn coverage(segments: &[Value], span: &Value) -> Result<Value, Error> {
    let mut parts = Vec::new();
    for segment in segments {
        let items = list_of(segment, "coverage")?;
        let clips = items
            .iter()
            .map(|item| clipped(field(item, "range")?, span));
        parts.extend(
            clips
                .collect::<Result<Vec<_>, Error>>()?
                .into_iter()
                .flatten(),
        );
    }
    let covered = joined(parts)?;
    let whole = covered.len() == 1 && equal(&covered[0], span);
    let status = if whole {
        "known"
    } else if covered.is_empty() {
        "unknown"
    } else {
        "partial"
    };
    Ok(json!({ "covered": covered, "status": status }))
}

fn pairs(query: &Value, records: &[Value]) -> Result<Vec<(Value, Value)>, Error> {
    let mut pairs = Vec::new();
    for metric in items(field(query, "metrics")?)? {
        let mine = records
            .iter()
            .filter(|record| record.get("metric") == Some(&metric));
        let found =
            distinct(mine.map(|record| record.get("entity").cloned().unwrap_or(Value::Null)));
        let entities = match query.get("entities") {
            Some(asked) if !asked.is_null() => items(asked)?,
            _ if found.is_empty() => vec![Value::Null],
            _ => found,
        };
        pairs.extend(entities.into_iter().map(|entity| (metric.clone(), entity)));
    }
    Ok(pairs)
}

fn is_observed(dataset: &Dataset, metric: &Value) -> Result<bool, Error> {
    if metric.is_array() || metric.is_object() {
        return Err(Error::Invalid);
    }
    Ok(metric
        .as_str()
        .is_some_and(|metric| dataset.observed.contains(metric)))
}

fn result(
    dataset: &Dataset,
    groups: &IndexMap<String, Vec<Value>>,
    pair: (Value, Value),
    coverage: &Value,
) -> Result<Value, Error> {
    let (metric, entity) = pair;
    let group = groups
        .get(&group_key(&metric, Some(&entity))?)
        .cloned()
        .unwrap_or_default();
    let counted = if is_observed(dataset, &metric)? {
        observed_once(&group)?
    } else {
        group
    };
    let mut out = Map::new();
    out.insert("metric".into(), metric);
    if !entity.is_null() {
        out.insert("entity".into(), entity);
    }
    if !counted.is_empty() {
        let value = field(&join_all(&counted)?, "value")?.clone();
        if !value.is_null() {
            out.insert("value".into(), value);
        }
    }
    out.extend(coverage.as_object().cloned().unwrap_or_default());
    Ok(Value::Object(out))
}

/// Each metric's joined value per entity over the range, with the days covered. Counts and sums
/// of two origins add; an observed metric answers its later reading.
pub(crate) fn query_range(
    session: &Session<'_>,
    dataset: &Dataset,
    query: &Value,
) -> Result<Vec<Value>, Error> {
    let span = checked_range(query.get("range"))?;
    let account = match query.get("account") {
        None | Some(Value::Null) => json!("unassigned"),
        Some(account) => account.clone(),
    };
    let segments = segments_in(session, dataset, &account, &span)?;
    let mut records = Vec::new();
    for segment in &segments {
        records.extend(list_of(segment, "records")?);
    }
    let records = answering(records, &span)?;
    let groups = grouped(&records)?;
    let coverage = coverage(&segments, &span)?;
    pairs(query, &records)?
        .into_iter()
        .map(|pair| result(dataset, &groups, pair, &coverage))
        .collect()
}
