//! The backup file: a manifest and one entry per dataset, as a ZIP archive or as one JSON text,
//! written and read as the other sides do.

use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};

use crate::archive::{ENTRIES, FILE, bad_path, read_zip, write_zip};
use crate::files::{read_limited, write_new};
use crate::text::{canonical, is_whole_text, sha256};
use crate::values::{as_text, equal};
use crate::{Error, Refused};

const MANIFEST: &str = "manifest.json";
const ZIP_START: u8 = 0x50;
const TEXT_START: u8 = 0x7b;

/// How a backup file holds its capture.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Container {
    /// A ZIP archive, the manifest first and then one entry per dataset.
    Archive,
    /// One JSON text, for a place that keeps only text.
    Text,
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a Value, Error> {
    value.get(name).ok_or(Error::Invalid)
}

/// A backup file in the chosen container.
pub fn write_backup(capture: &Value, container: Container) -> Result<Vec<u8>, Error> {
    if container == Container::Text {
        return Ok(canonical(capture)?.into_bytes());
    }
    let entries = field(capture, "entries")?
        .as_object()
        .ok_or(Error::Invalid)?;
    let manifest = canonical(field(capture, "manifest")?)?;
    let mut files = vec![(MANIFEST.to_string(), manifest.into_bytes())];
    for (path, text) in entries {
        let text = text.as_str().ok_or(Error::Invalid)?;
        files.push((path.clone(), text.as_bytes().to_vec()));
    }
    write_zip(&files)
}

fn bad_entry(path: &str) -> Refused {
    Refused::new("bad-entry").with("path", path)
}

fn from_text(data: &[u8]) -> Result<Value, Refused> {
    let raw: Option<Value> = std::str::from_utf8(data)
        .ok()
        .and_then(|text| serde_json::from_str(text).ok());
    let Some(entries) = raw.as_ref().and_then(|raw| raw.get("entries")?.as_object()) else {
        return Err(bad_entry(""));
    };
    if entries.len() > ENTRIES {
        return Err(Refused::new("too-large").with("entries", entries.len()));
    }
    if let Some(refusal) = entries.keys().find_map(|path| bad_path(path)) {
        return Err(refusal);
    }
    if !entries.values().all(Value::is_string) {
        return Err(bad_entry(""));
    }
    Ok(raw.unwrap_or_default())
}

fn from_files(files: Vec<(String, Vec<u8>)>) -> Result<Value, Refused> {
    let mut files = files.into_iter();
    let manifest = match files.next() {
        Some((path, data)) if path == MANIFEST => data,
        _ => return Err(bad_entry(MANIFEST)),
    };
    let mut entries = Map::new();
    for (path, data) in files {
        let text = String::from_utf8(data).map_err(|_| bad_entry(&path))?;
        entries.insert(path, Value::String(text));
    }
    let manifest = String::from_utf8(manifest)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok());
    Ok(json!({ "manifest": manifest.unwrap_or(Value::Null), "entries": entries }))
}

/// A backup file's capture, read within limits and told apart by its first byte; not verified.
pub fn read_container(data: &[u8], max_bytes: usize) -> Result<Value, Refused> {
    if data.len() > max_bytes {
        return Err(Refused::new("too-large").with("size", data.len()));
    }
    match data.first() {
        Some(&TEXT_START) => from_text(data),
        Some(&ZIP_START) => from_files(read_zip(data)?),
        _ => Err(Refused::new("unknown-format")),
    }
}

fn is_whole(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Number(number)) if is_whole_text(number))
}

fn is_entry(raw: &Value) -> bool {
    let texts = ["id", "path", "sha256"]
        .iter()
        .all(|name| raw.get(name).is_some_and(Value::is_string));
    raw.is_object() && texts && is_whole(raw.get("version"))
}

fn number(value: Option<&Value>) -> Option<f64> {
    value?.as_number()?.to_string().parse().ok()
}

fn check_format(manifest: &Value) -> Result<(), Refused> {
    let unknown = || Refused::new("unknown-format");
    if manifest.get("format").and_then(Value::as_str) != Some("shelveslabs-backup") {
        return Err(unknown());
    }
    let version = manifest.get("formatVersion");
    match number(version) {
        Some(found) if found > 1.0 => {
            let refused = Refused::new("newer-format");
            return Err(refused.with("version", version.cloned().unwrap_or_default()));
        }
        Some(1.0) => {}
        _ => return Err(unknown()),
    }
    match manifest.get("datasets").and_then(Value::as_array) {
        Some(datasets) if datasets.iter().all(is_entry) => Ok(()),
        _ => Err(bad_entry(MANIFEST)),
    }
}

fn check_origin(manifest: &Value, products: &[&str], scope: Option<&Value>) -> Result<(), Refused> {
    let product = manifest.get("product");
    if !product
        .and_then(Value::as_str)
        .is_some_and(|found| products.contains(&found))
    {
        return Err(Refused::new("wrong-product").with("product", as_text(product)));
    }
    let wrong = |wanted| {
        !manifest
            .get("scope")
            .is_some_and(|found| equal(found, wanted))
    };
    if scope.is_some_and(wrong) {
        return Err(Refused::new("wrong-scope"));
    }
    Ok(())
}

fn check_entry(entry: &Value, text: Option<&Value>) -> Result<(), Error> {
    let path = entry["path"].as_str().unwrap_or_default();
    let text = match text {
        None | Some(Value::Null) => {
            return Err(bad_entry(path).with("reason", "missing").into());
        }
        Some(found) => found.as_str().ok_or(Error::Invalid)?,
    };
    let size = number(entry.get("size"));
    if size != Some(text.len() as f64) || Some(sha256(text).as_str()) != entry["sha256"].as_str() {
        return Err(Refused::new("checksum").with("path", path).into());
    }
    Ok(())
}

fn check_entries(capture: &Value) -> Result<(), Error> {
    let datasets = capture["manifest"]["datasets"]
        .as_array()
        .ok_or(Error::Invalid)?;
    let entries = field(capture, "entries")?
        .as_object()
        .ok_or(Error::Invalid)?;
    let listed: Vec<&str> = datasets
        .iter()
        .filter_map(|entry| entry["path"].as_str())
        .collect();
    if let Some(unlisted) = entries.keys().find(|path| !listed.contains(&path.as_str())) {
        return Err(bad_entry(unlisted).with("reason", "unlisted").into());
    }
    for entry in datasets {
        check_entry(
            entry,
            entry["path"].as_str().and_then(|path| entries.get(path)),
        )?;
    }
    Ok(())
}

/// Checks a capture's manifest, origin and every entry.
pub fn verify(capture: &Value, products: &[&str], scope: Option<&Value>) -> Result<(), Error> {
    let manifest = field(capture, "manifest")?;
    check_format(manifest)?;
    check_origin(manifest, products, scope)?;
    check_entries(capture)
}

/// A backup file read within limits and verified: its manifest, origin and every checksum.
pub fn read_backup(
    data: &[u8],
    products: &[&str],
    scope: Option<&Value>,
    max_bytes: usize,
) -> Result<Value, Error> {
    let capture = read_container(data, max_bytes)?;
    verify(&capture, products, scope)?;
    Ok(capture)
}

/// A digest of what a capture holds, the same for two captures of the same data.
pub fn content_digest(capture: &Value) -> Result<String, Error> {
    let datasets = capture["manifest"]["datasets"]
        .as_array()
        .ok_or(Error::Invalid)?;
    let lines: Vec<String> = datasets
        .iter()
        .map(|entry| {
            format!(
                "{}:{}",
                as_text(entry.get("id")),
                as_text(entry.get("sha256"))
            )
        })
        .collect();
    Ok(sha256(&lines.join("\n")))
}

/// Writes a capture as a backup file at a name nothing holds yet, and answers its size once the
/// file reads back and verifies; one that does not is not left there.
pub fn export_backup(path: &Path, capture: &Value, container: Container) -> Result<u64, Error> {
    let data = write_backup(capture, container)?;
    let product = capture["manifest"].get("product").ok_or(Error::Invalid)?;
    write_new(path, &data)?;
    let products: Vec<&str> = product.as_str().into_iter().collect();
    let read = read_limited(path, FILE).and_then(|data| read_backup(&data, &products, None, FILE));
    if let Err(error) = read {
        if error.is_refused() || error.is_io() {
            let _ = fs::remove_file(path);
        }
        return Err(error);
    }
    Ok(fs::metadata(path)?.len())
}

/// A backup file read within limits and verified, as the capture an import takes. The file is a
/// regular one, opened without following a link; `max_bytes` only lowers the package's limit.
pub fn read_backup_file(
    path: &Path,
    products: &[&str],
    scope: Option<&Value>,
    max_bytes: Option<usize>,
) -> Result<Value, Error> {
    let limit = max_bytes
        .filter(|limit| *limit > 0)
        .map_or(FILE, |limit| limit.min(FILE));
    read_backup(&read_limited(path, limit)?, products, scope, limit)
}
