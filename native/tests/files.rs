//! Files that are not what a read or a write expects.

use std::fs;

use serde_json::json;
use shelveslabs_data::{Records, Store, read_limited, write_new};
use tempfile::TempDir;

#[test]
fn a_read_stops_one_byte_past_the_limit() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("data");
    fs::write(&path, [7; 10]).unwrap();
    assert_eq!(read_limited(&path, 4).unwrap().len(), 5);
    assert_eq!(read_limited(&path, 40).unwrap().len(), 10);
}

#[cfg(unix)]
#[test]
fn a_link_is_never_followed() {
    let folder = TempDir::new().unwrap();
    let (target, link) = (folder.path().join("target"), folder.path().join("link"));
    fs::write(&target, b"{}").unwrap();
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let refused = read_limited(&link, 10).unwrap_err().refusal();
    assert_eq!(
        (refused.code.as_str(), &refused.params["reason"]),
        ("bad-path", &json!("link"))
    );
}

#[test]
fn a_folder_is_not_a_file() {
    let folder = TempDir::new().unwrap();
    let refused = read_limited(folder.path(), 10).unwrap_err().refusal();
    assert_eq!(refused.params["reason"], "not-a-file");
}

#[test]
fn a_new_file_never_writes_over_another() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join("backup.slvault");
    write_new(&path, b"first").unwrap();
    let refused = write_new(&path, b"second").unwrap_err().refusal();
    assert_eq!(refused.params["reason"], "exists");
    assert_eq!(fs::read(&path).unwrap(), b"first");
}

#[test]
fn a_bad_key_is_refused_before_any_file() {
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    let refused = records.write("a/b", &json!(1)).unwrap_err().refusal();
    assert_eq!(refused.code, "invalid-key");
    assert!(fs::read_dir(folder.path()).unwrap().next().is_none());
}

#[test]
fn a_value_past_the_record_limit_is_refused() {
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    let refused = records
        .write("big", &json!("x".repeat(64 << 20)))
        .unwrap_err()
        .refusal();
    assert_eq!(refused.code, "too-large");
}

#[test]
fn removing_a_key_twice_is_fine() {
    let folder = TempDir::new().unwrap();
    let records = Records::new(folder.path());
    records.write("a", &json!(1)).unwrap();
    records.remove("a", true).unwrap();
    records.remove("a", true).unwrap();
    assert!(!records.has("a").unwrap());
}

#[test]
fn a_temporary_file_of_a_write_under_way_stays() {
    let folder = TempDir::new().unwrap();
    let path = folder.path().join(".x.record.0a0b0c0d.tmp");
    fs::write(&path, b"half").unwrap();
    Records::new(folder.path()).clear_temporary();
    assert!(path.exists());
}
