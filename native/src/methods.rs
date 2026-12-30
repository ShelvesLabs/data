//! The `data_*` methods a consumer's backend exposes to its renderer. Each takes named arguments
//! and answers `{ok: true, ...}` or `{ok: false, code, params}`; none fails otherwise.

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
use crate::startup::recover_at_start;
use crate::transfer::{import_capture, preview_capture, reset_data, restore_snapshot};
use crate::values::{as_text, equal, is_int, is_truthy, items_or_none, to_int};
use crate::{Error, Refused};

/// The protocol the methods answer in; the renderer refuses a backend on another one.
pub const PROTOCOL: u32 = 1;

type Args = Map<String, Value>;
type Method = fn(&DataMethods, &Args) -> Result<Value, Error>;

/// The methods over the folders the consumer's host gives at start; nothing is written outside
/// them. A method's `folder` is one of them or a folder inside one.
pub struct DataMethods {
    roots: Vec<PathBuf>,
    datasets: IndexMap<String, Dataset>,
    random: Box<dyn Fn(usize) -> Vec<u8> + Send + Sync>,
}

/// A path with every link resolved, for parts that do not exist yet too.
fn real_path(path: &Path) -> io::Result<PathBuf> {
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

fn arg<'a>(args: &'a Args, name: &str) -> Option<&'a Value> {
    args.get(name).filter(|value| !value.is_null())
}

fn answer(more: Value) -> Value {
    let mut answer = Map::new();
    answer.insert("ok".into(), Value::Bool(true));
    if let Value::Object(more) = more {
        answer.extend(more);
    }
    Value::Object(answer)
}

fn key_arg(args: &Args) -> Result<&str, Refused> {
    let key = args.get("key");
    key.and_then(Value::as_str)
        .ok_or_else(|| Refused::new("invalid-key").with("key", as_text(key)))
}

fn options(args: &Args, name: &str) -> Result<Value, Error> {
    match arg(args, name) {
        Some(value) if is_truthy(Some(value)) => match value {
            Value::Object(_) => Ok(value.clone()),
            _ => Err(Error::Invalid),
        },
        _ => Ok(json!({})),
    }
}

fn account_of(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => "unassigned".to_string(),
        other => as_text(other),
    }
}

fn now_of(args: &Args) -> Result<i64, Error> {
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

fn float_of(value: Option<&Value>, otherwise: f64) -> Result<f64, Error> {
    match value {
        None => Ok(otherwise),
        Some(Value::Bool(flag)) => Ok(f64::from(u8::from(*flag))),
        Some(value) => value.as_f64().ok_or(Error::Invalid),
    }
}

fn backup_limit(value: Option<&Value>) -> Option<usize> {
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
    /// `datasets` are the consumer's datasets with the same rules its renderer declares; the
    /// operations over a whole folder use them.
    pub fn new(
        folders: impl IntoIterator<Item = impl AsRef<Path>>,
        datasets: Vec<Dataset>,
    ) -> Self {
        let roots = folders.into_iter().map(|folder| real_path(folder.as_ref()));
        Self {
            roots: roots.filter_map(Result::ok).collect(),
            datasets: datasets
                .into_iter()
                .map(|dataset| (dataset.id.clone(), dataset))
                .collect(),
            random: Box::new(random_bytes),
        }
    }

    /// The bytes of new snapshot ids, for a source other than the system's.
    #[must_use]
    pub fn with_random(
        mut self,
        random: impl Fn(usize) -> Vec<u8> + Send + Sync + 'static,
    ) -> Self {
        self.random = Box::new(random);
        self
    }

    /// The answer of a method to its named arguments, or `None` for a method there is not.
    pub fn call(&self, method: &str, args: &Value) -> Option<Value> {
        let (_, answer_to) = METHODS.iter().find(|(name, _)| *name == method)?;
        let empty = Map::new();
        let args = args.as_object().unwrap_or(&empty);
        Some(answer_to(self, args).map_or_else(|error| error.answer(), answer))
    }

    fn records(&self, folder: Option<&Value>) -> Result<Records, Error> {
        let given = folder
            .and_then(Value::as_str)
            .filter(|folder| !folder.is_empty());
        let path = given
            .map(|folder| real_path(Path::new(folder)))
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

    /// The folder's records, with a commit left behind settled first.
    fn settled(&self, folder: Option<&Value>) -> Result<Box<dyn Store>, Error> {
        let records = self.records(folder)?;
        if records.has(JOURNAL)? {
            return Ok(settle(records)?.0);
        }
        Ok(Box::new(records))
    }

    fn file(&self, args: &Args) -> Result<PathBuf, Error> {
        let name = args.get("name");
        let Some(name) = name
            .and_then(Value::as_str)
            .filter(|name| is_backup_name(name))
        else {
            return Err(Refused::new("bad-path").with("path", as_text(name)).into());
        };
        Ok(self.records(args.get("folder"))?.folder().join(name))
    }

    fn dataset(&self, name: Option<&Value>) -> Result<&Dataset, Error> {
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

    fn declared(&self, entry: &Value) -> Result<&Dataset, Error> {
        let (name, version) = match entry {
            Value::Object(entry) => (entry.get("id"), entry.get("version")),
            other => (Some(other), None),
        };
        let found = name
            .and_then(Value::as_str)
            .and_then(|name| self.datasets.get(name));
        let matches = |dataset: &&Dataset| {
            version.is_some_and(|version| equal(version, &json!(dataset.version)))
        };
        found.filter(matches).ok_or_else(|| {
            let refused = Refused::new("unknown-dataset").with("dataset", as_text(name));
            match version.filter(|version| !version.is_null()) {
                Some(version) => refused.with("version", version.clone()).into(),
                None => refused.into(),
            }
        })
    }

    fn session(&self, args: &Args) -> Result<Session<'_>, Error> {
        let records = self.settled(args.get("folder"))?;
        let datasets = items_or_none(args.get("datasets"))?
            .iter()
            .map(|entry| self.declared(entry))
            .collect::<Result<Vec<_>, Error>>()?;
        let product = args
            .get("product")
            .map_or_else(String::new, |product| as_text(Some(product)));
        let watermark = arg(args, "watermark").filter(|mark| is_truthy(Some(mark)));
        Ok(Session {
            records,
            datasets,
            product,
            active: account_of(args.get("active")),
            now: now_of(args)?,
            watermark: watermark.map_or(Ok(0), |mark| to_int(Some(mark)))?,
            random: &*self.random,
            minimum_gap: float_of(
                args.get("minimumGap").filter(|gap| is_truthy(Some(gap))),
                0.0,
            )?,
            warn_at: float_of(arg(args, "warnAt"), f64::INFINITY)?,
        })
    }
}

fn protocol(_: &DataMethods, _: &Args) -> Result<Value, Error> {
    Ok(json!({ "protocol": PROTOCOL, "version": env!("CARGO_PKG_VERSION") }))
}

fn open(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let records = methods.records(args.get("folder"))?;
    records.clear_temporary();
    Ok(json!({ "outcome": settle(records)?.1.as_str() }))
}

fn read(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let store = as_settled(methods.records(args.get("folder"))?)?;
    match store.read(key_arg(args)?)? {
        Some(value) => Ok(json!({ "value": value })),
        None => Ok(json!({})),
    }
}

fn write(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let store = methods.settled(args.get("folder"))?;
    store.write(key_arg(args)?, args.get("value").unwrap_or(&Value::Null))?;
    Ok(json!({}))
}

fn remove(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    methods
        .settled(args.get("folder"))?
        .remove(key_arg(args)?, true)?;
    Ok(json!({}))
}

fn list(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let keys = as_settled(methods.records(args.get("folder"))?)?.sorted_keys()?;
    Ok(json!({ "keys": keys }))
}

fn measure(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let sizes = as_settled(methods.records(args.get("folder"))?)?.sizes()?;
    let sizes: Map<String, Value> = sizes
        .into_iter()
        .map(|(key, size)| (key, size.into()))
        .collect();
    Ok(json!({ "sizes": sizes }))
}

fn commit_changes(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let store = methods.settled(args.get("folder"))?;
    let changes = items_or_none(args.get("changes"))?
        .iter()
        .map(Change::parse)
        .collect::<Result<Vec<_>, Refused>>()?;
    commit(store.as_ref(), &changes)?;
    Ok(json!({}))
}

/// Writes a capture as a backup file through a synced temporary file and a rename, and answers
/// only after the file reads back and verifies. A name that already exists is refused.
fn export(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let path = methods.file(args)?;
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

/// A backup file read within limits and verified, as the capture an import takes.
fn backup_read(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let path = methods.file(args)?;
    let products = items_or_none(args.get("products"))?;
    let products: Vec<&str> = products.iter().filter_map(Value::as_str).collect();
    let limit = backup_limit(args.get("maxBytes")).filter(|limit| *limit > 0);
    let captured = read_backup_file(&path, &products, arg(args, "scope"), limit)?;
    Ok(json!({ "capture": captured }))
}

fn capture_folder(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    Ok(json!({ "capture": capture(&session, &options(args, "options")?)? }))
}

fn snapshot(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    let partial = json!({ "all": true, "partial": is_truthy(args.get("partial")) });
    let kind = as_text(args.get("kind"));
    let counts = args.get("counts").cloned();
    let taken = session
        .snapshots()
        .take(&kind, counts, || capture(&session, &partial))?;
    Ok(json!({ "snapshot": taken }))
}

fn snapshot_list(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    Ok(json!({ "snapshots": methods.session(args)?.snapshots().index()? }))
}

fn snapshot_remove(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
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

fn snapshot_read(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    Ok(json!({ "capture": session.snapshots().read(&as_text(args.get("id")))? }))
}

fn import_plan(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    let capture = args.get("capture").unwrap_or(&Value::Null);
    Ok(json!({ "preview": preview_capture(&session, capture, &options(args, "options")?)? }))
}

fn import(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    let capture = args.get("capture").unwrap_or(&Value::Null);
    Ok(json!({ "report": import_capture(&session, capture, &options(args, "options")?)? }))
}

fn restore(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    let id = args.get("id").unwrap_or(&Value::Null);
    Ok(json!({ "report": restore_snapshot(&session, id, &options(args, "options")?)? }))
}

fn reset(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    Ok(json!({ "removed": reset_data(&session, &options(args, "options")?)? }))
}

fn recover(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let session = methods.session(args)?;
    Ok(json!({ "report": recover_at_start(&session, arg(args, "only"))? }))
}

fn history_write(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.dataset(arg(args, "dataset"))?;
    let session = methods.session(args)?;
    let parts = items_or_none(args.get("parts"))?;
    history::write_parts(&session, dataset, &account_of(args.get("account")), parts)?;
    Ok(json!({}))
}

fn history_query(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.dataset(arg(args, "dataset"))?;
    let session = methods.session(args)?;
    let results = history::query_range(&session, dataset, &options(args, "query")?)?;
    Ok(json!({ "results": results }))
}

fn history_consolidate(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.dataset(arg(args, "dataset"))?;
    let session = methods.session(args)?;
    let month = as_text(args.get("month"));
    let changed = history::consolidate(&session, dataset, &month, arg(args, "account"))?;
    Ok(json!({ "changed": changed }))
}

fn history_retain(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.dataset(arg(args, "dataset"))?;
    let session = methods.session(args)?;
    let kept = (to_int(arg(args, "daily"))?, to_int(arg(args, "monthly"))?);
    let month = as_text(args.get("month"));
    let changed = history::retain(&session, dataset, kept, &month, arg(args, "account"))?;
    Ok(json!({ "changed": changed }))
}

fn history_remove(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.dataset(arg(args, "dataset"))?;
    let session = methods.session(args)?;
    let at = match args.get("at") {
        Some(at @ (Value::Number(_) | Value::Bool(_))) => at.clone(),
        _ => json!(session.now),
    };
    let changed = history::remove_history(
        &session,
        dataset,
        arg(args, "range"),
        &at,
        arg(args, "account"),
    )?;
    Ok(json!({ "changed": changed }))
}

fn history_merge(methods: &DataMethods, args: &Args) -> Result<Value, Error> {
    let dataset = methods.dataset(arg(args, "dataset"))?;
    let session = methods.session(args)?;
    let segments = items_or_none(args.get("segments"))?;
    history::merge_history(&session, dataset, &segments, is_truthy(args.get("revive")))?;
    Ok(json!({}))
}

const METHODS: &[(&str, Method)] = &[
    ("data_protocol", protocol),
    ("data_open", open),
    ("data_read", read),
    ("data_write", write),
    ("data_remove", remove),
    ("data_list", list),
    ("data_measure", measure),
    ("data_commit", commit_changes),
    ("data_export", export),
    ("data_backup_read", backup_read),
    ("data_capture", capture_folder),
    ("data_snapshot", snapshot),
    ("data_snapshots", snapshot_list),
    ("data_snapshot_remove", snapshot_remove),
    ("data_snapshot_read", snapshot_read),
    ("data_import_plan", import_plan),
    ("data_import", import),
    ("data_restore", restore),
    ("data_reset", reset),
    ("data_recover", recover),
    ("data_history_write", history_write),
    ("data_history_query", history_query),
    ("data_history_consolidate", history_consolidate),
    ("data_history_retain", history_retain),
    ("data_history_remove", history_remove),
    ("data_history_merge", history_merge),
];
