//! A consistent read of the datasets a full capture takes, as a backup file's manifest and entries.

use serde_json::{Map, Value, json};

use crate::datasets::{Dataset, Durability, is_record, keys_of, place_of};
use crate::session::Session;
use crate::text::{canonical, iso_time, sha256};
use crate::values::{get, is_truthy, items_or_none, sorted};
use crate::{Error, Refused};

/// Every essential dataset, and the secret ones named in `secrets`.
pub(crate) fn captured<'a>(
    datasets: &[&'a Dataset],
    secrets: Option<&Value>,
) -> Result<Vec<&'a Dataset>, Error> {
    let named = items_or_none(secrets)?;
    if named.iter().any(|name| name.is_array() || name.is_object()) {
        return Err(Error::Invalid);
    }
    let asked = |dataset: &Dataset| named.iter().any(|name| name == dataset.id.as_str());
    let wanted = |dataset: &&&Dataset| match dataset.durability {
        Durability::Essential => true,
        Durability::Secret => asked(dataset),
        _ => false,
    };
    Ok(datasets.iter().filter(wanted).copied().collect())
}

fn rows(
    session: &Session<'_>,
    dataset: &Dataset,
    keys: Vec<String>,
) -> Result<Option<Vec<Value>>, Error> {
    let mut rows = Vec::new();
    for key in keys {
        let Some(Value::Object(mut row)) = session.read(&key)?.filter(is_record) else {
            return Ok(None);
        };
        row.extend(place_of(dataset, &key));
        rows.push(Value::Object(row));
    }
    Ok(Some(rows))
}

// A history entry's rows are its segments, named by month or year: the first and last are its
// period.
fn period(dataset: &Dataset, rows: &[Value]) -> Result<Option<Value>, Error> {
    let ids = rows
        .iter()
        .filter_map(|row| row.get("id"))
        .cloned()
        .collect();
    let ids = sorted(ids)?;
    match (ids.first(), ids.last()) {
        (Some(first), Some(last)) if dataset.section == "history" => {
            Ok(Some(json!({ "from": first, "to": last })))
        }
        _ => Ok(None),
    }
}

fn entry(dataset: &Dataset, rows: &[Value]) -> Result<(Value, String), Error> {
    let text = canonical(&Value::Array(rows.to_vec()))?;
    let mut entry = json!({
        "id": dataset.id,
        "version": dataset.version,
        "path": format!("{}/{}.json", dataset.section, dataset.id),
        "size": text.len(),
        "sha256": sha256(&text),
        "records": rows.len(),
    });
    if let Some(period) = period(dataset, rows)? {
        entry["period"] = period;
    }
    Ok((entry, text))
}

fn scope(session: &Session<'_>, options: &Value) -> Result<Value, Error> {
    if is_truthy(get(options, "all")?) {
        return Ok(json!("all"));
    }
    let account = match get(options, "account")? {
        None | Some(Value::Null) => json!(session.active),
        Some(account) => account.clone(),
    };
    Ok(json!({ "account": account }))
}

/// Reads the datasets under one watermark; one that does not read fails the capture unless
/// `partial` names it in the manifest instead.
pub(crate) fn capture(session: &Session<'_>, options: &Value) -> Result<Value, Error> {
    let keys = session.records.sorted_keys()?;
    let scope = scope(session, options)?;
    let (mut entries, mut texts, mut missing) = (Vec::new(), Map::new(), Vec::new());
    for dataset in captured(&session.datasets, get(options, "secrets")?)? {
        match rows(session, dataset, keys_of(&keys, dataset, Some(&scope))?)? {
            None => missing.push(Value::from(dataset.id.as_str())),
            Some(rows) => {
                let (entry, text) = entry(dataset, &rows)?;
                texts.insert(
                    entry["path"].as_str().unwrap_or_default().to_string(),
                    text.into(),
                );
                entries.push(entry);
            }
        }
    }
    let ids = missing.iter().filter_map(Value::as_str).collect::<Vec<_>>();
    if !missing.is_empty() && !is_truthy(get(options, "partial")?) {
        return Err(Refused::new("incomplete")
            .with("datasets", ids.join(","))
            .into());
    }
    let complete = if missing.is_empty() {
        json!(true)
    } else {
        Value::Array(missing)
    };
    let manifest = json!({
        "format": "shelveslabs-backup",
        "formatVersion": 1,
        "product": session.product,
        "createdAt": iso_time(session.now)?,
        "scope": scope,
        "complete": complete,
        "watermark": session.watermark,
        "datasets": entries,
    });
    Ok(json!({ "manifest": manifest, "entries": texts }))
}
