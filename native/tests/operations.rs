//! The operation fixtures the TypeScript and Python tests check too: the same calls give the same
//! answers and leave the same values.

mod common;

use std::fs;
use std::path::PathBuf;

use common::{catalog, counting_random, held};
use serde_json::{Map, Value, json};
use shelveslabs_data::{DataMethods, canonical};
use tempfile::TempDir;

fn cases(name: &str) -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../fixtures/operations")
        .join(name);
    let cases: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    cases.as_array().unwrap().clone()
}

fn with_folder(args: &Value, folder: &str) -> Value {
    let mut args = args.as_object().cloned().unwrap_or_default();
    args.insert("folder".into(), json!(folder));
    Value::Object(args)
}

fn after(methods: &DataMethods, folder: &str) -> Value {
    let keys = methods
        .call("data_list", &json!({ "folder": folder }))
        .unwrap();
    let read = |key: &str| {
        let answer = methods.call("data_read", &json!({ "folder": folder, "key": key }));
        held(
            key,
            answer.unwrap().get("value").cloned().unwrap_or(Value::Null),
        )
    };
    let keys = keys["keys"].as_array().unwrap();
    let values: Map<String, Value> = keys
        .iter()
        .map(|key| key.as_str().unwrap())
        .map(|key| (key.to_string(), read(key)))
        .collect();
    Value::Object(values)
}

fn check_case(case: &Value) {
    let root = TempDir::new().unwrap();
    let folder = root.path().join("app");
    let folder = folder.to_str().unwrap();
    let methods = DataMethods::new([root.path()], catalog()).with_random(counting_random());
    for (key, value) in case["before"].as_object().unwrap() {
        let args = json!({ "folder": folder, "key": key, "value": value });
        methods.call("data_write", &args).unwrap();
    }
    for call in case["calls"].as_array().unwrap() {
        let method = call["method"].as_str().unwrap();
        let answer = methods.call(method, &with_folder(&call["args"], folder));
        let answer = canonical(&answer.unwrap()).unwrap();
        assert_eq!(
            answer,
            canonical(&call["answer"]).unwrap(),
            "{}: {method}",
            case["name"]
        );
    }
    let found = canonical(&after(&methods, folder)).unwrap();
    assert_eq!(
        found,
        canonical(&case["after"]).unwrap(),
        "{}",
        case["name"]
    );
}

fn check_file(name: &str) {
    cases(name).iter().for_each(check_case);
}

#[test]
fn captures_as_the_renderer_does() {
    check_file("capture.json");
}

#[test]
fn keeps_history_as_the_renderer_does() {
    check_file("history.json");
}

#[test]
fn recovers_at_start_as_the_renderer_does() {
    check_file("recovery.json");
}

#[test]
fn takes_and_reads_snapshots_as_the_renderer_does() {
    check_file("snapshots.json");
}

#[test]
fn imports_restores_and_resets_as_the_renderer_does() {
    check_file("transfer.json");
}

#[test]
fn answers_an_unknown_method_with_nothing() {
    let root = TempDir::new().unwrap();
    let methods = DataMethods::new([root.path()], catalog());
    assert_eq!(methods.call("data_nothing", &json!({})), None);
}
