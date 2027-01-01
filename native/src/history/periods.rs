use serde_json::{Value, json};

use crate::values::{compare, field, pick_larger, pick_smaller, slice_chars, take_chars};
use crate::{Error, Refused};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Level {
    Day,
    Month,
    Year,
}

pub(crate) fn period_level(period: &Value) -> Result<Level, Error> {
    let length = match period {
        Value::String(text) => text.chars().count(),
        Value::Array(items) => items.len(),
        Value::Object(map) => map.len(),
        _ => return Err(Error::Invalid),
    };
    Ok(match length {
        10 => Level::Day,
        7 => Level::Month,
        _ => Level::Year,
    })
}

fn count_days(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn parse_number(text: &str) -> Option<i64> {
    text.trim().parse().ok()
}

fn parse_day(text: &str) -> Option<(i64, i64, i64)> {
    let bytes = text.as_bytes();
    let digits = |range: std::ops::Range<usize>| bytes[range].iter().all(u8::is_ascii_digit);
    let shaped = bytes.len() == 10 && bytes[4] == b'-' && bytes[7] == b'-';
    if !shaped || !digits(0..4) || !digits(5..7) || !digits(8..10) {
        return None;
    }
    let (year, month, day) = (
        parse_number(&text[..4])?,
        parse_number(&text[5..7])?,
        parse_number(&text[8..])?,
    );
    let valid =
        year >= 1 && (1..=12).contains(&month) && (1..=count_days(year, month)).contains(&day);
    valid.then_some((year, month, day))
}

fn has_period_shape(text: &str) -> bool {
    let bytes = text.as_bytes();
    let digit_at = |at: usize| bytes[at].is_ascii_digit();
    let shaped = match bytes.len() {
        4 => true,
        7 => bytes[4] == b'-' && (5..7).all(digit_at),
        10 => bytes[4] == b'-' && bytes[7] == b'-' && [5, 6, 8, 9].into_iter().all(digit_at),
        _ => false,
    };
    shaped && (0..4).all(digit_at)
}

fn first_day(period: &str) -> String {
    take_chars(&format!("{period}-01-01"), 10).to_string()
}

pub(crate) fn is_period(period: Option<&Value>) -> bool {
    let Some(text) = period.and_then(Value::as_str) else {
        return false;
    };
    // Years before 100 do not read back the same through the renderer's dates.
    has_period_shape(text) && parse_day(&first_day(text)).is_some_and(|(year, _, _)| year >= 100)
}

fn next_day(start: &str) -> Result<String, Error> {
    let (year, month, day) = parse_day(start).ok_or(Error::Invalid)?;
    let (year, month, day) = match (day == count_days(year, month), month == 12) {
        (false, _) => (year, month, day + 1),
        (true, false) => (year, month + 1, 1),
        (true, true) => (year + 1, 1, 1),
    };
    if year > 9999 {
        return Err(Error::Invalid);
    }
    Ok(format!("{year:04}-{month:02}-{day:02}"))
}

fn next_month(year: i64, month: i64) -> Result<String, Error> {
    let year = year + month.div_euclid(12);
    if !(1..=9999).contains(&year) {
        return Err(Error::Invalid);
    }
    Ok(format!("{year:04}-{:02}-01", month.rem_euclid(12) + 1))
}

pub(crate) fn period_range(period: &str) -> Result<Value, Error> {
    let start = first_day(period);
    let year = parse_number(take_chars(&start, 4)).ok_or(Error::Invalid)?;
    let month = parse_number(slice_chars(&start, 5, 7)).ok_or(Error::Invalid)?;
    let end = match period_level(&Value::from(period))? {
        Level::Day => next_day(&start)?,
        Level::Month => next_month(year, month)?,
        Level::Year => format!("{}-01-01", year + 1),
    };
    Ok(json!({ "from": start, "to": end }))
}

fn from(range: &Value) -> Result<&Value, Error> {
    field(range, "from")
}

fn to(range: &Value) -> Result<&Value, Error> {
    field(range, "to")
}

pub(crate) fn is_inside(inner: &Value, outer: &Value) -> Result<bool, Error> {
    Ok(compare(from(inner)?, from(outer)?)?.is_ge() && compare(to(inner)?, to(outer)?)?.is_le())
}

pub(crate) fn overlaps(a: &Value, b: &Value) -> Result<bool, Error> {
    Ok(compare(from(a)?, to(b)?)?.is_lt() && compare(from(b)?, to(a)?)?.is_lt())
}

fn is_day(end: Option<&Value>) -> bool {
    end.and_then(Value::as_str)
        .is_some_and(|text| text.chars().count() == 10)
        && is_period(end)
}

pub(crate) fn check_range(raw: Option<&Value>) -> Result<Value, Error> {
    let ends = match raw {
        Some(Value::Object(map)) => [map.get("from"), map.get("to")],
        _ => [None, None],
    };
    if !ends.iter().all(|end| is_day(*end)) {
        let refused = Refused::new("bad-period").with("from", crate::values::as_text(ends[0]));
        return Err(refused.with("to", crate::values::as_text(ends[1])).into());
    }
    let [Some(start), Some(end)] = ends else {
        return Err(Error::Invalid);
    };
    if compare(start, end)?.is_ge() {
        let mut refused = Refused::new("bad-range");
        refused.params = raw.and_then(Value::as_object).cloned().unwrap_or_default();
        return Err(refused.into());
    }
    Ok(json!({ "from": start, "to": end }))
}

fn require_text(value: &Value) -> Result<&str, Error> {
    value.as_str().ok_or(Error::Invalid)
}

pub(crate) fn list_months(span: &Value) -> Result<Vec<String>, Error> {
    let end = require_text(to(span)?)?;
    let mut months = Vec::new();
    let mut month = take_chars(require_text(from(span)?)?, 7).to_string();
    while month.as_str() < end {
        let next = period_range(&month)?;
        months.push(month);
        month = take_chars(require_text(to(&next)?)?, 7).to_string();
    }
    Ok(months)
}

pub(crate) fn list_years(span: &Value) -> Result<Vec<String>, Error> {
    let end = require_text(to(span)?)?;
    let mut year = parse_number(take_chars(require_text(from(span)?)?, 4)).ok_or(Error::Invalid)?;
    let mut years = Vec::new();
    while format!("{year}-01-01").as_str() < end {
        years.push(year.to_string());
        year += 1;
    }
    Ok(years)
}

pub(crate) fn join_ranges(ranges: Vec<Value>) -> Result<Vec<Value>, Error> {
    let mut out: Vec<Value> = Vec::new();
    for span in crate::values::sort_by(ranges, |item| from(item).cloned())? {
        match out.last_mut() {
            Some(last) if compare(from(&span)?, to(last)?)?.is_le() => {
                let end = pick_larger(to(last)?, to(&span)?)?;
                *last = json!({ "from": from(last)?, "to": end });
            }
            _ => out.push(span),
        }
    }
    Ok(out)
}

pub(crate) fn clip_range(span: &Value, within: &Value) -> Result<Option<Value>, Error> {
    let start = pick_larger(from(span)?, from(within)?)?;
    let end = pick_smaller(to(span)?, to(within)?)?;
    let part = compare(&start, &end)?.is_lt();
    Ok(part.then(|| json!({ "from": start, "to": end })))
}

pub(crate) fn cut_range(span: &Value, cut: &Value) -> Result<Vec<Value>, Error> {
    if !overlaps(span, cut)? {
        return Ok(vec![span.clone()]);
    }
    let parts = [
        json!({ "from": from(span)?, "to": from(cut)? }),
        json!({ "from": to(cut)?, "to": to(span)? }),
    ];
    let mut kept = Vec::new();
    for part in parts {
        if compare(from(&part)?, to(&part)?)?.is_lt() {
            kept.push(part);
        }
    }
    Ok(kept)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_a_real_period() {
        for period in ["2026", "2026-02", "2024-02-29", "0100-01-01"] {
            assert!(is_period(Some(&json!(period))), "{period}");
        }
        for period in ["0099", "2026-13", "2023-02-29", "2026-1", "202a"] {
            assert!(!is_period(Some(&json!(period))), "{period}");
        }
    }

    #[test]
    fn covers_the_days_of_each_level() {
        let range = |period| period_range(period).unwrap();
        assert_eq!(
            range("2026-12-31"),
            json!({ "from": "2026-12-31", "to": "2027-01-01" })
        );
        assert_eq!(
            range("2026-12"),
            json!({ "from": "2026-12-01", "to": "2027-01-01" })
        );
        assert_eq!(
            range("2026"),
            json!({ "from": "2026-01-01", "to": "2027-01-01" })
        );
        assert!(period_range("9999-12-31").is_err());
    }
}
