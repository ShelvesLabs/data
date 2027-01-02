use std::cmp::Ordering;

use serde_json::{Number, Value};

use crate::Error;
use crate::text::is_integer;

// Python's `str`, which the parameters of a refusal follow.
pub(crate) fn as_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "None".to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Bool(flag)) => if *flag { "True" } else { "False" }.to_string(),
        Some(other) => other.to_string(),
    }
}

pub(crate) fn is_truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64() != Some(0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(map)) => !map.is_empty(),
    }
}

pub(crate) fn is_int(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(number)) if is_integer(number))
}

fn as_number(value: &Value) -> Option<f64> {
    match value {
        Value::Bool(flag) => Some(f64::from(u8::from(*flag))),
        Value::Number(number) => number.as_f64(),
        _ => None,
    }
}

fn as_whole(value: &Value) -> Option<i128> {
    match value {
        Value::Bool(flag) => Some(i128::from(*flag)),
        Value::Number(number) if is_integer(number) => number.to_string().parse().ok(),
        _ => None,
    }
}

// As Python's `==`: `True` equals 1, and 1 equals 1.0.
pub(crate) fn is_equal(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Array(x), Value::Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(a, b)| is_equal(a, b))
        }
        (Value::Object(x), Value::Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .all(|(key, a)| y.get(key).is_some_and(|b| is_equal(a, b)))
        }
        _ => match (as_number(a), as_number(b)) {
            (Some(x), Some(y)) => x == y,
            _ => a == b,
        },
    }
}

pub(crate) fn compare(a: &Value, b: &Value) -> Result<Ordering, Error> {
    if let (Value::String(x), Value::String(y)) = (a, b) {
        return Ok(x.cmp(y));
    }
    if let (Some(x), Some(y)) = (as_whole(a), as_whole(b)) {
        return Ok(x.cmp(&y));
    }
    let (x, y) = (as_number(a), as_number(b));
    x.zip(y)
        .and_then(|(x, y)| x.partial_cmp(&y))
        .ok_or(Error::Invalid)
}

pub(crate) fn is_greater(a: &Value, b: &Value) -> Result<bool, Error> {
    Ok(compare(a, b)? == Ordering::Greater)
}

pub(crate) fn pick_larger(a: &Value, b: &Value) -> Result<Value, Error> {
    Ok(if is_greater(b, a)? { b } else { a }.clone())
}

pub(crate) fn pick_smaller(a: &Value, b: &Value) -> Result<Value, Error> {
    Ok(if is_greater(a, b)? { b } else { a }.clone())
}

fn parse_number(text: String) -> Result<Value, Error> {
    serde_json::from_str::<Number>(&text)
        .map(Value::Number)
        .map_err(|_| Error::Invalid)
}

pub(crate) fn add(a: &Value, b: &Value) -> Result<Value, Error> {
    if let (Some(x), Some(y)) = (as_whole(a), as_whole(b)) {
        return parse_number(x.checked_add(y).ok_or(Error::Invalid)?.to_string());
    }
    let sum = as_number(a).zip(as_number(b)).map(|(x, y)| x + y);
    let sum = sum.and_then(Number::from_f64).ok_or(Error::Invalid)?;
    Ok(Value::Number(sum))
}

pub(crate) fn increment(value: &Value) -> Result<Value, Error> {
    add(value, &Value::from(1))
}

pub(crate) fn is_number(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(_)))
}

// What Python iterates: items, keys or characters.
pub(crate) fn list_items(value: &Value) -> Result<Vec<Value>, Error> {
    match value {
        Value::Array(items) => Ok(items.clone()),
        Value::Object(map) => Ok(map.keys().cloned().map(Value::String).collect()),
        Value::String(text) => Ok(text.chars().map(|c| Value::String(c.into())).collect()),
        _ => Err(Error::Invalid),
    }
}

pub(crate) fn list_items_or_empty(value: Option<&Value>) -> Result<Vec<Value>, Error> {
    match value {
        Some(value) if is_truthy(Some(value)) => list_items(value),
        _ => Ok(Vec::new()),
    }
}

pub(crate) fn contains(container: &Value, name: &str) -> Result<bool, Error> {
    match container {
        Value::Array(items) => Ok(items.iter().any(|item| item.as_str() == Some(name))),
        Value::Object(map) => Ok(map.contains_key(name)),
        Value::String(text) => Ok(text.contains(name)),
        _ => Err(Error::Invalid),
    }
}

pub(crate) fn is_selected(only: Option<&Value>, name: &str) -> Result<bool, Error> {
    match only {
        None | Some(Value::Null) => Ok(true),
        Some(container) => contains(container, name),
    }
}

pub(crate) fn sort_by(
    values: Vec<Value>,
    key: impl Fn(&Value) -> Result<Value, Error>,
) -> Result<Vec<Value>, Error> {
    let mut keyed = values
        .into_iter()
        .map(|value| Ok((key(&value)?, value)))
        .collect::<Result<Vec<_>, Error>>()?;
    let mut failed = false;
    keyed.sort_by(|a, b| {
        compare(&a.0, &b.0).unwrap_or_else(|_| {
            failed = true;
            Ordering::Equal
        })
    });
    if failed {
        return Err(Error::Invalid);
    }
    Ok(keyed.into_iter().map(|(_, value)| value).collect())
}

pub(crate) fn sort_values(values: Vec<Value>) -> Result<Vec<Value>, Error> {
    sort_by(values, |value| Ok(value.clone()))
}

pub(crate) fn sort_by_key<T>(
    values: Vec<T>,
    key: impl Fn(&T) -> Result<String, Error>,
) -> Result<Vec<T>, Error> {
    let mut keyed = values
        .into_iter()
        .map(|value| Ok((key(&value)?, value)))
        .collect::<Result<Vec<_>, Error>>()?;
    keyed.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(keyed.into_iter().map(|(_, value)| value).collect())
}

pub(crate) fn field<'a>(value: &'a Value, name: &str) -> Result<&'a Value, Error> {
    value
        .as_object()
        .and_then(|map| map.get(name))
        .ok_or(Error::Invalid)
}

pub(crate) fn get<'a>(value: &'a Value, name: &str) -> Result<Option<&'a Value>, Error> {
    value
        .as_object()
        .map(|map| map.get(name))
        .ok_or(Error::Invalid)
}

pub(crate) fn set_field(value: &Value, name: &str, item: Value) -> Result<Value, Error> {
    let mut map = value.as_object().ok_or(Error::Invalid)?.clone();
    map.insert(name.to_string(), item);
    Ok(Value::Object(map))
}

// Python's `int(value)`.
pub(crate) fn to_int(value: Option<&Value>) -> Result<i64, Error> {
    match value {
        Some(Value::String(text)) => text.trim().parse().map_err(|_| Error::Invalid),
        Some(other) => truncate(other),
        None => Err(Error::Invalid),
    }
}

fn truncate(value: &Value) -> Result<i64, Error> {
    if let Some(whole) = as_whole(value) {
        return i64::try_from(whole).map_err(|_| Error::Invalid);
    }
    let float = as_number(value)
        .filter(|float| float.is_finite())
        .ok_or(Error::Invalid)?;
    let float = float.trunc();
    if float.abs() < 9.2e18 {
        Ok(float as i64)
    } else {
        Err(Error::Invalid)
    }
}

pub(crate) fn take_chars(text: &str, count: usize) -> &str {
    text.char_indices()
        .nth(count)
        .map_or(text, |(at, _)| &text[..at])
}

pub(crate) fn slice_chars(text: &str, from: usize, to: usize) -> &str {
    let rest = text
        .char_indices()
        .nth(from)
        .map_or("", |(at, _)| &text[at..]);
    take_chars(rest, to - from)
}

pub(crate) fn try_filter<T>(
    values: impl IntoIterator<Item = T>,
    mut test: impl FnMut(&T) -> Result<bool, Error>,
) -> Result<Vec<T>, Error> {
    let mut found = Vec::new();
    for value in values {
        if test(&value)? {
            found.push(value);
        }
    }
    Ok(found)
}

pub(crate) fn try_any<T>(
    values: impl IntoIterator<Item = T>,
    mut test: impl FnMut(T) -> Result<bool, Error>,
) -> Result<bool, Error> {
    for value in values {
        if test(value)? {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn drop_duplicates(values: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut found: Vec<Value> = Vec::new();
    for value in values {
        if !found.iter().any(|known| is_equal(known, &value)) {
            found.push(value);
        }
    }
    found
}
