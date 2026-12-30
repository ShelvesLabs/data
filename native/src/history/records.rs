//! History records and the segments that hold them, joined the way the renderer joins them.

use std::cmp::Ordering;

use serde_json::{Value, json};

use super::periods::{Level, is_period, level_of};
use crate::text::compact;
use crate::values::{
    add, any, as_text, compare, contains, equal, field, get, head, is_int, is_truthy, items, kept,
    larger, smaller, sorted, sorted_by_key, with,
};
use crate::{Error, Refused};

/// The identity of a record without its period: who wrote what about which entity.
pub(crate) fn series_of(record: &Value) -> Result<String, Error> {
    let origin = field(record, "origin")?;
    let entity = get(record, "entity")?.filter(|entity| is_truthy(Some(entity)));
    let parts = [
        get(origin, "device")?.cloned().unwrap_or(Value::Null),
        get(origin, "epoch")?.cloned().unwrap_or(Value::Null),
        field(record, "metric")?.clone(),
        entity.cloned().unwrap_or_else(|| json!("")),
        field(record, "kind")?.clone(),
    ];
    compact(&Value::Array(parts.to_vec()))
}

pub(crate) fn identity_of(record: &Value) -> Result<String, Error> {
    let period = field(record, "period")?.as_str().ok_or(Error::Invalid)?;
    Ok(series_of(record)? + period)
}

fn is_count(value: &Value) -> bool {
    if is_int(Some(value)) {
        return !value.to_string().starts_with('-') || value.as_f64() == Some(0.0);
    }
    value
        .as_f64()
        .is_some_and(|float| float.fract() == 0.0 && float >= 0.0)
}

fn is_members(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().all(Value::is_string))
}

fn fits(kind: &Value, value: Option<&Value>) -> Result<bool, Error> {
    if kind.is_array() || kind.is_object() {
        return Err(Error::Invalid);
    }
    let Some(value) = value else {
        return Ok(false);
    };
    Ok(match kind.as_str() {
        Some("count") => value.is_number() && is_count(value),
        Some("sum" | "max" | "min" | "last") => value.is_number(),
        Some("set") => is_members(value),
        _ => false,
    })
}

/// Why a value does not fit its kind or its period is not one, if so.
pub(crate) fn record_error(record: &Value) -> Result<Option<Refused>, Error> {
    let period = record.get("period");
    if !is_period(period) {
        return Ok(Some(
            Refused::new("bad-period").with("period", as_text(period)),
        ));
    }
    let kind = record.get("kind").unwrap_or(&Value::Null);
    if fits(kind, record.get("value"))? {
        return Ok(None);
    }
    Ok(Some(
        Refused::new("bad-value").with("kind", as_text(Some(kind))),
    ))
}

/// The later of two writes: by time, then by revision.
pub(crate) fn later<'a>(a: &'a Value, b: &'a Value) -> Result<&'a Value, Error> {
    let (at_a, at_b) = (field(a, "at")?, field(b, "at")?);
    let order = compare(at_b, at_a)?;
    let newer = order == Ordering::Greater
        || (equal(at_b, at_a) && compare(field(b, "revision")?, field(a, "revision")?)?.is_gt());
    Ok(if newer { b } else { a })
}

fn union(a: &Value, b: &Value) -> Result<Value, Error> {
    let mut members: Vec<Value> = Vec::new();
    for member in items(a)?.into_iter().chain(items(b)?) {
        if member.is_array() || member.is_object() {
            return Err(Error::Invalid);
        }
        if !members.iter().any(|known| equal(known, &member)) {
            members.push(member);
        }
    }
    Ok(Value::Array(sorted(members)?))
}

/// Two values of one kind joined; for `last`, the later write's.
pub(crate) fn join(a: &Value, b: &Value) -> Result<Value, Error> {
    let kind = field(a, "kind")?;
    if kind == "last" {
        return Ok(field(later(a, b)?, "value")?.clone());
    }
    let (x, y) = (field(a, "value")?, field(b, "value")?);
    match kind.as_str() {
        Some("count" | "sum") => add(x, y),
        Some("max") => larger(x, y),
        Some("min") => smaller(x, y),
        Some("set") => union(x, y),
        _ => Err(Error::Invalid),
    }
}

fn is_shaped(raw: &Value) -> Result<bool, Error> {
    if !raw.get("origin").is_some_and(Value::is_object) {
        return Ok(false);
    }
    let texts = raw.get("metric").is_some_and(Value::is_string)
        && raw.get("period").is_some_and(Value::is_string);
    let whole = is_int(raw.get("revision"));
    if !(texts && whole && raw.get("at").is_some_and(Value::is_number)) {
        return Ok(false);
    }
    Ok(record_error(raw)?.is_none())
}

/// Whether a stored value is a segment whose records all fit.
pub(crate) fn is_segment(raw: &Value) -> Result<bool, Error> {
    let Some(records) = raw.get("records").and_then(Value::as_array) else {
        return Ok(false);
    };
    let lists = raw.get("coverage").is_some_and(Value::is_array)
        && raw.get("tombstones").is_some_and(Value::is_array);
    if !lists {
        return Ok(false);
    }
    for record in records {
        if !is_shaped(record)? {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Records in one stored order, so equal segments are equal text.
pub(crate) fn ordered(records: Vec<Value>) -> Result<Vec<Value>, Error> {
    sorted_by_key(records, identity_of)
}

fn period_text(record: &Value) -> Result<&str, Error> {
    field(record, "period")?.as_str().ok_or(Error::Invalid)
}

/// The part of a finer period a consolidated one counts in: a day of a month, a month of a year.
pub(crate) fn unit_in(consolidated: &Value, period: &str) -> Result<String, Error> {
    let unit = if level_of(consolidated)? == Level::Month {
        period
    } else {
        head(period, 7)
    };
    Ok(unit.to_string())
}

/// Whether a consolidated record already counts a finer record of its series.
pub(crate) fn holds(consolidated: &Value, record: &Value) -> Result<bool, Error> {
    let own = field(consolidated, "period")?;
    let prefix = own.as_str().ok_or(Error::Invalid)?.to_string() + "-";
    let period = period_text(record)?;
    if !period.starts_with(&prefix) || series_of(consolidated)? != series_of(record)? {
        return Ok(false);
    }
    match consolidated.get("folded") {
        None | Some(Value::Null) => Ok(true),
        Some(folded) => contains(folded, &unit_in(own, period)?),
    }
}

/// Whether any of the consolidated records already counts a record.
pub(crate) fn is_held(consolidated: &[Value], record: &Value) -> Result<bool, Error> {
    any(consolidated, |other| holds(other, record))
}

/// The records no consolidated record among them already counts.
pub(crate) fn unheld(records: Vec<Value>) -> Result<Vec<Value>, Error> {
    let consolidated = kept(records.iter().cloned(), |record| {
        Ok(level_of(field(record, "period")?)? != Level::Day)
    })?;
    kept(records, |record| Ok(!is_held(&consolidated, record)?))
}

/// Several values of one series joined by their kind, with the latest time and revision.
pub(crate) fn join_all(records: &[Value]) -> Result<Value, Error> {
    let (first, rest) = records.split_first().ok_or(Error::Invalid)?;
    let mut total = first.clone();
    for record in rest {
        let value = join(&total, record)?;
        let at = larger(field(&total, "at")?, field(record, "at")?)?;
        let revision = larger(field(&total, "revision")?, field(record, "revision")?)?;
        let joined = with(record, "value", value)?;
        total = with(&with(&joined, "at", at)?, "revision", revision)?;
    }
    Ok(total)
}
