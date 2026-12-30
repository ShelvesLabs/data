//! Recovery at start: set aside what does not read, then offer the newest snapshot that does.
//! Nothing is applied: the consumer restores the offer if it wants.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::Error;
use crate::datasets::{Dataset, dataset_of, decode, keys_of};
use crate::journal::Change;
use crate::session::Session;
use crate::text::canonical;
use crate::values::{distinct, field, greater, is_named, kept};

const QUARANTINE: &str = "_quarantine:";
/// How many copies of one dataset's values stay set aside.
const KEPT_COPIES: usize = 3;
/// How long a copy set aside stays, in milliseconds.
const KEPT_FOR: i128 = 7 * 24 * 60 * 60 * 1000;

struct Scan {
    bad: Vec<(String, Value)>,
    written: BTreeMap<String, Vec<Value>>,
}

fn scan_key(
    session: &Session<'_>,
    dataset: &Dataset,
    key: &str,
    scan: &mut Scan,
) -> Result<(), Error> {
    let raw = session.read(key)?;
    let written = match raw.as_ref().map(|raw| decode(dataset, raw)) {
        Some(Ok(document)) => Some(document.updated_at),
        Some(Err(Error::Refused(_))) | None => None,
        Some(Err(error)) => return Err(error),
    };
    match written {
        Some(at) => scan.written.entry(dataset.id.clone()).or_default().push(at),
        None => scan.bad.push((key.to_string(), raw.unwrap_or(Value::Null))),
    }
    Ok(())
}

fn scanned(session: &Session<'_>, datasets: &[&Dataset], keys: &[String]) -> Result<Scan, Error> {
    let mut scan = Scan {
        bad: Vec::new(),
        written: BTreeMap::new(),
    };
    for dataset in datasets {
        for key in keys_of(keys, dataset, None)? {
            scan_key(session, dataset, &key, &mut scan)?;
        }
    }
    Ok(scan)
}

/// A value set aside: its key, when, and the key it was copied from.
struct Copy {
    key: String,
    at: i128,
    of: String,
    value: Option<Value>,
}

fn newest_first(copies: &mut [Copy]) {
    copies.sort_by_key(|copy| std::cmp::Reverse(copy.at));
}

fn copies(keys: &[String]) -> Vec<Copy> {
    let mut copies: Vec<Copy> = keys
        .iter()
        .filter_map(|key| {
            let rest = key.strip_prefix(QUARANTINE)?;
            let (at, of) = rest.split_once(':').unwrap_or((rest, ""));
            let digits = !at.is_empty() && at.bytes().all(|byte| byte.is_ascii_digit());
            let at = if digits {
                at.parse().unwrap_or(i128::MAX)
            } else {
                0
            };
            Some(Copy {
                key: key.clone(),
                at,
                of: of.to_string(),
                value: None,
            })
        })
        .collect();
    newest_first(&mut copies);
    copies
}

fn is_fresh(session: &Session<'_>, copies: &[Copy], key: &str, raw: &Value) -> Result<bool, Error> {
    let Some(newest) = copies.iter().find(|copy| copy.of == key) else {
        return Ok(true);
    };
    match session.read(&newest.key)? {
        Some(value) => Ok(canonical(&value)? != canonical(raw)?),
        None => Ok(true),
    }
}

// Per dataset, the newest copies inside the window stay; the rest go.
fn pruned(copies: &[Copy], now: i128) -> Vec<String> {
    let mut seen: BTreeMap<&str, usize> = BTreeMap::new();
    let mut gone = Vec::new();
    for copy in copies {
        let count = seen.entry(dataset_of(&copy.of)).or_default();
        *count += 1;
        if *count > KEPT_COPIES || now - copy.at > KEPT_FOR {
            gone.push(copy.key.clone());
        }
    }
    gone
}

fn quarantine(session: &Session<'_>, scan: &Scan, keys: &[String]) -> Result<usize, Error> {
    let now = i128::from(session.now);
    let before = copies(keys);
    let mut added = Vec::new();
    for (key, raw) in &scan.bad {
        if is_fresh(session, &before, key, raw)? {
            let at = format!("{QUARANTINE}{now}:{key}");
            added.push(Copy {
                key: at,
                at: now,
                of: key.clone(),
                value: Some(raw.clone()),
            });
        }
    }
    let mut changes: Vec<Change> = added
        .iter()
        .map(|copy| Change::write(&copy.key, copy.value.clone().unwrap_or(Value::Null)))
        .collect();
    let count = added.len();
    let mut every: Vec<Copy> = added.into_iter().chain(before).collect();
    newest_first(&mut every);
    changes.extend(pruned(&every, now).into_iter().map(Change::remove));
    session.commit(&changes)?;
    Ok(count)
}

fn newest_whole(session: &Session<'_>) -> Result<Option<(Value, Vec<String>)>, Error> {
    let snapshots = session.snapshots();
    let index = match snapshots.index() {
        Err(Error::Refused(_)) => return Ok(None),
        other => other?,
    };
    for info in index {
        let captured = match snapshots.read(info["id"].as_str().unwrap_or_default()) {
            Err(Error::Refused(_)) => continue,
            other => other?,
        };
        let entries = field(field(&captured, "manifest")?, "datasets")?;
        let ids = entries.as_array().into_iter().flatten();
        let ids = ids
            .filter_map(|entry| entry["id"].as_str().map(String::from))
            .collect();
        return Ok(Some((info, ids)));
    }
    Ok(None)
}

fn offer(
    found: Option<(Value, Vec<String>)>,
    unreadable: &[String],
    scan: &Scan,
) -> Result<Option<Value>, Error> {
    let Some((info, ids)) = found else {
        return Ok(None);
    };
    let datasets: Vec<&String> = unreadable
        .iter()
        .filter(|name| ids.contains(name))
        .collect();
    if datasets.is_empty() {
        return Ok(None);
    }
    let mut changed = 0;
    for at in datasets
        .iter()
        .filter_map(|name| scan.written.get(*name))
        .flatten()
    {
        changed += usize::from(greater(at, field(&info, "createdAt")?)?);
    }
    Ok(Some(
        json!({ "snapshot": info, "datasets": datasets, "changedSince": changed }),
    ))
}

/// Checks the datasets (every registered one when `only` is left out), quarantines what does
/// not read and finds a way back.
pub(crate) fn recover_at_start(
    session: &Session<'_>,
    only: Option<&Value>,
) -> Result<Value, Error> {
    let keys = session.records.sorted_keys()?;
    let datasets = kept(session.datasets.iter().copied(), |dataset| {
        is_named(only, &dataset.id)
    })?;
    let scan = scanned(session, &datasets, &keys)?;
    let names = scan.bad.iter().map(|(key, _)| Value::from(dataset_of(key)));
    let unreadable: Vec<String> = distinct(names)
        .iter()
        .filter_map(Value::as_str)
        .map(String::from)
        .collect();
    let quarantined = quarantine(session, &scan, &keys)?;
    let offer = if unreadable.is_empty() {
        None
    } else {
        offer(newest_whole(session)?, &unreadable, &scan)?
    };
    let offered = offer
        .as_ref()
        .map_or(&Value::Null, |offer| &offer["datasets"]);
    let offered = offered.as_array().cloned().unwrap_or_default();
    let degraded: Vec<&String> = unreadable
        .iter()
        .filter(|name| !offered.iter().any(|one| one == name.as_str()))
        .collect();
    let mut report =
        json!({ "unreadable": unreadable, "quarantined": quarantined, "degraded": degraded });
    if let Some(offer) = offer {
        report["offer"] = offer;
    }
    Ok(report)
}
