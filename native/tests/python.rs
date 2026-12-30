//! The same calls made to the Python package, through the system's python3 or `$DATA_PYTHON`: the
//! same files on disk, and each side reads what the other wrote.

mod common;

use std::cell::Cell;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use common::{Cut, Draws, copy_of, files};
use serde_json::{Value, json};
use shelveslabs_data::{
    Change, Container, DataMethods, Records, Snapshots, Store, canonical, commit, export_backup,
    read_backup_file, recover,
};
use tempfile::TempDir;

const SERVE: &str = r#"
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from shelveslabs_data.answers import Refused
from shelveslabs_data.archive import FILE
from shelveslabs_data.envelope import read_backup
from shelveslabs_data.files import Records, read_limited
from shelveslabs_data.journal import recover
from shelveslabs_data.session import Session
from shelveslabs_data.snapshots import _packed, read_snapshot
from shelveslabs_data.text import canonical
from shelveslabs_data import DataMethods
from tests.catalog import CATALOG, counting_random

METHODS = {}

def method(call):
    root = call["root"]
    if root not in METHODS:
        METHODS[root] = DataMethods([root], CATALOG, counting_random())
    return getattr(METHODS[root], call["method"])(**call["args"])

def answer_to(call):
    if call["op"] == "method":
        return method(call)
    records = Records(Path(call.get("folder", ".")))
    if call["op"] == "write":
        return records.write(call["key"], call["value"])
    if call["op"] == "recover":
        return recover(records)
    if call["op"] == "pack":
        return records.write("_snapshot:" + call["id"], _packed(call["capture"]))
    if call["op"] == "snapshot":
        return canonical(read_snapshot(Session(records, [], "app", "", 0, 0, bytes), call["id"]))
    return canonical(read_backup(read_limited(Path(call["path"]), FILE), ["app"]))

for line in sys.stdin:
    try:
        answer = {"ok": True, "value": answer_to(json.loads(line))}
    except Refused as refused:
        answer = {"ok": False, "code": refused.code}
    print(json.dumps(answer), flush=True)
"#;

struct Python {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

impl Python {
    fn start() -> Self {
        let backend = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../backend");
        let python = std::env::var("DATA_PYTHON").unwrap_or_else(|_| "python3".to_string());
        let mut child = Command::new(python)
            .args(["-I", "-B", "-c", SERVE])
            .arg(backend)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("python3 starts");
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            input,
            output,
        }
    }

    fn call(&mut self, call: Value) -> Value {
        writeln!(self.input, "{call}").unwrap();
        let mut line = String::new();
        self.output.read_line(&mut line).unwrap();
        let answer: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(answer["ok"], true, "{call}: {answer}");
        answer["value"].clone()
    }
}

impl Drop for Python {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

fn folder_of(path: &Path) -> Value {
    Value::from(path.to_str().unwrap())
}

fn in_folder(mut call: Value, folder: &Path) -> Value {
    call["folder"] = folder_of(folder);
    call
}

fn write_call(folder: &Path, key: &str, value: Value) -> Value {
    in_folder(json!({ "op": "write", "key": key, "value": value }), folder)
}

#[test]
fn any_value_is_written_as_the_same_file() {
    let mut python = Python::start();
    let (ours, theirs) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let records = Records::new(ours.path());
    let mut draws = Draws::new(11);
    for at in 0..400 {
        let (key, value) = (format!("k:{at}"), draws.value(0));
        records.write(&key, &value).unwrap();
        python.call(write_call(theirs.path(), &key, value));
    }
    assert_eq!(files(ours.path()), files(theirs.path()));
}

#[test]
fn any_float_is_written_as_python_writes_it() {
    let mut python = Python::start();
    let (ours, theirs) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let records = Records::new(ours.path());
    let mut draws = Draws::new(5);
    let floats: Vec<f64> = (0..2000).map(|_| draws.float()).collect();
    let value = Value::from(floats);
    records.write("floats", &value).unwrap();
    python.call(write_call(theirs.path(), "floats", value));
    assert_eq!(files(ours.path()), files(theirs.path()));
}

fn cut_folder(seed: u64) -> TempDir {
    let mut draws = Draws::new(seed);
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    for key in ["a", "b", "c"] {
        records.write(key, &draws.value(0)).unwrap();
    }
    let changes = ["a", "c", "d", "a"].map(|key| match draws.below(3) {
        0 => Change::remove(key),
        _ => Change::write(key, draws.value(0)),
    });
    let cut = Cut {
        records,
        left: Cell::new((seed % 12) as u32),
    };
    let _ = commit(&cut, &changes);
    copy_of(folder.path())
}

#[test]
fn a_cut_commit_recovers_as_python_recovers_it() {
    let mut python = Python::start();
    for seed in 0..120 {
        let ours = cut_folder(seed);
        let theirs = copy_of(ours.path());
        let outcome = recover(&Records::new(ours.path())).unwrap();
        let answer = python.call(json!({ "op": "recover", "folder": folder_of(theirs.path()) }));
        assert_eq!(answer, outcome.as_str(), "seed {seed}");
        assert_eq!(files(ours.path()), files(theirs.path()), "seed {seed}");
    }
}

fn capture() -> Value {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures/envelope/capture.json");
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

fn snapshots(
    records: &Records,
    random: &dyn Fn(usize) -> Vec<u8>,
    test: impl FnOnce(&Snapshots<'_, Records>),
) {
    test(&Snapshots {
        store: records,
        product: "app",
        now: 1,
        minimum_gap: 0.0,
        warn_at: f64::INFINITY,
        random,
    });
}

#[test]
fn each_side_reads_the_snapshots_the_other_keeps() {
    let mut python = Python::start();
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    let random = |count| vec![0xab; count];
    snapshots(&records, &random, |kept| {
        kept.take("manual", None, || Ok(capture())).unwrap();
    });
    let id = "abababababababab";
    let read =
        python.call(json!({ "op": "snapshot", "folder": folder_of(folder.path()), "id": id }));
    assert_eq!(read, canonical(&capture()).unwrap());
    let pack = json!({ "op": "pack", "id": "p1", "capture": capture() });
    python.call(in_folder(pack, folder.path()));
    snapshots(&records, &random, |kept| {
        assert_eq!(
            canonical(&kept.read("p1").unwrap()).unwrap(),
            canonical(&capture()).unwrap()
        );
    });
}

#[test]
fn python_reads_the_backup_files_written_here() {
    let mut python = Python::start();
    let folder = TempDir::new().unwrap();
    for (container, name) in [
        (Container::Archive, "a.slvault"),
        (Container::Text, "t.slvault"),
    ] {
        let path = folder.path().join(name);
        export_backup(&path, &capture(), container).unwrap();
        let read = python.call(json!({ "op": "backup", "path": folder_of(&path) }));
        assert_eq!(read, canonical(&capture()).unwrap(), "{name}");
        let back = read_backup_file(&path, &["app"], None, None).unwrap();
        assert_eq!(
            canonical(&back).unwrap(),
            canonical(&capture()).unwrap(),
            "{name}"
        );
    }
}

/// A method's name and its arguments.
type Call = (&'static str, Value);

/// What a sequence of method calls keeps between calls: the time, and what later calls build on.
struct Sequence {
    draws: Draws,
    now: i64,
    capture: Option<Value>,
    snapshots: Vec<Value>,
}

impl Sequence {
    fn pick(&mut self, choices: &[Value]) -> Value {
        choices[self.draws.below(choices.len() as u64) as usize].clone()
    }

    fn chance(&mut self, out_of: u64) -> bool {
        self.draws.below(out_of) == 0
    }

    fn day(&mut self) -> String {
        format!(
            "2026-0{}-{:02}",
            1 + self.draws.below(6),
            1 + self.draws.below(28)
        )
    }

    fn period(&mut self, month: &str) -> String {
        match self.draws.below(6) {
            0 => month.to_string(),
            1 => format!("{month}-31"),
            _ => format!("{month}-{:02}", 1 + self.draws.below(28)),
        }
    }

    fn origin(&mut self) -> Value {
        let device = self.pick(&[json!("tablet"), json!("phone")]);
        json!({ "device": device, "epoch": 1 + self.draws.below(2) })
    }

    fn value_of(&mut self, kind: &str) -> Value {
        match kind {
            "set" => json!([self.pick(&[json!("a"), json!("b"), json!("c")])]),
            "count" => json!(self.draws.below(5)),
            _ => json!(self.draws.below(100) as f64 / 4.0),
        }
    }

    fn record(&mut self, month: &str) -> Value {
        let (metric, kinds) = self
            .pick(&[
                json!(["played", ["count", "sum"]]),
                json!(["battery", ["last", "max", "min"]]),
                json!(["titles", ["set"]]),
            ])
            .as_array()
            .map(|pair| (pair[0].clone(), pair[1].as_array().unwrap().clone()))
            .unwrap();
        let kind = self.pick(&kinds);
        let mut record = json!({
            "origin": self.origin(),
            "period": self.period(month),
            "metric": metric,
            "kind": kind,
            "value": self.value_of(kind.as_str().unwrap()),
            "revision": 1,
            "at": self.draws.below(50),
        });
        if self.chance(2) {
            record["entity"] = self.pick(&[json!("g1"), json!("g2")]);
        }
        record
    }

    fn month(&mut self) -> String {
        format!("2026-0{}", 1 + self.draws.below(6))
    }

    fn segment(&mut self, month: &str) -> Value {
        let records: Vec<Value> = (0..self.draws.below(4))
            .map(|_| self.record(month))
            .collect();
        let (from, to) = (
            format!("{month}-01"),
            format!("{month}-{:02}", 2 + self.draws.below(27)),
        );
        let coverage = json!([{ "origin": self.origin(), "range": { "from": from, "to": to } }]);
        json!({ "records": records, "coverage": coverage, "tombstones": [] })
    }

    fn part(&mut self) -> Value {
        let month = self.month();
        let mut part = self.segment(&month);
        part["id"] = json!(month);
        part
    }

    fn document(&mut self) -> (String, Value) {
        let account = self.pick(&[json!("u1"), json!("u2")]);
        let id = self.pick(&[json!("a"), json!("b")]);
        let text = self.draws.text();
        let (key, version, value) = match self.draws.below(5) {
            0 => ("settings".to_string(), 1, json!({ "dark": self.chance(2) })),
            1 => (
                "settings".to_string(),
                2 + self.draws.below(2) as i64,
                json!({ "theme": text }),
            ),
            2 => ("tokens".to_string(), 1, json!({ "text": text })),
            _ => (
                format!(
                    "notes:{}:{}",
                    account.as_str().unwrap(),
                    id.as_str().unwrap()
                ),
                1,
                json!({ "text": text }),
            ),
        };
        let revision = 1 + self.draws.below(3);
        (
            key,
            json!({
                "version": version,
                "revision": revision,
                "updatedAt": self.now - 500,
                "value": value,
            }),
        )
    }

    fn raw_write(&mut self) -> Call {
        let (key, record) = self.document();
        let value = if self.chance(6) {
            json!("broken")
        } else {
            record
        };
        ("data_write", json!({ "key": key, "value": value }))
    }

    fn history_write(&mut self) -> Call {
        let parts: Vec<Value> = (0..1 + self.draws.below(2)).map(|_| self.part()).collect();
        let account = self.pick(&[json!("u1"), json!("u2")]);
        (
            "data_history_write",
            json!({ "dataset": "usage", "account": account, "parts": parts }),
        )
    }

    fn history_query(&mut self) -> Call {
        let (from, to) = (self.day(), self.day());
        let metrics = json!(["played", "battery", "titles"]);
        let query =
            json!({ "account": "u1", "range": { "from": from, "to": to }, "metrics": metrics });
        (
            "data_history_query",
            json!({ "dataset": "usage", "query": query }),
        )
    }

    fn history_fold(&mut self) -> Call {
        let month = self.month();
        if self.chance(2) {
            return (
                "data_history_consolidate",
                json!({ "dataset": "usage", "month": month }),
            );
        }
        let (daily, monthly) = (self.draws.below(3), self.draws.below(8));
        (
            "data_history_retain",
            json!({ "dataset": "usage", "month": month, "daily": daily, "monthly": monthly }),
        )
    }

    fn history_remove(&mut self) -> Call {
        let (from, to) = (self.day(), self.day());
        let range = if self.chance(4) {
            Value::Null
        } else {
            json!({ "from": from, "to": to })
        };
        (
            "data_history_remove",
            json!({ "dataset": "usage", "range": range, "account": "u1", "at": self.now }),
        )
    }

    fn history_merge(&mut self) -> Call {
        let month = self.month();
        let segment =
            json!({ "account": "u1", "id": month.clone(), "segment": self.segment(&month) });
        (
            "data_history_merge",
            json!({ "dataset": "usage", "segments": [segment], "revive": self.chance(2) }),
        )
    }

    fn capture(&mut self) -> Call {
        let options = self.pick(&[
            json!({}),
            json!({ "all": true, "secrets": ["tokens"] }),
            json!({ "account": "u2" }),
            json!({ "partial": true }),
        ]);
        ("data_capture", json!({ "options": options }))
    }

    fn snapshot(&mut self) -> Call {
        let kind = self.pick(&[json!("manual"), json!("automatic"), json!("automatic")]);
        let counts = json!({ "items": self.draws.below(3) });
        (
            "data_snapshot",
            json!({
                "kind": kind,
                "counts": counts,
                "partial": self.chance(2),
                "minimumGap": 1500,
                "warnAt": 4000,
            }),
        )
    }

    fn known_snapshot(&mut self) -> Value {
        if self.snapshots.is_empty() || self.chance(5) {
            return json!("ffffffffffffffff");
        }
        let snapshots = self.snapshots.clone();
        self.pick(&snapshots)
    }

    fn snapshot_use(&mut self) -> Call {
        let id = self.known_snapshot();
        let method = self.pick(&[
            json!("data_snapshot_read"),
            json!("data_snapshot_remove"),
            json!("data_snapshots"),
        ]);
        let method = match method.as_str().unwrap() {
            "data_snapshot_read" => "data_snapshot_read",
            "data_snapshot_remove" => "data_snapshot_remove",
            _ => "data_snapshots",
        };
        (method, json!({ "id": id }))
    }

    fn options(&mut self) -> Value {
        let mode = self.pick(&[json!("merge"), json!("replace"), json!("merge")]);
        let mut options = json!({ "mode": mode, "withoutRestorePoint": self.chance(3) });
        if self.chance(3) {
            options["datasets"] = json!(["notes", "usage"]);
        }
        options
    }

    fn import(&mut self) -> Call {
        let Some(capture) = self.capture.clone() else {
            return self.capture();
        };
        let method = if self.chance(3) {
            "data_import_plan"
        } else {
            "data_import"
        };
        (
            method,
            json!({ "capture": capture, "options": self.options() }),
        )
    }

    fn restore(&mut self) -> Call {
        let id = self.known_snapshot();
        let options = self.options();
        (
            "data_restore",
            json!({
                "id": id,
                "options": { "withoutRestorePoint": options["withoutRestorePoint"] },
            }),
        )
    }

    fn reset_or_recover(&mut self) -> Call {
        if self.chance(3) {
            let only = self.pick(&[json!(["notes"]), Value::Null]);
            return (
                "data_reset",
                json!({ "options": { "datasets": only, "withoutRestorePoint": self.chance(2) } }),
            );
        }
        (
            "data_recover",
            json!({ "only": self.pick(&[Value::Null, json!(["notes", "settings"])]) }),
        )
    }

    fn export(&mut self) -> Call {
        let name = self.pick(&[json!("a.slvault"), json!("b c.slvault")]);
        if self.chance(2) {
            return (
                "data_backup_read",
                json!({ "name": name, "products": ["app"] }),
            );
        }
        let Some(capture) = self.capture.clone() else {
            return self.capture();
        };
        let container = self.pick(&[json!("archive"), json!("text")]);
        (
            "data_export",
            json!({ "name": name, "capture": capture, "container": container }),
        )
    }

    /// A call with an argument the renderer never sends.
    fn odd(&mut self) -> Call {
        let january = json!({ "from": "2026-01-01", "to": "2026-02-01" });
        let bad_end = json!({ "from": "2026-01-01", "to": "2026-1" });
        let backwards = json!({ "from": "2026-03-01", "to": "2026-01-01" });
        let calls = [
            ("data_read", json!({ "key": 5 })),
            ("data_write", json!({ "key": "bad key", "value": 1 })),
            ("data_commit", json!({ "changes": "ab" })),
            (
                "data_commit",
                json!({ "changes": [{ "key": "notes:u1:a" }, { "value": 1 }] }),
            ),
            (
                "data_history_query",
                json!({ "dataset": "usage", "query": { "range": january } }),
            ),
            (
                "data_history_query",
                json!({ "dataset": "usage", "query": { "range": bad_end } }),
            ),
            ("data_capture", json!({ "options": [1] })),
            ("data_snapshot_remove", json!({ "id": 5 })),
            (
                "data_history_write",
                json!({ "dataset": "nothing", "parts": [] }),
            ),
            (
                "data_history_write",
                json!({
                    "dataset": "usage",
                    "account": "u1",
                    "parts": [{ "id": "2026-01", "records": [{ "period": "2026-01-01" }] }],
                }),
            ),
            ("data_import", json!({ "capture": {}, "options": {} })),
            ("data_restore", json!({ "options": {} })),
            (
                "data_capture",
                json!({ "datasets": [{ "id": "notes", "version": 2 }] }),
            ),
            ("data_capture", json!({ "datasets": ["notes"] })),
            (
                "data_history_retain",
                json!({ "dataset": "usage", "month": "2026-05" }),
            ),
            (
                "data_history_remove",
                json!({ "dataset": "usage", "range": backwards }),
            ),
            (
                "data_export",
                json!({ "name": ".hidden.slvault", "capture": {} }),
            ),
            ("data_recover", json!({ "only": "notes" })),
        ];
        let at = self.draws.below(calls.len() as u64) as usize;
        calls[at].clone()
    }

    fn next_call(&mut self) -> Call {
        let calls: [fn(&mut Self) -> Call; 16] = [
            Self::raw_write,
            Self::raw_write,
            Self::raw_write,
            Self::history_write,
            Self::history_write,
            Self::history_query,
            Self::history_fold,
            Self::history_remove,
            Self::history_merge,
            Self::capture,
            Self::snapshot,
            Self::snapshot_use,
            Self::import,
            Self::restore,
            Self::export,
            Self::odd,
        ];
        let at = self.draws.below(calls.len() as u64 + 1) as usize;
        let call = calls.get(at).copied().unwrap_or(Self::reset_or_recover);
        call(self)
    }

    fn context(&self, mut args: Value) -> Value {
        let datasets = json!([
            { "id": "settings", "version": 2 }, { "id": "notes", "version": 1 },
            { "id": "tokens", "version": 1 },
            { "id": "cache", "version": 1 },
            { "id": "usage", "version": 1 },
        ]);
        for (name, value) in [
            ("product", json!("app")),
            ("active", json!("u1")),
            ("now", json!(self.now)),
            ("watermark", json!(self.now / 1000)),
            ("datasets", datasets),
        ] {
            if args.get(name).is_none() {
                args[name] = value;
            }
        }
        args
    }

    fn learn(&mut self, method: &str, answer: &Value) {
        if method == "data_capture" && answer["ok"] == true {
            self.capture = Some(answer["capture"].clone());
        }
        if let Some(id) = answer.pointer("/snapshot/taken/id") {
            self.snapshots.push(id.clone());
        }
    }
}

/// A record file as the tests compare it: a snapshot by the capture it holds.
fn file_held(data: &[u8]) -> Value {
    let text = String::from_utf8_lossy(data);
    let mut parts = text.splitn(3, '\n');
    let key = parts.next().unwrap_or_default().to_string();
    let value: Value = serde_json::from_str(parts.nth(1).unwrap_or("null")).unwrap_or(Value::Null);
    json!({ "key": key.clone(), "value": common::held(&key, value) })
}

fn same_files(ours: &Path, theirs: &Path) -> bool {
    let (ours, theirs) = (files(ours), files(theirs));
    let compared = |data: &Vec<u8>| canonical(&file_held(data)).unwrap();
    ours.len() == theirs.len()
        && ours.iter().all(|(name, data)| {
            theirs.get(name).is_some_and(|other| {
                compared(data) == compared(other)
                    && (data.starts_with(b"_snapshot:") || data == other)
            })
        })
}

fn compare_methods(seed: u64, python: &mut Python) {
    let (ours, theirs) = (TempDir::new().unwrap(), TempDir::new().unwrap());
    let methods =
        DataMethods::new([ours.path()], common::catalog()).with_random(common::counting_random());
    let mut sequence = Sequence {
        draws: Draws::new(seed),
        now: 1_000_000_000_000,
        capture: None,
        snapshots: Vec::new(),
    };
    for _ in 0..30 {
        sequence.now += 1000;
        let (method, args) = sequence.next_call();
        let args = sequence.context(args);
        let mine = methods
            .call(method, &with_folder(&args, &ours.path().join("app")))
            .unwrap();
        let theirs_args = with_folder(&args, &theirs.path().join("app"));
        let root = folder_of(theirs.path());
        let call = json!({ "op": "method", "root": root, "method": method, "args": theirs_args });
        let answer = python.call(call);
        assert_eq!(
            canonical(&mine).unwrap(),
            canonical(&answer).unwrap(),
            "seed {seed}: {method} {args}"
        );
        sequence.learn(method, &answer);
    }
    assert!(
        same_files(&ours.path().join("app"), &theirs.path().join("app")),
        "seed {seed}"
    );
}

fn with_folder(args: &Value, folder: &Path) -> Value {
    let mut args = args.clone();
    args["folder"] = folder_of(folder);
    args
}

#[test]
fn any_sequence_of_methods_answers_and_writes_as_python_does() {
    let mut python = Python::start();
    for seed in 0..100 {
        compare_methods(seed, &mut python);
    }
}
