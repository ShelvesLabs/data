//! The fixtures the TypeScript and Python tests read too: every side gives the same outcome.

use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};
use shelveslabs_data::{
    Container, FILE, Records, Snapshots, Store, canonical, read_backup, recover, rotated,
    write_backup,
};
use tempfile::TempDir;

fn fixture_path(parts: &[&str]) -> PathBuf {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../fixtures");
    parts.iter().fold(root, |path, part| path.join(part))
}

fn fixture_json(parts: &[&str]) -> Value {
    serde_json::from_str(&fs::read_to_string(fixture_path(parts)).unwrap()).unwrap()
}

fn fixture_bytes(parts: &[&str]) -> Vec<u8> {
    fs::read(fixture_path(parts)).unwrap()
}

fn text(value: &Value) -> String {
    canonical(value).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

fn contents(records: &Records) -> Value {
    let keys = records.sorted_keys().unwrap();
    keys.iter()
        .map(|key| (key.clone(), records.read(key).unwrap().unwrap()))
        .collect()
}

#[test]
fn writes_the_same_bytes_in_both_containers() {
    let capture = fixture_json(&["envelope", "capture.json"]);
    for (container, name) in [(Container::Archive, "archive"), (Container::Text, "text")] {
        let expected = fixture_bytes(&["envelope", &format!("{name}.slvault")]);
        assert_eq!(
            write_backup(&capture, container).unwrap(),
            expected,
            "{name}"
        );
        let read = read_backup(&expected, &["app"], None, FILE).unwrap();
        assert_eq!(text(&read), text(&capture), "{name}");
    }
}

fn hostile_code(case: &Value) -> String {
    let accept = case.get("accept").cloned().unwrap_or_else(|| json!({}));
    let data = fixture_bytes(&["hostile", case["file"].as_str().unwrap()]);
    let limit = accept["maxBytes"]
        .as_u64()
        .map_or(FILE, |limit| limit as usize);
    let read = read_backup(&data, &["app"], accept.get("scope"), limit);
    read.unwrap_err().refusal().code
}

#[test]
fn refuses_each_hostile_file_with_its_code() {
    for case in list(&fixture_json(&["hostile", "cases.json"])) {
        assert_eq!(hostile_code(case), case["code"].as_str().unwrap(), "{case}");
    }
}

fn stored_in(folder: &TempDir, values: &Value) -> Records {
    let records = Records::new(folder.path());
    for (key, value) in values.as_object().unwrap() {
        records.write(key, value).unwrap();
    }
    records
}

#[test]
fn recovers_a_commit_cut_anywhere() {
    for cut in list(&fixture_json(&["journal", "cuts.json"])["cuts"]) {
        let folder = TempDir::new().unwrap();
        let records = stored_in(&folder, &cut["stored"]);
        assert_eq!(
            recover(&records).unwrap().as_str(),
            cut["recovery"],
            "{}",
            cut["cut"]
        );
        assert_eq!(
            text(&contents(&records)),
            text(&cut["after"]),
            "{}",
            cut["cut"]
        );
    }
}

#[test]
fn writes_each_record_as_the_same_file() {
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    for case in list(&fixture_json(&["records", "cases.json"])) {
        let key = case["key"].as_str().unwrap();
        records.write(key, &case["value"]).unwrap();
        let file = fs::read_to_string(folder.path().join(case["name"].as_str().unwrap()));
        assert_eq!(file.unwrap(), case["file"].as_str().unwrap(), "{key}");
        assert_eq!(
            text(&records.read(key).unwrap().unwrap()),
            text(&case["value"]),
            "{key}"
        );
    }
}

fn read_outcome(records: &Records, key: &str) -> Value {
    match records.read(key) {
        Ok(value) => json!({ "value": value }),
        Err(error) => json!({ "code": error.refusal().code }),
    }
}

#[test]
fn reads_each_file_as_the_other_side_does() {
    let reads = fixture_json(&["records", "reads.json"]);
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    for case in list(&reads["files"]) {
        let path = folder.path().join(case["name"].as_str().unwrap());
        fs::write(path, case["file"].as_str().unwrap()).unwrap();
        let read = read_outcome(&records, case["key"].as_str().unwrap());
        assert_eq!(text(&read), text(&case["read"]), "{}", case["key"]);
    }
    let sizes: Value = records.sizes().unwrap().into_iter().collect();
    assert_eq!(text(&sizes), text(&reads["sizes"]));
}

fn snapshot_outcome(records: &Records, stored: &Value) -> Value {
    records.write("_snapshot:s1", stored).unwrap();
    let random = |count| vec![0; count];
    let snapshots = Snapshots {
        store: records,
        product: "app",
        now: 0,
        minimum_gap: 0.0,
        warn_at: f64::INFINITY,
        random: &random,
    };
    match snapshots.read("s1") {
        Ok(capture) => json!({ "capture": text(&capture) }),
        Err(error) => json!({ "code": error.refusal().code, "params": error.refusal().params }),
    }
}

#[test]
fn reads_each_stored_snapshot_as_the_other_sides_do() {
    let capture = text(&fixture_json(&["envelope", "capture.json"]));
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    for case in list(&fixture_json(&["snapshots", "stored.json"])) {
        let mut expected = case["read"].clone();
        if expected.get("capture").is_some() {
            expected = json!({ "capture": capture });
        }
        let read = snapshot_outcome(&records, &case["stored"]);
        assert_eq!(text(&read), text(&expected), "{}", case["name"]);
    }
}

fn ids(infos: &[Value]) -> Value {
    infos.iter().map(|info| info["id"].clone()).collect()
}

#[test]
fn rotates_the_same_snapshots_out() {
    for case in list(&fixture_json(&["snapshots", "rotation.json"])) {
        let (kept, dropped) = rotated(list(&case["index"]).to_vec());
        assert_eq!(
            (ids(&kept), ids(&dropped)),
            (case["kept"].clone(), case["dropped"].clone())
        );
    }
}
