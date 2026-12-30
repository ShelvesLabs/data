# shelveslabs-data

The backend side of [`@shelveslabs/data`](https://github.com/shelveslabs/data) in Rust, for a
backend that keeps a folder of records without Python. It writes, reads and answers as the
package's Python backend does:

- `Records`: one file per key, holding the key, the SHA-256 of its text and the text, written
  through a synced temporary file and a rename;
- `commit`, `recover`, `settle`: journaled commits over a folder, finished or rolled back after a
  cut, with the folder reading as before while neither is possible;
- `Snapshots`: restore points kept deflated, read back before they count, five automatic ones and
  every manual one;
- `write_backup`, `read_backup`, `export_backup`, `read_backup_file`: the backup file as a ZIP
  archive or one JSON text, read within limits (16 MiB a file, 64 MiB unpacked, 1,000 entries)
  and refused on a path outside, a link, a repeated entry or a newer format;
- `DataMethods`: the `data_*` methods a renderer calls with named arguments, over the folders the
  host gives: records, commits, backup files, capture, snapshots, import, restore, reset, recovery
  at start with the copies it sets aside, and history (write, query, consolidate, retain, remove,
  merge). Each answers `{ok: true, ...}` or `{ok: false, code, params}`;
- `Dataset` and `history_dataset`: the datasets those methods use, declared with the same
  ids, versions, scopes, validators, migrations and merges as the renderer's.

```rust
use serde_json::{Value, json};
use shelveslabs_data::{
    Change, DataMethods, Dataset, Durability, Records, Scope, Store, commit, settle,
};

let (records, _) = settle(Records::new(folder))?;
commit(records.as_ref(), &[Change::write("settings", json!({ "theme": "dark" }))])?;
assert_eq!(records.read("settings")?, Some(json!({ "theme": "dark" })));

let notes = Dataset::new("notes", 1, Scope::Account, Durability::Essential, Value::is_object);
let methods = DataMethods::new([root], vec![notes]);
let context = json!({ "folder": folder, "datasets": [{ "id": "notes", "version": 1 }] });
let answer = methods.call("data_capture", &context);
```

Every failure is a `Refused` with a code from the library's closed list and plain parameters, or
an `Error::Io` whose `refusal()` gives that code (`no-space`, `no-access`, `unavailable`). Only one
process writes a folder at a time.

## License

MIT
