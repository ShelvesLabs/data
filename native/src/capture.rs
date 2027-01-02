use serde_json::{Map, Value, json};

use crate::datasets::{Dataset, Durability, filter_keys, is_record, parse_place};
use crate::session::Session;
use crate::text::{canonical, format_iso_time, sha256};
use crate::values::{get, is_truthy, list_items_or_empty, sort_values};
use crate::{Error, Refused};

fn captured_datasets<'a>(
    datasets: &[&'a Dataset],
    secrets: Option<&Value>,
) -> Result<Vec<&'a Dataset>, Error> {
    let named = list_items_or_empty(secrets)?;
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

fn read_rows(
    session: &Session<'_>,
    dataset: &Dataset,
    keys: Vec<String>,
) -> Result<Option<Vec<Value>>, Error> {
    let mut rows = Vec::new();
    for key in keys {
        let Some(Value::Object(mut row)) = session.read(&key)?.filter(is_record) else {
            return Ok(None);
        };
        row.extend(parse_place(dataset, &key));
        rows.push(Value::Object(row));
    }
    Ok(Some(rows))
}

fn build_entry(dataset: &Dataset, rows: &[Value]) -> Result<(Value, String), Error> {
    let text = canonical(&Value::Array(rows.to_vec()))?;
    let mut entry = json!({
        "id": dataset.id,
        "version": dataset.version,
        "path": format!("{}/{}.json", dataset.section, dataset.id),
        "size": text.len(),
        "sha256": sha256(&text),
        "records": rows.len(),
    });
    if dataset.section == "history" {
        let ids = rows.iter().filter_map(|row| row.get("id")).cloned();
        let ids = sort_values(ids.collect())?;
        if let (Some(first), Some(last)) = (ids.first(), ids.last()) {
            entry["period"] = json!({ "from": first, "to": last });
        }
    }
    Ok((entry, text))
}

fn read_scope(session: &Session<'_>, options: &Value) -> Result<Value, Error> {
    if is_truthy(get(options, "all")?) {
        return Ok(json!("all"));
    }
    let account = match get(options, "account")? {
        None | Some(Value::Null) => json!(session.active),
        Some(account) => account.clone(),
    };
    Ok(json!({ "account": account }))
}

pub(crate) fn capture(session: &Session<'_>, options: &Value) -> Result<Value, Error> {
    let keys = session.records.sorted_keys()?;
    let scope = read_scope(session, options)?;
    let (mut entries, mut texts, mut missing) = (Vec::new(), Map::new(), Vec::new());
    for dataset in captured_datasets(&session.datasets, get(options, "secrets")?)? {
        match read_rows(session, dataset, filter_keys(&keys, dataset, Some(&scope))?)? {
            None => missing.push(Value::from(dataset.id.as_str())),
            Some(rows) => {
                let (entry, text) = build_entry(dataset, &rows)?;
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
        "createdAt": format_iso_time(session.now)?,
        "scope": scope,
        "complete": complete,
        "watermark": session.watermark,
        "datasets": entries,
    });
    Ok(json!({ "manifest": manifest, "entries": texts }))
}
