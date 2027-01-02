use serde_json::{Map, Value, json};

use super::periods::{check_range, clip_range, cut_range, overlaps, period_range};
use super::records::record_range;
use super::segments::{list_accounts, merge_segments, or_empty, read_list};
use crate::Error;
use crate::datasets::{Dataset, list_documents};
use crate::session::{Session, Update, transact};
use crate::values::{field, is_truthy, try_filter};

fn build_tombstone(record: &Value, span: &Value, at: &Value) -> Result<Value, Error> {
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

fn cut_segment(segment: &Value, one: &str, span: &Value, at: &Value) -> Result<Value, Error> {
    let part = clip_range(span, &period_range(one)?)?.unwrap_or_else(|| span.clone());
    let records = read_list(segment, "records")?;
    let hit = |record: &Value| overlaps(&record_range(record)?, span);
    let gone = try_filter(records.clone(), hit)?;
    let kept = try_filter(records, |record| Ok(!hit(record)?))?;
    let mut coverage = Vec::new();
    for item in read_list(segment, "coverage")? {
        for rest in cut_range(field(&item, "range")?, span)? {
            coverage.push(json!({ "origin": field(&item, "origin")?, "range": rest }));
        }
    }
    let cut = json!({ "records": kept, "coverage": coverage, "tombstones": [] });
    let mut stones = field(segment, "tombstones")?
        .as_array()
        .ok_or(Error::Invalid)?
        .clone();
    for record in &gone {
        stones.push(build_tombstone(record, &part, at)?);
    }
    let incoming = json!({ "records": [], "coverage": [], "tombstones": stones });
    merge_segments(Some(&cut), &incoming, false)
}

fn find_targets(
    session: &Session<'_>,
    dataset: &Dataset,
    span: &Value,
    account: Option<&Value>,
) -> Result<Vec<(Value, String)>, Error> {
    let accounts = match account.filter(|account| is_truthy(Some(account))) {
        Some(account) => vec![account.clone()],
        None => list_accounts(session, dataset)?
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

pub(crate) fn remove_history(
    session: &Session<'_>,
    dataset: &Dataset,
    range: Option<&Value>,
    at: &Value,
    account: Option<&Value>,
) -> Result<usize, Error> {
    let span = match range {
        Some(range) => check_range(Some(range))?,
        None => json!({ "from": "0000-01-01", "to": "9999-12-31" }),
    };
    let found = find_targets(session, dataset, &span, account)?;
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
