//! Import, restore and reset: plan in memory against the current state, take the safety snapshot,
//! then commit every change at once and read it back.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::capture::capture;
use crate::datasets::{Dataset, Document, decode, is_record, key_of, keys_of};
use crate::journal::Change;
use crate::session::{Session, read_back};
use crate::text::same;
use crate::values::{as_text, field, get, is_named, is_truthy, items, larger, plus_one};
use crate::{Error, Refused};

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Add,
    Replace,
    Keep,
    Remove,
    Unreadable,
}

struct Planned {
    action: Action,
    conflict: bool,
    change: Option<Change>,
}

impl Planned {
    fn bare(action: Action) -> Self {
        Self {
            action,
            conflict: false,
            change: None,
        }
    }
}

/// How the file's values meet the stored ones: `merge` joins them, anything else replaces, and
/// `replace` also removes what the file does not hold.
struct Mode<'a>(Option<&'a Value>);

impl Mode<'_> {
    fn merges(&self) -> bool {
        self.0.is_some_and(|mode| mode == "merge")
    }

    fn removes(&self) -> bool {
        self.0.is_some_and(|mode| mode == "replace")
    }
}

fn mode<'a>(options: &'a Value, default: &'a Value) -> Result<Mode<'a>, Error> {
    let map = options.as_object().ok_or(Error::Invalid)?;
    Ok(Mode(Some(map.get("mode").unwrap_or(default))))
}

fn rows(text: Option<&Value>) -> Option<Vec<Value>> {
    let text = text.and_then(Value::as_str).unwrap_or_default();
    match serde_json::from_str(text).ok()? {
        Value::Array(rows) => Some(rows.into_iter().filter(is_record).collect()),
        _ => None,
    }
}

// A current document that does not read counts as absent: the file's value may take its place.
fn readable(
    session: &Session<'_>,
    dataset: &Dataset,
    key: &str,
) -> Result<Option<Document>, Error> {
    let Some(raw) = session.read(key)? else {
        return Ok(None);
    };
    match decode(dataset, &raw) {
        Err(Error::Refused(_)) => Ok(None),
        other => other.map(Some),
    }
}

type Current = IndexMap<String, Option<Document>>;

fn current(session: &Session<'_>, dataset: &Dataset, scope: &Value) -> Result<Current, Error> {
    let keys = keys_of(&session.records.sorted_keys()?, dataset, Some(scope))?;
    keys.into_iter()
        .map(|key| Ok((key.clone(), readable(session, dataset, &key)?)))
        .collect()
}

fn written(
    session: &Session<'_>,
    dataset: &Dataset,
    key: &str,
    value: Value,
    revision: Value,
) -> Change {
    let record = json!({
        "version": dataset.version,
        "revision": revision,
        "updatedAt": session.now,
        "value": value,
    });
    Change::write(key, record)
}

fn decided(
    session: &Session<'_>,
    dataset: &Dataset,
    mode: &Mode<'_>,
    key: &str,
    current: Option<&Document>,
    incoming: Document,
) -> Result<Planned, Error> {
    let rule = if mode.merges() {
        &dataset.merge
    } else {
        &dataset.replace
    };
    let value = rule(current.map(|document| &document.value), &incoming.value)?;
    if !(dataset.validate)(&value)? {
        return Ok(Planned::bare(Action::Unreadable));
    }
    let Some(current) = current else {
        let change = written(session, dataset, key, value, incoming.revision);
        return Ok(Planned {
            action: Action::Add,
            conflict: false,
            change: Some(change),
        });
    };
    let conflict = !same(&current.value, &incoming.value)?;
    if same(&value, &current.value)? {
        return Ok(Planned {
            action: Action::Keep,
            conflict,
            change: None,
        });
    }
    let revision = plus_one(&larger(&current.revision, &incoming.revision)?)?;
    let change = written(session, dataset, key, value, revision);
    Ok(Planned {
        action: Action::Replace,
        conflict,
        change: Some(change),
    })
}

fn incoming_decided(
    session: &Session<'_>,
    dataset: &Dataset,
    mode: &Mode<'_>,
    current: &Current,
    row: &Value,
) -> Result<(Option<String>, Planned), Error> {
    let read = key_of(dataset, row.get("account"), row.get("id"))
        .map_err(Error::from)
        .and_then(|key| Ok((key, decode(dataset, row)?)));
    let (key, incoming) = match read {
        Err(Error::Refused(_)) => return Ok((None, Planned::bare(Action::Unreadable))),
        other => other?,
    };
    let own = current.get(&key).and_then(Option::as_ref);
    let planned = decided(session, dataset, mode, &key, own, incoming)?;
    Ok((Some(key), planned))
}

fn plan_dataset(
    session: &Session<'_>,
    dataset: &Dataset,
    rows: &[Value],
    mode: &Mode<'_>,
    scope: &Value,
) -> Result<Vec<Planned>, Error> {
    let current = current(session, dataset, scope)?;
    let decided = rows
        .iter()
        .map(|row| incoming_decided(session, dataset, mode, &current, row))
        .collect::<Result<Vec<_>, Error>>()?;
    let carried: Vec<&String> = decided.iter().filter_map(|(key, _)| key.as_ref()).collect();
    let removed: Vec<Planned> = current
        .keys()
        .filter(|key| mode.removes() && !carried.contains(key))
        .map(|key| Planned {
            action: Action::Remove,
            conflict: false,
            change: Some(Change::remove(key)),
        })
        .collect();
    Ok(decided
        .into_iter()
        .map(|(_, planned)| planned)
        .chain(removed)
        .collect())
}

struct Plan {
    decided: IndexMap<String, Vec<Planned>>,
    unknown: Vec<Value>,
}

fn known<'a>(session: &Session<'a>, id: &Value) -> Result<Option<&'a Dataset>, Error> {
    if id.is_array() || id.is_object() {
        return Err(Error::Invalid);
    }
    Ok(session
        .datasets
        .iter()
        .find(|dataset| id == dataset.id.as_str())
        .copied())
}

fn wanted(capture: &Value, options: &Value) -> Result<Vec<Value>, Error> {
    let only = get(options, "datasets")?;
    let entries = items(field(field(capture, "manifest")?, "datasets")?)?;
    let mut found = Vec::new();
    for entry in entries {
        let id = field(&entry, "id")?;
        if is_named(only, id.as_str().unwrap_or_default())? {
            found.push(entry);
        }
    }
    Ok(found)
}

fn plan(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
    mode: &Mode<'_>,
) -> Result<Plan, Error> {
    let (mut decided, mut unknown) = (IndexMap::new(), Vec::new());
    for entry in wanted(capture, options)? {
        let Some(dataset) = known(session, field(&entry, "id")?)? else {
            unknown.push(entry);
            continue;
        };
        let path = field(&entry, "path")?;
        let texts = field(capture, "entries")?
            .as_object()
            .ok_or(Error::Invalid)?;
        let rows = rows(path.as_str().and_then(|path| texts.get(path)))
            .ok_or_else(|| Refused::new("bad-entry").with("path", path.clone()))?;
        let scope = field(field(capture, "manifest")?, "scope")?;
        decided.insert(
            dataset.id.clone(),
            plan_dataset(session, dataset, &rows, mode, scope)?,
        );
    }
    Ok(Plan { decided, unknown })
}

fn count(decided: &[Planned], action: Action) -> usize {
    decided
        .iter()
        .filter(|planned| planned.action == action)
        .count()
}

fn preview_of(decided: &[Planned]) -> Value {
    json!({
        "adds": count(decided, Action::Add),
        "replaces": count(decided, Action::Replace),
        "keeps": count(decided, Action::Keep),
        "removes": count(decided, Action::Remove),
        "unreadable": count(decided, Action::Unreadable),
        "conflicts": decided.iter().filter(|planned| planned.conflict).count(),
    })
}

fn report_of(plan: &Plan) -> Result<Value, Error> {
    let by = |tally: &dyn Fn(&[Planned]) -> usize| -> Map<String, Value> {
        plan.decided
            .iter()
            .map(|(name, own)| (name.clone(), tally(own).into()))
            .collect()
    };
    let mut refused = by(&|own| count(own, Action::Unreadable));
    for entry in &plan.unknown {
        refused.insert(as_text(entry.get("id")), field(entry, "records")?.clone());
    }
    Ok(json!({
        "restored": by(&|own| own.iter().filter(|planned| planned.change.is_some()).count()),
        "skipped": by(&|own| count(own, Action::Keep)),
        "refused": refused,
    }))
}

fn safety(session: &Session<'_>, kind: &str, options: &Value) -> Result<(), Error> {
    let skip = is_truthy(get(options, "withoutRestorePoint")?);
    let partial = json!({ "all": true, "partial": true });
    session
        .snapshots()
        .safety(kind, skip, || capture(session, &partial))
}

fn bring_in(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
    mode: &Mode<'_>,
    kind: &str,
) -> Result<Value, Error> {
    let plan = plan(session, capture, options, mode)?;
    safety(session, kind, options)?;
    let changes: Vec<Change> = plan
        .decided
        .values()
        .flatten()
        .filter_map(|planned| planned.change.clone())
        .collect();
    session.commit(&changes)?;
    read_back(session, &changes)?;
    report_of(&plan)
}

/// What importing a verified capture would do, with the current state untouched.
pub(crate) fn preview_capture(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
) -> Result<Value, Error> {
    let default = json!("merge");
    let plan = plan(session, capture, options, &mode(options, &default)?)?;
    let manifest = field(capture, "manifest")?;
    let datasets: Map<String, Value> = plan
        .decided
        .iter()
        .map(|(name, own)| (name.clone(), preview_of(own)))
        .collect();
    let unknown = plan.unknown.iter().map(|entry| field(entry, "id").cloned());
    Ok(json!({
        "createdAt": field(manifest, "createdAt")?,
        "product": field(manifest, "product")?,
        "datasets": datasets,
        "unknown": unknown.collect::<Result<Vec<_>, Error>>()?,
    }))
}

/// Imports a verified capture after a `pre-import` safety snapshot, in one commit.
pub(crate) fn import_capture(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
) -> Result<Value, Error> {
    let default = json!("merge");
    bring_in(
        session,
        capture,
        options,
        &mode(options, &default)?,
        "pre-import",
    )
}

fn snapshot_of(session: &Session<'_>, id: &Value) -> Result<Value, Error> {
    let read = session.snapshots().read(&as_text(Some(id)));
    match read {
        // The refusal names the id as it was given.
        Err(Error::Refused(refused)) if !id.is_string() => {
            Err(refused.with("id", id.clone()).into())
        }
        other => other,
    }
}

/// Restores a snapshot after a `pre-restore` safety snapshot; history stays unless named.
pub(crate) fn restore_snapshot(
    session: &Session<'_>,
    id: &Value,
    options: &Value,
) -> Result<Value, Error> {
    let captured = snapshot_of(session, id)?;
    let configuration = session
        .datasets
        .iter()
        .filter(|dataset| dataset.section != "history")
        .map(|dataset| Value::from(dataset.id.as_str()))
        .collect();
    let mut wanted = options.as_object().ok_or(Error::Invalid)?.clone();
    let datasets = wanted
        .get("datasets")
        .cloned()
        .unwrap_or(Value::Array(configuration));
    wanted.insert("datasets".into(), datasets);
    let wanted = Value::Object(wanted);
    let default = json!("replace");
    bring_in(
        session,
        &captured,
        &wanted,
        &mode(&wanted, &default)?,
        "pre-restore",
    )
}

/// Removes every document of the datasets, every account's, after a `pre-reset` safety snapshot.
pub(crate) fn reset_data(session: &Session<'_>, options: &Value) -> Result<usize, Error> {
    let only = get(options, "datasets")?;
    let keys = session.records.sorted_keys()?;
    let mut removed = Vec::new();
    for dataset in &session.datasets {
        if is_named(only, &dataset.id)? {
            removed.extend(
                keys_of(&keys, dataset, None)?
                    .into_iter()
                    .map(Change::remove),
            );
        }
    }
    safety(session, "pre-reset", options)?;
    session.commit(&removed)?;
    read_back(session, &removed)?;
    Ok(removed.len())
}
