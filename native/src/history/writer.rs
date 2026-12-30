//! What a renderer's record writer persists: each segment's new records and coverage, joined
//! into what the segment holds.

use serde_json::{Value, json};

use super::records::{identity_of, join, ordered};
use super::segments::{list_of, merged_coverage, merged_tombstones, or_empty};
use crate::Error;
use crate::datasets::Dataset;
use crate::session::{Session, Update, transact};
use crate::values::{field, larger, plus_one, with};

fn stored(base: &Value, record: &Value) -> Result<Value, Error> {
    let mut own = None;
    for item in list_of(base, "records")? {
        if identity_of(&item)? == identity_of(record)? {
            own = Some(item);
            break;
        }
    }
    let revision = match &own {
        Some(own) => plus_one(field(own, "revision")?)?,
        None => json!(1),
    };
    let fresh = with(record, "revision", revision)?;
    let Some(own) = own else {
        return Ok(fresh);
    };
    let value = join(&own, &fresh)?;
    let at = larger(field(&own, "at")?, field(record, "at")?)?;
    with(&with(&fresh, "value", value)?, "at", at)
}

fn written(current: Option<Value>, part: &Value) -> Result<Value, Error> {
    let base = or_empty(current);
    let records = list_of(part, "records")?
        .iter()
        .map(|record| stored(&base, record))
        .collect::<Result<Vec<_>, Error>>()?;
    let ids = records
        .iter()
        .map(identity_of)
        .collect::<Result<Vec<_>, Error>>()?;
    let mut kept = Vec::new();
    for item in list_of(&base, "records")? {
        if !ids.contains(&identity_of(&item)?) {
            kept.push(item);
        }
    }
    let coverage =
        merged_coverage([list_of(&base, "coverage")?, list_of(part, "coverage")?].concat())?;
    let tombstones = merged_tombstones(list_of(&base, "tombstones")?)?;
    let segment = with(
        &base,
        "records",
        Value::Array(ordered([kept, records].concat())?),
    )?;
    let segment = with(&segment, "coverage", Value::Array(coverage))?;
    with(&segment, "tombstones", Value::Array(tombstones))
}

/// Joins each part into its segment of one account, in one commit.
pub(crate) fn write_parts(
    session: &Session<'_>,
    dataset: &Dataset,
    account: &str,
    parts: Vec<Value>,
) -> Result<(), Error> {
    let mut updates = Vec::new();
    for part in parts {
        let id = field(&part, "id")?.clone();
        let rewrite = move |current| written(current, &part).map(Some);
        updates.push(Update {
            account: Value::from(account),
            id,
            rewrite: Box::new(rewrite),
        });
    }
    transact(session, dataset, updates)
}
