use serde_json::{Value, json};

use super::records::{join_values, record_key, sort_records};
use super::segments::{merge_coverage, merge_tombstones, or_empty, read_list};
use crate::Error;
use crate::datasets::Dataset;
use crate::session::{Session, Update, transact};
use crate::values::{field, increment, pick_larger, set_field};

fn join_stored(base: &Value, record: &Value) -> Result<Value, Error> {
    let mut own = None;
    for item in read_list(base, "records")? {
        if record_key(&item)? == record_key(record)? {
            own = Some(item);
            break;
        }
    }
    let revision = match &own {
        Some(own) => increment(field(own, "revision")?)?,
        None => json!(1),
    };
    let fresh = set_field(record, "revision", revision)?;
    let Some(own) = own else {
        return Ok(fresh);
    };
    let value = join_values(&own, &fresh)?;
    let at = pick_larger(field(&own, "at")?, field(record, "at")?)?;
    set_field(&set_field(&fresh, "value", value)?, "at", at)
}

fn add_part(current: Option<Value>, part: &Value) -> Result<Value, Error> {
    let base = or_empty(current);
    let records = read_list(part, "records")?
        .iter()
        .map(|record| join_stored(&base, record))
        .collect::<Result<Vec<_>, Error>>()?;
    let ids = records
        .iter()
        .map(record_key)
        .collect::<Result<Vec<_>, Error>>()?;
    let mut kept = Vec::new();
    for item in read_list(&base, "records")? {
        if !ids.contains(&record_key(&item)?) {
            kept.push(item);
        }
    }
    let coverage =
        merge_coverage([read_list(&base, "coverage")?, read_list(part, "coverage")?].concat())?;
    let tombstones = merge_tombstones(read_list(&base, "tombstones")?)?;
    let segment = set_field(
        &base,
        "records",
        Value::Array(sort_records([kept, records].concat())?),
    )?;
    let segment = set_field(&segment, "coverage", Value::Array(coverage))?;
    set_field(&segment, "tombstones", Value::Array(tombstones))
}

pub(crate) fn write_parts(
    session: &Session<'_>,
    dataset: &Dataset,
    account: &str,
    parts: Vec<Value>,
) -> Result<(), Error> {
    let mut updates = Vec::new();
    for part in parts {
        let id = field(&part, "id")?.clone();
        let rewrite = move |current| add_part(current, &part).map(Some);
        updates.push(Update {
            account: Value::from(account),
            id,
            rewrite: Box::new(rewrite),
        });
    }
    transact(session, dataset, updates)
}
