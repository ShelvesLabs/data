//! A commit cut anywhere, then recovered: the folder holds every change or none, and a second
//! recovery finds nothing to do.

mod common;

use std::cell::Cell;

use common::{Cut, Draws, copy_of, files};
use serde_json::{Map, Value};
use shelveslabs_data::{
    Change, Records, Recovery, Store, as_settled, canonical, commit, recover, settle,
};
use tempfile::TempDir;

const KEYS: [&str; 5] = ["a", "b", "c", "notes:u1:d", "e"];

struct Case {
    before: Map<String, Value>,
    changes: Vec<Change>,
}

fn change(draws: &mut Draws, key: &str) -> Change {
    if draws.below(3) == 0 {
        Change::remove(key)
    } else {
        Change::write(key, draws.value(0))
    }
}

fn case(seed: u64) -> Case {
    let mut draws = Draws::new(seed);
    let mut before = Map::new();
    for key in KEYS {
        if draws.below(2) == 1 {
            before.insert(key.to_string(), draws.value(0));
        }
    }
    let count = 1 + draws.below(5);
    let changes = (0..count).map(|_| {
        let key = KEYS[draws.below(5) as usize];
        change(&mut draws, key)
    });
    Case {
        changes: changes.collect(),
        before,
    }
}

fn after(case: &Case) -> Map<String, Value> {
    let mut state = case.before.clone();
    for Change { key, value } in &case.changes {
        match value {
            Some(value) => state.insert(key.clone(), value.clone()),
            None => state.remove(key),
        };
    }
    state
}

fn contents(records: &Records) -> String {
    let keys = records.sorted_keys().unwrap();
    let state: Map<String, Value> = keys
        .iter()
        .map(|key| (key.clone(), records.read(key).unwrap().unwrap()))
        .collect();
    canonical(&Value::Object(state)).unwrap()
}

/// The folder a commit cut after `writes` writes and removals leaves.
fn cut_folder(case: &Case, writes: u32) -> TempDir {
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    for (key, value) in &case.before {
        records.write(key, value).unwrap();
    }
    let cut = Cut {
        records,
        left: Cell::new(writes),
    };
    let _ = commit(&cut, &case.changes);
    copy_of(folder.path())
}

fn recovers_whole(seed: u64) {
    let case = case(seed);
    let folder = cut_folder(&case, (seed % 13) as u32);
    let records = Records::new(folder.path());
    recover(&records).unwrap();
    let both = [&case.before, &after(&case)]
        .map(|state| canonical(&Value::Object(state.clone())).unwrap());
    assert!(both.contains(&contents(&records)), "seed {seed}");
    let settled = files(folder.path());
    assert_eq!(recover(&records).unwrap(), Recovery::None, "seed {seed}");
    assert_eq!(files(folder.path()), settled, "seed {seed}");
}

#[test]
fn a_cut_commit_recovers_to_all_or_nothing_once() {
    (0..400).for_each(recovers_whole);
}

#[test]
fn a_whole_commit_needs_no_recovery() {
    let case = case(7);
    let folder = cut_folder(&case, u32::MAX);
    let records = Records::new(folder.path());
    assert_eq!(recover(&records).unwrap(), Recovery::None);
    let expected = canonical(&Value::Object(after(&case))).unwrap();
    assert_eq!(contents(&records), expected);
}

#[test]
fn a_folder_with_a_journal_reads_as_before_it_and_refuses_writes() {
    let case = Case {
        before: [("a".to_string(), Value::from(1))].into_iter().collect(),
        changes: vec![
            Change::write("a", Value::from(2)),
            Change::write("b", Value::from(3)),
        ],
    };
    let folder = cut_folder(&case, 3);
    let settled = as_settled(Records::new(folder.path())).unwrap();
    assert_eq!(settled.read("a").unwrap(), Some(Value::from(1)));
    assert_eq!(settled.read("b").unwrap(), None);
    assert_eq!(settled.sorted_keys().unwrap(), ["a"]);
    let refused = settled.write("c", &Value::Null).unwrap_err();
    assert_eq!(refused.refusal().code, "unavailable");
}

#[test]
fn settling_a_folder_finishes_its_commit() {
    let case = case(3);
    let folder = cut_folder(&case, 4);
    let (settled, _) = settle(Records::new(folder.path())).unwrap();
    assert!(!settled.has("_journal").unwrap());
    assert_eq!(
        as_settled(Records::new(folder.path()))
            .unwrap()
            .sorted_keys()
            .unwrap()
            .len(),
        settled.sorted_keys().unwrap().len()
    );
}
