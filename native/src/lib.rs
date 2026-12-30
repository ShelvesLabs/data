//! The backend side of `@shelveslabs/data`, as the Python backend package keeps it: one file per
//! key with its checksum, written through a synced temporary file and a rename; journaled commits
//! and their recovery; snapshots and their rotation; backup files, written and read within limits;
//! and the operations over a whole folder (capture, import, restore, reset, recovery at start and
//! history) as the `data_*` methods a consumer's backend answers its renderer with. The same inputs
//! give the same files, reads and answers, so either side can open a folder the other wrote. One
//! process writes a folder at a time.
//!
//! ```
//! # fn main() -> Result<(), shelveslabs_data::Error> {
//! # let folder = tempfile::TempDir::new()?;
//! # let folder = folder.path();
//! use serde_json::json;
//! use shelveslabs_data::{Change, Records, Store, commit, settle};
//!
//! let (records, _) = settle(Records::new(folder))?;
//! commit(records.as_ref(), &[Change::write("settings", json!({ "theme": "dark" }))])?;
//! assert_eq!(records.read("settings")?, Some(json!({ "theme": "dark" })));
//! # Ok(())
//! # }
//! ```
//!
//! ```
//! # let root = tempfile::TempDir::new().unwrap();
//! # let folder = root.path().join("app");
//! use serde_json::{Value, json};
//! use shelveslabs_data::{DataMethods, Dataset, Durability, Scope, history_dataset};
//!
//! let notes = Dataset::new("notes", 1, Scope::Account, Durability::Essential, Value::is_object);
//! let methods = DataMethods::new([root.path()], vec![notes, history_dataset("usage", &[], None)]);
//! let datasets = json!([{ "id": "notes", "version": 1 }]);
//! let context = json!({ "folder": folder, "product": "app", "now": 0, "datasets": datasets });
//! let answer = methods.call("data_capture", &context).unwrap();
//! assert_eq!(answer["capture"]["manifest"]["createdAt"], "1970-01-01T00:00:00.000Z");
//! ```

mod archive;
mod capture;
mod datasets;
mod envelope;
mod error;
mod files;
mod history;
mod inflate;
mod journal;
mod methods;
mod session;
mod snapshots;
mod startup;
mod text;
mod transfer;
mod values;

pub use archive::{ENTRIES, FILE, UNPACKED};
pub use datasets::{Dataset, Durability, Migration, Rule, Scope, Validate};
pub use envelope::{
    Container, content_digest, export_backup, read_backup, read_backup_file, read_container,
    verify, write_backup,
};
pub use error::{Error, Refused};
pub use files::{
    RECORD, Records, Stamp, Store, read_limited, sync_folder, write_atomic, write_new,
};
pub use history::history_dataset;
pub use journal::{Change, Recovery, as_settled, commit, recover, settle};
pub use methods::{DataMethods, PROTOCOL};
pub use snapshots::{AUTOMATIC_KEPT, Snapshots, packed, random_bytes, rotated, unpacked};
pub use text::{canonical, compact, same, sha256};
