# shelveslabs-data

The backend of [`@shelveslabs/data`](https://github.com/shelveslabs/data) in Rust, for a plugin
whose backend is not in Python. It reads and writes the same files as the Python one.

```rust
use serde_json::{Value, json};
use shelveslabs_data::{DataMethods, Dataset, Durability, Scope};

let notes = Dataset::new("notes", 1, Scope::Account, Durability::Essential, Value::is_object);
let methods = DataMethods::new([root], vec![notes]);

let context = json!({ "folder": folder, "datasets": [{ "id": "notes", "version": 1 }] });
let answer = methods.call("data_capture", &context);
```

`DataMethods` answers the `data_*` methods the frontend calls. For direct use there are `Records`
(one file per key), `commit` and `recover` (several keys at once or none), `Snapshots`, and
`write_backup` and `read_backup`. Only one process may write a folder at a time.

## License

MIT
