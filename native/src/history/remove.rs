//! Removal with tombstones, and the merge of segments from a file or another device.

use serde_json::{Map, Value, json};

use super::periods::{checked_range, clipped, overlaps, period_range, without};
use super::segments::{accounts_of, list_of, merge_segments, or_empty};
use crate::Error;
use crate::datasets::{Dataset, list_documents};
use crate::session::{Session, Update, transact};
use crate::values::{field, is_truthy, kept};

fn everything() -> Value {
    json!({ "from": "0000-01-01", "to": "9999-12-31" })
}

fn tombstone(record: &Value, span: &Value, at: &Value) -> Result<Value, Error> {
    let mut stone = Map::new();
    stone.insert("origin".into(), field(record, "origin")?.clone());
    stone.insert("metric".into(), field(record, "metric")?.clone());
    if let Some(entity) = record.get("entity").filter(|entity| !entity.is_null()) {
        stone.insert("entity".into(), entity.clone());
    }
    stone.insert("kind".into(), field(record, "kind")?.clone());
    stone.insert("range".into(), span.clone());
    stone.insert("at".into(), at.clone());
    Ok(Value::Object(stone))
}

fn record_range(record: &Value) -> Result<Value, Error> {
    period_range(field(record, "period")?.as_str().ok_or(Error::Invalid)?)
}

fn coverage_without(segment: &Value, span: &Value) -> Result<Vec<Value>, Error> {
    let mut coverage = Vec::new();
    for item in list_of(segment, "coverage")? {
        for rest in without(field(&item, "range")?, span)? {
            coverage.push(json!({ "origin": field(&item, "origin")?, "range": rest }));
        }
    }
    Ok(coverage)
}

/// A segment without what falls in a range, with a tombstone per removed series.
pub(crate) fn cut_segment(
    segment: &Value,
    one: &str,
    span: &Value,
    at: &Value,
) -> Result<Value, Error> {
    let part = clipped(span, &period_range(one)?)?.unwrap_or_else(|| span.clone());
    let records = list_of(segment, "records")?;
    let hit = |record: &Value| overlaps(&record_range(record)?, span);
    let gone = kept(records.clone(), hit)?;
    let kept = kept(records, |record| Ok(!hit(record)?))?;
    let coverage = coverage_without(segment, span)?;
    let cut = json!({ "records": kept, "coverage": coverage, "tombstones": [] });
    let mut stones = field(segment, "tombstones")?
        .as_array()
        .ok_or(Error::Invalid)?
        .clone();
    for record in &gone {
        stones.push(tombstone(record, &part, at)?);
    }
    let incoming = json!({ "records": [], "coverage": [], "tombstones": stones });
    merge_segments(Some(&cut), &incoming, false)
}

fn targets(
    session: &Session<'_>,
    dataset: &Dataset,
    span: &Value,
    account: Option<&Value>,
) -> Result<Vec<(Value, String)>, Error> {
    let accounts = match account.filter(|account| is_truthy(Some(account))) {
        Some(account) => vec![account.clone()],
        None => accounts_of(session, dataset)?
            .into_iter()
            .map(Value::from)
            .collect(),
    };
    let mut found = Vec::new();
    for one in accounts {
        for segment in list_documents(session.records.as_ref(), dataset, &one)? {
            if overlaps(&period_range(&segment)?, span)? {
                found.push((one.clone(), segment));
            }
        }
    }
    Ok(found)
}

/// Removes the records, consolidations and coverage in scope, in one commit, and leaves a
/// tombstone per removed series and range so a merge does not bring them back.
pub(crate) fn remove_history(
    session: &Session<'_>,
    dataset: &Dataset,
    range: Option<&Value>,
    at: &Value,
    account: Option<&Value>,
) -> Result<usize, Error> {
    let span = match range {
        Some(range) => checked_range(Some(range))?,
        None => everything(),
    };
    let found = targets(session, dataset, &span, account)?;
    let count = found.len();
    let updates = found
        .into_iter()
        .map(|(account, segment)| {
            let (span, at, id) = (span.clone(), at.clone(), Value::from(segment.as_str()));
            let rewrite =
                move |current| cut_segment(&or_empty(current), &segment, &span, &at).map(Some);
            Update {
                account,
                id,
                rewrite: Box::new(rewrite),
            }
        })
        .collect();
    transact(session, dataset, updates)?;
    Ok(count)
}

/// Merges segments in one commit: new records added, the higher revision kept, and what a
/// tombstone covers left out unless `revive` is set.
pub(crate) fn merge_history(
    session: &Session<'_>,
    dataset: &Dataset,
    incoming: &[Value],
    revive: bool,
) -> Result<(), Error> {
    let mut updates = Vec::new();
    for item in incoming {
        let (account, id) = (field(item, "account")?.clone(), field(item, "id")?.clone());
        let segment = item.clone();
        let rewrite = move |current: Option<Value>| {
            merge_segments(current.as_ref(), field(&segment, "segment")?, revive).map(Some)
        };
        updates.push(Update {
            account,
            id,
            rewrite: Box::new(rewrite),
        });
    }
    transact(session, dataset, updates)
}
