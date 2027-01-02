use std::cmp::Ordering;

use serde_json::{Value, json};

use super::periods::{Level, is_period, period_level, period_range};
use crate::Error;
use crate::text::compact;
use crate::values::{
    add, compare, contains, field, get, is_equal, is_int, is_truthy, list_items, pick_larger,
    pick_smaller, set_field, sort_by_key, sort_values, take_chars, try_any, try_filter,
};

pub(crate) fn series_key(record: &Value) -> Result<String, Error> {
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

pub(crate) fn record_key(record: &Value) -> Result<String, Error> {
    let period = field(record, "period")?.as_str().ok_or(Error::Invalid)?;
    Ok(series_key(record)? + period)
}

fn is_count(value: &Value) -> bool {
    if is_int(Some(value)) {
        return !value.to_string().starts_with('-') || value.as_f64() == Some(0.0);
    }
    value
        .as_f64()
        .is_some_and(|float| float.fract() == 0.0 && float >= 0.0)
}

fn is_text_list(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().all(Value::is_string))
}

fn fits_kind(kind: &Value, value: Option<&Value>) -> Result<bool, Error> {
    if kind.is_array() || kind.is_object() {
        return Err(Error::Invalid);
    }
    let Some(value) = value else {
        return Ok(false);
    };
    Ok(match kind.as_str() {
        Some("count") => value.is_number() && is_count(value),
        Some("sum" | "max" | "min" | "last") => value.is_number(),
        Some("set") => is_text_list(value),
        _ => false,
    })
}

pub(crate) fn pick_later<'a>(a: &'a Value, b: &'a Value) -> Result<&'a Value, Error> {
    let (at_a, at_b) = (field(a, "at")?, field(b, "at")?);
    let order = compare(at_b, at_a)?;
    let newer = order == Ordering::Greater
        || (is_equal(at_b, at_a) && compare(field(b, "revision")?, field(a, "revision")?)?.is_gt());
    Ok(if newer { b } else { a })
}

fn join_members(a: &Value, b: &Value) -> Result<Value, Error> {
    let mut members: Vec<Value> = Vec::new();
    for member in list_items(a)?.into_iter().chain(list_items(b)?) {
        if member.is_array() || member.is_object() {
            return Err(Error::Invalid);
        }
        if !members.iter().any(|known| is_equal(known, &member)) {
            members.push(member);
        }
    }
    Ok(Value::Array(sort_values(members)?))
}

pub(crate) fn join_values(a: &Value, b: &Value) -> Result<Value, Error> {
    let kind = field(a, "kind")?;
    if kind == "last" {
        return Ok(field(pick_later(a, b)?, "value")?.clone());
    }
    let (x, y) = (field(a, "value")?, field(b, "value")?);
    match kind.as_str() {
        Some("count" | "sum") => add(x, y),
        Some("max") => pick_larger(x, y),
        Some("min") => pick_smaller(x, y),
        Some("set") => join_members(x, y),
        _ => Err(Error::Invalid),
    }
}

fn is_record(raw: &Value) -> Result<bool, Error> {
    if !raw.get("origin").is_some_and(Value::is_object) {
        return Ok(false);
    }
    let texts = raw.get("metric").is_some_and(Value::is_string) && is_period(raw.get("period"));
    let whole = is_int(raw.get("revision"));
    if !(texts && whole && raw.get("at").is_some_and(Value::is_number)) {
        return Ok(false);
    }
    fits_kind(raw.get("kind").unwrap_or(&Value::Null), raw.get("value"))
}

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
        if !is_record(record)? {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn sort_records(records: Vec<Value>) -> Result<Vec<Value>, Error> {
    sort_by_key(records, record_key)
}

fn period_text(record: &Value) -> Result<&str, Error> {
    field(record, "period")?.as_str().ok_or(Error::Invalid)
}

pub(crate) fn record_range(record: &Value) -> Result<Value, Error> {
    period_range(period_text(record)?)
}

pub(crate) fn folded_unit(consolidated: &Value, period: &str) -> Result<String, Error> {
    let unit = if period_level(consolidated)? == Level::Month {
        period
    } else {
        take_chars(period, 7)
    };
    Ok(unit.to_string())
}

fn has_folded(consolidated: &Value, record: &Value) -> Result<bool, Error> {
    let own = field(consolidated, "period")?;
    let prefix = own.as_str().ok_or(Error::Invalid)?.to_string() + "-";
    let period = period_text(record)?;
    if !period.starts_with(&prefix) || series_key(consolidated)? != series_key(record)? {
        return Ok(false);
    }
    match consolidated.get("folded") {
        None | Some(Value::Null) => Ok(true),
        Some(folded) => contains(folded, &folded_unit(own, period)?),
    }
}

pub(crate) fn list_counted_ranges(record: &Value) -> Result<Vec<Value>, Error> {
    match record.get("folded").and_then(Value::as_array) {
        Some(units) if !units.is_empty() && units.iter().all(|unit| is_period(Some(unit))) => units
            .iter()
            .filter_map(Value::as_str)
            .map(period_range)
            .collect(),
        _ => Ok(vec![record_range(record)?]),
    }
}

pub(crate) fn is_folded(consolidated: &[Value], record: &Value) -> Result<bool, Error> {
    try_any(consolidated, |other| has_folded(other, record))
}

pub(crate) fn drop_folded(records: Vec<Value>) -> Result<Vec<Value>, Error> {
    let consolidated = try_filter(records.iter().cloned(), |record| {
        Ok(period_level(field(record, "period")?)? != Level::Day)
    })?;
    try_filter(records, |record| Ok(!is_folded(&consolidated, record)?))
}

pub(crate) fn join_records(records: &[Value]) -> Result<Value, Error> {
    let (first, rest) = records.split_first().ok_or(Error::Invalid)?;
    let mut total = first.clone();
    for record in rest {
        let value = join_values(&total, record)?;
        let at = pick_larger(field(&total, "at")?, field(record, "at")?)?;
        let revision = pick_larger(field(&total, "revision")?, field(record, "revision")?)?;
        let joined = set_field(record, "value", value)?;
        total = set_field(&set_field(&joined, "at", at)?, "revision", revision)?;
    }
    Ok(total)
}
