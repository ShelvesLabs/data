use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::capture::capture;
use crate::datasets::Dataset;
use crate::envelope::{Container, export_backup, read_backup_file};
use crate::files::{Records, Store};
use crate::history;
use crate::journal::{Change, JOURNAL, as_settled, commit, settle};
use crate::session::Session;
use crate::snapshots::random_bytes;
use crate::startup::recover_data;
use crate::transfer::{import_capture, preview_capture, reset_data, restore_snapshot};
use crate::values::{as_text, is_equal, is_int, is_truthy, list_items_or_empty, to_int};
use crate::{Error, Refused};

pub const PROTOCOL: u32 = 1;

type Args = Map<String, Value>;
type Method = fn(&DataMethods, &Args) -> Result<Value, Error>;

/// The `data_*` methods; nothing is written outside the folders given.
pub struct DataMethods {
    roots: Vec<PathBuf>,
    datasets: IndexMap<String, Dataset>,
    random: Box<dyn Fn(usize) -> Vec<u8> + Send + Sync>,
}

// `canonicalize` fails on parts that do not exist yet.
fn resolve_path(path: &Path) -> io::Result<PathBuf> {
    let mut out = if path.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir()?
    };
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => drop(out.pop()),
            Component::Normal(name) => {
                out.push(name);
                if out
                    .symlink_metadata()
                    .is_ok_and(|found| found.file_type().is_symlink())
                {
                    out = fs::canonicalize(&out).unwrap_or(out);
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}

fn find_arg<'a>(args: &'a Args, name: &str) -> Option<&'a Value> {
    args.get(name).filter(|value| !value.is_null())
}

fn build_answer(more: Value) -> Value {
    let mut answer = Map::new();
    answer.insert("ok".into(), Value::Bool(true));
    if let Value::Object(more) = more {
        answer.extend(more);
    }
    Value::Object(answer)
}

fn read_key(args: &Args) -> Result<&str, Refused> {
    let key = args.get("key");
    key.and_then(Value::as_str)
        .ok_or_else(|| Refused::new("invalid-key").with("key", as_text(key)))
}

fn read_options(args: &Args, name: &str) -> Result<Value, Error> {
    match find_arg(args, name) {
        Some(value) if is_truthy(Some(value)) => match value {
            Value::Object(_) => Ok(value.clone()),
            _ => Err(Error::Invalid),
        },
        _ => Ok(json!({})),
    }
}

fn read_account(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "unassigned".to_string(),
        other => as_text(other),
    }
}

fn read_now(args: &Args) -> Result<i64, Error> {
    match args.get("now") {
        Some(now @ (Value::Number(_) | Value::Bool(_))) => to_int(Some(now)),
        _ => {
            let since = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            i64::try_from(since.as_millis()).map_err(|_| Error::Invalid)
        }
    }
}

fn read_float(value: Option<&Value>, otherwise: f64) -> Result<f64, Error> {
    match value {
        None => Ok(otherwise),
        Some(Value::Bool(flag)) => Ok(f64::from(u8::from(*flag))),
        Some(value) => value.as_f64().ok_or(Error::Invalid),
    }
}

fn read_byte_limit(value: Option<&Value>) -> Option<usize> {
    match value {
        Some(Value::Bool(true)) => Some(1),
        Some(value) if is_int(Some(value)) => {
            value.as_u64().and_then(|limit| usize::try_from(limit).ok())
        }
        _ => None,
    }
}

fn is_backup_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".slvault") else {
        return false;
    };
    let allowed = |byte: u8| byte.is_ascii_alphanumeric() || b"._ -".contains(&byte);
    (1..=120).contains(&stem.len()) && stem.bytes().all(allowed) && !name.starts_with('.')
}

impl DataMethods {
    pub fn new(
        folders: impl IntoIterator<Item = impl AsRef<Path>>,
        datasets: Vec<Dataset>,
    ) -> Self {
        let roots = folders
            .into_iter()
            .map(|folder| resolve_path(folder.as_ref()));
        Self {
            roots: roots.filter_map(Result::ok).collect(),
            datasets: datasets
                .into_iter()
                .map(|dataset| (dataset.id.clone(), dataset))
                .collect(),
            random: Box::new(random_bytes),
        }
    }

    #[must_use]
    pub fn with_random(
        mut self,
        random: impl Fn(usize) -> Vec<u8> + Send + Sync + 'static,
    ) -> Self {
        self.random = Box::new(random);
        self
    }

    /// `None` for a method there is not.
    pub fn call(&self, method: &str, args: &Value) -> Option<Value> {
        let (_, answer_to) = METHODS.iter().find(|(name, _)| *name == method)?;
        let empty = Map::new();
        let args = args.as_object().unwrap_or(&empty);
        Some(answer_to(self, args).map_or_else(|error| error.answer(), build_answer))
    }

    fn open_records(&self, folder: Option<&Value>) -> Result<Records, Error> {
        let given = folder
            .and_then(Value::as_str)
            .filter(|folder| !folder.is_empty());
        let path = given
            .map(|folder| resolve_path(Path::new(folder)))
            .transpose()?;
        let inside = |path: &PathBuf| self.roots.iter().any(|root| path.starts_with(root));
        let Some(path) = path.filter(inside) else {
            return Err(Refused::new("no-access")
                .with("folder", as_text(folder))
                .into());
        };
        fs::create_dir_all(&path)?;
        Ok(Records::new(path))
    }

    fn recover_records(&self, folder: Option<&Value>) -> Result<Box<dyn Store>, Error> {
        let records = self.open_records(folder)?;
        if records.has(JOURNAL)? {
            return Ok(settle(records)?.0);
        }
        Ok(Box::new(records))
    }

    fn backup_path(&self, args: &Args) -> Result<PathBuf, Error> {
        let name = args.get("name");
        let Some(name) = name
            .and_then(Value::as_str)
            .filter(|name| is_backup_name(name))
        else {
            return Err(Refused::new("bad-path").with("path", as_text(name)).into());
        };
        Ok(self.open_records(args.get("folder"))?.folder().join(name))
    }

    fn find_dataset(&self, name: Option<&Value>) -> Result<&Dataset, Error> {
        if name.is_some_and(|name| name.is_array() || name.is_object()) {
            return Err(Error::Invalid);
        }
        let found = name
            .and_then(Value::as_str)
            .and_then(|name| self.datasets.get(name));
        found.ok_or_else(|| {
            Refused::new("unknown-dataset")
                .with("dataset", as_text(name))
                .into()
        })
    }

    fn find_declared(&self, entry: &Value) -> Result<&Dataset, Error> {
        let (name, version) = match entry {
            Value::Object(entry) => (entry.get("id"), entry.get("version")),
            other => (Some(other), None),
        };
        let found = name
            .and_then(Value::as_str)
            .and_then(|name| self.datasets.get(name));
        let matches = |dataset: &&Dataset| {
            version.is_some_and(|version| is_equal(version, &json!(dataset.version)))
        };
        found.filter(matches).ok_or_else(|| {
            let refused = Refused::new("unknown-dataset").with("dataset", as_text(name));
            match version.filter(|version| !version.is_null()) {
                Some(version) => refused.with("version", version.clone()).into(),
                None => refused.into(),
            }
        })
    }

    fn open_session(&self, args: &Args) -> Result<Session<'_>, Error> {
        let records = self.recover_records(args.get("folder"))?;
        let datasets = list_items_or_empty(args.get("datasets"))?
            .iter()
            .map(|entry| self.find_declared(entry))
            .collect::<Result<Vec<_>, Error>>()?;
        let product = args
            .get("product")
            .map_or_else(String::new, |product| as_text(Some(product)));
        let watermark = find_arg(args, "watermark").filter(|mark| is_truthy(Some(mark)));
        Ok(Session {
            records,
            datasets,
            product,
            active: read_account(args.get("active")),
            now: read_now(args)?,
            watermark: watermark.map_or(Ok(0), |mark| to_int(Some(mark)))?,
            random: &*self.random,
            minimum_gap: read_float(
                args.get("minimumGap").filter(|gap| is_truthy(Some(gap))),
                0.0,
            )?,
            warn_at: read_float(find_arg(args, "warnAt"), f64::INFINITY)?,
        })
    }
}

fn describe_protocol(_: &DataMethods, _: &Args) -> Result<Value, Error> {
    Ok(json!({ "protocol": PROTOCOL, "version": env!("CARGO_PKG_VERSION") }))
}

fn open(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let records = methods.open_records(args.get("folder"))?;
    records.clear_temporary();
    Ok(json!({ "outcome": settle(records)?.1.as_str() }))
}

fn read(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let store = as_settled(methods.open_records(args.get("folder"))?)?;
    match store.read(read_key(args)?)? {
        Some(value) => Ok(json!({ "value": value })),
        None => Ok(json!({})),
    }
}

fn write(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let store = methods.recover_records(args.get("folder"))?;
    store.write(read_key(args)?, args.get("value").unwrap_or(&Value::Null))?;
    Ok(json!({}))
}

fn remove(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    methods
        .recover_records(args.get("folder"))?
        .remove(read_key(args)?, true)?;
    Ok(json!({}))
}

fn list(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let keys = as_settled(methods.open_records(args.get("folder"))?)?.sorted_keys()?;
    Ok(json!({ "keys": keys }))
}

fn measure(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let sizes = as_settled(methods.open_records(args.get("folder"))?)?.sizes()?;
    let sizes: Map<String, Value> = sizes
        .into_iter()
        .map(|(key, size)| (key, size.into()))
        .collect();
    Ok(json!({ "sizes": sizes }))
}

fn commit_changes(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let store = methods.recover_records(args.get("folder"))?;
    let changes = list_items_or_empty(args.get("changes"))?
        .iter()
        .map(Change::parse)
        .collect::<Result<Vec<_>, Refused>>()?;
    commit(store.as_ref(), &changes)?;
    Ok(json!({}))
}

fn export_capture(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let path = methods.backup_path(args)?;
    let container = match args.get("container").and_then(Value::as_str) {
        Some("archive") => Some(Container::Archive),
        Some("text") => Some(Container::Text),
        _ => None,
    };
    let capture = args.get("capture").filter(|capture| capture.is_object());
    let (Some(capture), Some(container)) = (capture, container) else {
        return Err(Refused::new("invalid-value")
            .with("reason", "capture")
            .into());
    };
    Ok(json!({ "size": export_backup(&path, capture, container)? }))
}

fn read_backup(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let path = methods.backup_path(args)?;
    let products = list_items_or_empty(args.get("products"))?;
    let products: Vec<&str> = products.iter().filter_map(Value::as_str).collect();
    let limit = read_byte_limit(args.get("maxBytes")).filter(|limit| *limit > 0);
    let captured = read_backup_file(&path, &products, find_arg(args, "scope"), limit)?;
    Ok(json!({ "capture": captured }))
}

fn capture_folder(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    Ok(json!({ "capture": capture(&session, &read_options(args, "options")?)? }))
}

fn take_snapshot(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    let partial = json!({ "all": true, "partial": is_truthy(args.get("partial")) });
    let kind = as_text(args.get("kind"));
    let counts = args.get("counts").cloned();
    let taken = session
        .snapshots()
        .take(&kind, counts, || capture(&session, &partial))?;
    Ok(json!({ "snapshot": taken }))
}

fn list_snapshots(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    Ok(json!({ "snapshots": methods.open_session(args)?.snapshots().index()? }))
}

fn remove_snapshot(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    match args.get("id") {
        Some(Value::String(id)) => session.snapshots().remove(id)?,
        other => {
            return Err(Refused::new("unknown-snapshot")
                .with("id", as_text(other))
                .into());
        }
    }
    Ok(json!({}))
}

fn read_snapshot(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    Ok(json!({ "capture": session.snapshots().read(&as_text(args.get("id")))? }))
}

fn plan_import(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    let capture = args.get("capture").unwrap_or(&Value::Null);
    Ok(json!({ "preview": preview_capture(&session, capture, &read_options(args, "options")?)? }))
}

fn import(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    let capture = args.get("capture").unwrap_or(&Value::Null);
    Ok(json!({ "report": import_capture(&session, capture, &read_options(args, "options")?)? }))
}

fn restore(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    let id = args.get("id").unwrap_or(&Value::Null);
    Ok(json!({ "report": restore_snapshot(&session, id, &read_options(args, "options")?)? }))
}

fn reset(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    Ok(json!({ "removed": reset_data(&session, &read_options(args, "options")?)? }))
}

fn recover(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.open_session(args)?;
    Ok(json!({ "report": recover_data(&session, find_arg(args, "only"))? }))
}

fn write_history(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.find_dataset(find_arg(args, "dataset"))?;
    let session = methods.open_session(args)?;
    let parts = list_items_or_empty(args.get("parts"))?;
    history::write_parts(&session, dataset, &read_account(args.get("account")), parts)?;
    Ok(json!({}))
}

fn query_history(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.find_dataset(find_arg(args, "dataset"))?;
    let session = methods.open_session(args)?;
    let results = history::query_range(&session, dataset, &read_options(args, "query")?)?;
    Ok(json!({ "results": results }))
}

fn consolidate_history(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.find_dataset(find_arg(args, "dataset"))?;
    let session = methods.open_session(args)?;
    let month = as_text(args.get("month"));
    let changed = history::consolidate(&session, dataset, &month, find_arg(args, "account"))?;
    Ok(json!({ "changed": changed }))
}

fn retain_history(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.find_dataset(find_arg(args, "dataset"))?;
    let session = methods.open_session(args)?;
    let kept = (
        to_int(find_arg(args, "daily"))?,
        to_int(find_arg(args, "monthly"))?,
    );
    let month = as_text(args.get("month"));
    let changed = history::retain(&session, dataset, kept, &month, find_arg(args, "account"))?;
    Ok(json!({ "changed": changed }))
}

fn remove_history(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.find_dataset(find_arg(args, "dataset"))?;
    let session = methods.open_session(args)?;
    let at = match args.get("at") {
        Some(at @ (Value::Number(_) | Value::Bool(_))) => at.clone(),
        _ => json!(session.now),
    };
    let changed = history::remove_history(
        &session,
        dataset,
        find_arg(args, "range"),
        &at,
        find_arg(args, "account"),
    )?;
    Ok(json!({ "changed": changed }))
}

fn merge_history(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.find_dataset(find_arg(args, "dataset"))?;
    let session = methods.open_session(args)?;
    let segments = list_items_or_empty(args.get("segments"))?;
    history::merge_history(&session, dataset, &segments, is_truthy(args.get("revive")))?;
    Ok(json!({}))
}

const METHODS: &[(&str, Method)] = &[
    ("data_protocol", describe_protocol),
    ("data_open", open),
    ("data_read", read),
    ("data_write", write),
    ("data_remove", remove),
    ("data_list", list),
    ("data_measure", measure),
    ("data_commit", commit_changes),
    ("data_export", export_capture),
    ("data_backup_read", read_backup),
    ("data_capture", capture_folder),
    ("data_snapshot", take_snapshot),
    ("data_snapshots", list_snapshots),
    ("data_snapshot_remove", remove_snapshot),
    ("data_snapshot_read", read_snapshot),
    ("data_import_plan", plan_import),
    ("data_import", import),
    ("data_restore", restore),
    ("data_reset", reset),
    ("data_recover", recover),
    ("data_history_write", write_history),
    ("data_history_query", query_history),
    ("data_history_consolidate", consolidate_history),
    ("data_history_retain", retain_history),
    ("data_history_remove", remove_history),
    ("data_history_merge", merge_history),
];
