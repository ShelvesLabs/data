use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::capture::capture;
use crate::datasets::{Dataset, Document, build_key, decode, filter_keys, is_record};
use crate::journal::Change;
use crate::session::{Session, verify_changes};
use crate::text::same;
use crate::values::{
    as_text, field, get, increment, is_selected, is_truthy, list_items, pick_larger,
};
use crate::{Error, Refused};

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Add,
    Replace,
    Keep,
    Remove,
    Unreadable,
}

struct Step {
    action: Action,
    conflict: bool,
    change: Option<Change>,
}

impl Step {
    fn bare(action: Action) -> Self {
        Self {
            action,
            conflict: false,
            change: None,
        }
    }
}

// Anything but `merge` replaces; only `replace` also removes what the file does not hold.
struct Mode<'a>(&'a Value);

impl Mode<'_> {
    fn merges(&self) -> bool {
        self.0 == "merge"
    }

    fn removes(&self) -> bool {
        self.0 == "replace"
    }
}

fn read_mode<'a>(options: &'a Value, default: &'a Value) -> Result<Mode<'a>, Error> {
    Ok(Mode(get(options, "mode")?.unwrap_or(default)))
}

fn parse_rows(text: Option<&Value>) -> Option<Vec<Value>> {
    let text = text.and_then(Value::as_str).unwrap_or_default();
    match serde_json::from_str(text).ok()? {
        Value::Array(rows) => Some(rows.into_iter().filter(is_record).collect()),
        _ => None,
    }
}

// An unreadable document counts as absent: the file's value may take its place.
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

fn read_current(session: &Session<'_>, dataset: &Dataset, scope: &Value) -> Result<Current, Error> {
    let keys = filter_keys(&session.records.sorted_keys()?, dataset, Some(scope))?;
    keys.into_iter()
        .map(|key| Ok((key.clone(), readable(session, dataset, &key)?)))
        .collect()
}

fn build_change(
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

fn plan_value(
    session: &Session<'_>,
    dataset: &Dataset,
    mode: &Mode<'_>,
    key: &str,
    current: Option<&Document>,
    incoming: Document,
) -> Result<Step, Error> {
    let rule = if mode.merges() {
        &dataset.merge
    } else {
        &dataset.replace
    };
    let value = rule(current.map(|document| &document.value), &incoming.value)?;
    if !(dataset.validate)(&value)? {
        return Ok(Step::bare(Action::Unreadable));
    }
    let Some(current) = current else {
        let change = build_change(session, dataset, key, value, incoming.revision);
        return Ok(Step {
            action: Action::Add,
            conflict: false,
            change: Some(change),
        });
    };
    let conflict = !same(&current.value, &incoming.value)?;
    if same(&value, &current.value)? {
        return Ok(Step {
            action: Action::Keep,
            conflict,
            change: None,
        });
    }
    let revision = increment(&pick_larger(&current.revision, &incoming.revision)?)?;
    let change = build_change(session, dataset, key, value, revision);
    Ok(Step {
        action: Action::Replace,
        conflict,
        change: Some(change),
    })
}

fn plan_row(
    session: &Session<'_>,
    dataset: &Dataset,
    mode: &Mode<'_>,
    current: &Current,
    row: &Value,
) -> Result<(Option<String>, Step), Error> {
    let read = build_key(dataset, row.get("account"), row.get("id"))
        .map_err(Error::from)
        .and_then(|key| Ok((key, decode(dataset, row)?)));
    let (key, incoming) = match read {
        Err(Error::Refused(_)) => return Ok((None, Step::bare(Action::Unreadable))),
        other => other?,
    };
    let own = current.get(&key).and_then(Option::as_ref);
    let planned = plan_value(session, dataset, mode, &key, own, incoming)?;
    Ok((Some(key), planned))
}

fn plan_dataset(
    session: &Session<'_>,
    dataset: &Dataset,
    rows: &[Value],
    mode: &Mode<'_>,
    scope: &Value,
) -> Result<Vec<Step>, Error> {
    let current = read_current(session, dataset, scope)?;
    let decided = rows
        .iter()
        .map(|row| plan_row(session, dataset, mode, &current, row))
        .collect::<Result<Vec<_>, Error>>()?;
    let carried: Vec<&String> = decided.iter().filter_map(|(key, _)| key.as_ref()).collect();
    let removed: Vec<Step> = current
        .keys()
        .filter(|key| mode.removes() && !carried.contains(key))
        .map(|key| Step {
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
    decided: IndexMap<String, Vec<Step>>,
    unknown: Vec<Value>,
}

fn find_dataset<'a>(session: &Session<'a>, id: &Value) -> Result<Option<&'a Dataset>, Error> {
    if id.is_array() || id.is_object() {
        return Err(Error::Invalid);
    }
    Ok(session
        .datasets
        .iter()
        .find(|dataset| id == dataset.id.as_str())
        .copied())
}

fn list_selected(capture: &Value, options: &Value) -> Result<Vec<Value>, Error> {
    let only = get(options, "datasets")?;
    let entries = list_items(field(field(capture, "manifest")?, "datasets")?)?;
    let mut found = Vec::new();
    for entry in entries {
        let id = field(&entry, "id")?;
        if is_selected(only, id.as_str().unwrap_or_default())? {
            found.push(entry);
        }
    }
    Ok(found)
}

fn plan_transfer(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
    mode: &Mode<'_>,
) -> Result<Plan, Error> {
    let (mut decided, mut unknown) = (IndexMap::new(), Vec::new());
    for entry in list_selected(capture, options)? {
        let Some(dataset) = find_dataset(session, field(&entry, "id")?)? else {
            unknown.push(entry);
            continue;
        };
        let path = field(&entry, "path")?;
        let texts = field(capture, "entries")?
            .as_object()
            .ok_or(Error::Invalid)?;
        let rows = parse_rows(path.as_str().and_then(|path| texts.get(path)))
            .ok_or_else(|| Refused::new("bad-entry").with("path", path.clone()))?;
        let scope = field(field(capture, "manifest")?, "scope")?;
        decided.insert(
            dataset.id.clone(),
            plan_dataset(session, dataset, &rows, mode, scope)?,
        );
    }
    Ok(Plan { decided, unknown })
}

fn count_steps(decided: &[Step], action: Action) -> usize {
    decided
        .iter()
        .filter(|planned| planned.action == action)
        .count()
}

fn count_preview(decided: &[Step]) -> Value {
    json!({
        "adds": count_steps(decided, Action::Add),
        "replaces": count_steps(decided, Action::Replace),
        "keeps": count_steps(decided, Action::Keep),
        "removes": count_steps(decided, Action::Remove),
        "unreadable": count_steps(decided, Action::Unreadable),
        "conflicts": decided.iter().filter(|planned| planned.conflict).count(),
    })
}

fn build_report(plan: &Plan) -> Result<Value, Error> {
    let by = |tally: &dyn Fn(&[Step]) -> usize| -> Map<String, Value> {
        plan.decided
            .iter()
            .map(|(name, own)| (name.clone(), tally(own).into()))
            .collect()
    };
    let mut refused = by(&|own| count_steps(own, Action::Unreadable));
    for entry in &plan.unknown {
        refused.insert(as_text(entry.get("id")), field(entry, "records")?.clone());
    }
    Ok(json!({
        "restored": by(&|own| own.iter().filter(|planned| planned.change.is_some()).count()),
        "skipped": by(&|own| count_steps(own, Action::Keep)),
        "refused": refused,
    }))
}

fn take_safety_snapshot(session: &Session<'_>, kind: &str, options: &Value) -> Result<(), Error> {
    let skip = is_truthy(get(options, "withoutRestorePoint")?);
    let partial = json!({ "all": true, "partial": true });
    session
        .snapshots()
        .safety(kind, skip, || capture(session, &partial))
}

fn apply_capture(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
    mode: &Mode<'_>,
    kind: &str,
) -> Result<Value, Error> {
    let plan = plan_transfer(session, capture, options, mode)?;
    take_safety_snapshot(session, kind, options)?;
    let changes: Vec<Change> = plan
        .decided
        .values()
        .flatten()
        .filter_map(|planned| planned.change.clone())
        .collect();
    session.commit(&changes)?;
    verify_changes(session, &changes)?;
    build_report(&plan)
}

pub(crate) fn preview_capture(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
) -> Result<Value, Error> {
    let default = json!("merge");
    let plan = plan_transfer(session, capture, options, &read_mode(options, &default)?)?;
    let manifest = field(capture, "manifest")?;
    let datasets: Map<String, Value> = plan
        .decided
        .iter()
        .map(|(name, own)| (name.clone(), count_preview(own)))
        .collect();
    let unknown = plan.unknown.iter().map(|entry| field(entry, "id").cloned());
    Ok(json!({
        "createdAt": field(manifest, "createdAt")?,
        "product": field(manifest, "product")?,
        "datasets": datasets,
        "unknown": unknown.collect::<Result<Vec<_>, Error>>()?,
    }))
}

pub(crate) fn import_capture(
    session: &Session<'_>,
    capture: &Value,
    options: &Value,
) -> Result<Value, Error> {
    let default = json!("merge");
    apply_capture(
        session,
        capture,
        options,
        &read_mode(options, &default)?,
        "pre-import",
    )
}

pub(crate) fn restore_snapshot(
    session: &Session<'_>,
    id: &Value,
    options: &Value,
) -> Result<Value, Error> {
    let captured = match session.snapshots().read(&as_text(Some(id))) {
        // The refusal names the id as it was given.
        Err(Error::Refused(refused)) if !id.is_string() => {
            return Err(refused.with("id", id.clone()).into());
        }
        other => other?,
    };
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
    apply_capture(
        session,
        &captured,
        &wanted,
        &read_mode(&wanted, &default)?,
        "pre-restore",
    )
}

pub(crate) fn reset_data(session: &Session<'_>, options: &Value) -> Result<usize, Error> {
    let only = get(options, "datasets")?;
    let keys = session.records.sorted_keys()?;
    let mut removed = Vec::new();
    for dataset in &session.datasets {
        if is_selected(only, &dataset.id)? {
            removed.extend(
                filter_keys(&keys, dataset, None)?
                    .into_iter()
                    .map(Change::remove),
            );
        }
    }
    take_safety_snapshot(session, "pre-reset", options)?;
    session.commit(&removed)?;
    verify_changes(session, &removed)?;
    Ok(removed.len())
}
