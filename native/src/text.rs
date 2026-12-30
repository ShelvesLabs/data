//! JSON text as the Python side writes it, and the SHA-256 of text.

use std::fmt::Write as _;

use serde_json::{Map, Number, Value};
use sha2::{Digest, Sha256};

use crate::Error;

/// No spaces and keys in their order: `JSON.stringify` of a value read from JSON.
pub fn compact(value: &Value) -> Result<String, Error> {
    let mut out = String::new();
    write_value(&mut out, value, false)?;
    Ok(out)
}

/// The canonical form: keys sorted, no spaces.
pub fn canonical(value: &Value) -> Result<String, Error> {
    let mut out = String::new();
    write_value(&mut out, value, true)?;
    Ok(out)
}

/// Whether two values hold the same content, whatever the order of their keys.
pub fn same(a: &Value, b: &Value) -> Result<bool, Error> {
    Ok(canonical(a)? == canonical(b)?)
}

pub fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest
        .iter()
        .fold(String::with_capacity(64), |mut out, byte| {
            let _ = write!(out, "{byte:02x}");
            out
        })
}

/// Days since 1970-01-01 as a civil date, for the years a date can hold.
fn civil(days: i64) -> Option<(i64, i64, i64)> {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    (1..=9999).contains(&year).then_some((year, month, day))
}

/// A UTC instant as `toISOString` writes it.
pub(crate) fn iso_time(milliseconds: i64) -> Result<String, Error> {
    let (days, rest) = (
        milliseconds.div_euclid(86_400_000),
        milliseconds.rem_euclid(86_400_000),
    );
    let (year, month, day) = civil(days).ok_or(Error::Invalid)?;
    let (hour, minute) = (rest / 3_600_000, rest / 60_000 % 60);
    let (second, milli) = (rest / 1000 % 60, rest % 1000);
    Ok(format!(
        "{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{milli:03}Z"
    ))
}

fn write_value(out: &mut String, value: &Value, sorted: bool) -> Result<(), Error> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => out.push_str(&number_text(number)?),
        Value::String(text) => write_string(out, text),
        Value::Array(items) => write_array(out, items, sorted)?,
        Value::Object(map) => write_object(out, map, sorted)?,
    }
    Ok(())
}

fn write_array(out: &mut String, items: &[Value], sorted: bool) -> Result<(), Error> {
    out.push('[');
    for (at, item) in items.iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        write_value(out, item, sorted)?;
    }
    out.push(']');
    Ok(())
}

fn write_object(out: &mut String, map: &Map<String, Value>, sorted: bool) -> Result<(), Error> {
    let mut entries: Vec<_> = map.iter().collect();
    if sorted {
        entries.sort_by(|a, b| a.0.cmp(b.0));
    }
    out.push('{');
    for (at, (key, item)) in entries.into_iter().enumerate() {
        if at > 0 {
            out.push(',');
        }
        write_string(out, key);
        out.push(':');
        write_value(out, item, sorted)?;
    }
    out.push('}');
    Ok(())
}

fn write_string(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if c < ' ' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// Whether a number was written without a fraction or an exponent: a whole number of any size.
pub(crate) fn is_whole_text(number: &Number) -> bool {
    !number.to_string().contains(['.', 'e', 'E'])
}

/// A number as the Python side writes it back: whole numbers without a fraction, the shortest
/// text that reads back otherwise.
fn number_text(number: &Number) -> Result<String, Error> {
    let text = number.to_string();
    if is_whole_text(number) {
        return Ok(if text == "-0" { "0".to_string() } else { text });
    }
    let value: f64 = text.parse().map_err(|_| Error::Invalid)?;
    if !value.is_finite() {
        return Err(Error::Invalid);
    }
    Ok(if value.fract() == 0.0 {
        whole(value)
    } else {
        fraction(value)
    })
}

/// The exact digits of a whole float, as Python's `int` gives them.
fn whole(value: f64) -> String {
    if value.abs() < 1e18 {
        return format!("{}", value as i64);
    }
    let digits = exact_digits(value.abs());
    if value < 0.0 {
        format!("-{digits}")
    } else {
        digits
    }
}

const LIMB: u64 = 1_000_000_000;

fn exact_digits(value: f64) -> String {
    let bits = value.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32 - 1075;
    let mantissa = (bits & ((1 << 52) - 1)) | (1 << 52);
    let mut limbs = vec![
        mantissa % LIMB,
        mantissa / LIMB % LIMB,
        mantissa / LIMB / LIMB,
    ];
    for _ in 0..exponent {
        double(&mut limbs);
    }
    while limbs.len() > 1 && limbs.last() == Some(&0) {
        limbs.pop();
    }
    let mut text = limbs.pop().unwrap_or_default().to_string();
    for limb in limbs.iter().rev() {
        let _ = write!(text, "{limb:09}");
    }
    text
}

fn double(limbs: &mut Vec<u64>) {
    let mut carry = 0;
    for limb in limbs.iter_mut() {
        let next = *limb * 2 + carry;
        *limb = next % LIMB;
        carry = next / LIMB;
    }
    if carry > 0 {
        limbs.push(carry);
    }
}

/// Python's `repr` of a float with a fraction: plain from 1e-4 up, an exponent of two digits or
/// more below that.
fn fraction(value: f64) -> String {
    let shortest = format!("{:e}", value.abs());
    let (mantissa, exponent) = shortest.split_once('e').unwrap_or((&shortest, "0"));
    let exponent: i32 = exponent.parse().unwrap_or_default();
    let digits = mantissa.replace('.', "");
    let sign = if value < 0.0 { "-" } else { "" };
    let point = exponent + 1;
    if point <= -4 || point > 16 {
        format!("{sign}{}", scientific(&digits, exponent))
    } else {
        format!("{sign}{}", plain(&digits, point))
    }
}

fn scientific(digits: &str, exponent: i32) -> String {
    let (first, rest) = digits.split_at(1);
    let sign = if exponent < 0 { '-' } else { '+' };
    let dot = if rest.is_empty() { "" } else { "." };
    format!("{first}{dot}{rest}e{sign}{:02}", exponent.abs())
}

fn plain(digits: &str, point: i32) -> String {
    if point <= 0 {
        return format!("0.{}{digits}", "0".repeat(point.unsigned_abs() as usize));
    }
    let point = point as usize;
    format!("{}.{}", &digits[..point], &digits[point..])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn written(text: &str) -> String {
        compact(&serde_json::from_str(text).unwrap()).unwrap()
    }

    #[test]
    fn numbers_read_back_as_python_writes_them() {
        let cases = [
            ("-0", "0"),
            ("-0.0", "0"),
            ("2.0", "2"),
            ("1e2", "100"),
            ("1.50", "1.5"),
            ("0.0001", "0.0001"),
            ("0.00001", "1e-05"),
            ("-1.5e-7", "-1.5e-07"),
            ("1e-400", "0"),
            ("1234567890123456.7", "1234567890123456.8"),
            ("0.1", "0.1"),
            (
                "123456789012345678901234567890",
                "123456789012345678901234567890",
            ),
            ("1e22", "10000000000000000000000"),
        ];
        for (input, expected) in cases {
            assert_eq!(written(input), expected, "{input}");
        }
    }

    #[test]
    fn a_number_past_the_float_range_is_not_written() {
        let value: Value = serde_json::from_str("[1e400]").unwrap();
        assert!(matches!(compact(&value), Err(Error::Invalid)));
    }

    #[test]
    fn strings_escape_what_json_needs_and_nothing_more() {
        let value = json!("a\"\\\n\r\t\u{8}\u{c}\u{1}\u{1f}\u{7f}é😀\u{2028}");
        assert_eq!(
            compact(&value).unwrap(),
            "\"a\\\"\\\\\\n\\r\\t\\b\\f\\u0001\\u001f\u{7f}é😀\u{2028}\""
        );
    }

    #[test]
    fn keys_keep_their_order_unless_canonical() {
        let value: Value = serde_json::from_str(r#"{"b":1,"a":{"d":[],"c":{}}}"#).unwrap();
        assert_eq!(compact(&value).unwrap(), r#"{"b":1,"a":{"d":[],"c":{}}}"#);
        assert_eq!(canonical(&value).unwrap(), r#"{"a":{"c":{},"d":[]},"b":1}"#);
    }

    #[test]
    fn writes_an_instant_as_iso_text() {
        let cases = [
            (0, "1970-01-01T00:00:00.000Z"),
            (1_000_000_000_000, "2001-09-09T01:46:40.000Z"),
            (-86_400_001, "1969-12-30T23:59:59.999Z"),
            (253_402_300_799_999, "9999-12-31T23:59:59.999Z"),
            (-62_135_596_800_000, "0001-01-01T00:00:00.000Z"),
        ];
        for (milliseconds, text) in cases {
            assert_eq!(iso_time(milliseconds).unwrap(), text);
        }
        assert!(iso_time(253_402_300_800_000).is_err());
    }
}
