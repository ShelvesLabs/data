# @shelveslabs/data

Local data for plugins. You declare each dataset with a version, a scope and a validator, and the
library stores it, migrates it, writes several documents at once or none, and makes snapshots and
backup files.

## Install

```bash
pnpm add @shelveslabs/data
```

No runtime dependencies. ESM and CJS.

## Example

```ts
import { type Dataset, memoryStore, openData } from "@shelveslabs/data";

interface Settings {
  theme: string;
}

const settings: Dataset<Settings> = {
  id: "settings",
  version: 1,
  scope: "device",
  durability: "essential",
  validate: (value): value is Settings =>
    typeof (value as Partial<Settings> | null)?.theme === "string",
  reconcile: { merge: (_, incoming) => incoming, replace: (_, incoming) => incoming },
};

const { data } = await openData({ store: memoryStore(), product: "notes" });
data.registerDataset(settings);

await data.writeDocument(settings, { theme: "dark" });
const read = await data.readDocument(settings);
if (read.ok) console.log(read.value?.value.theme); // dark
```

Every call answers `{ ok: true, value }` or `{ ok: false, code, params }`; nothing throws for a full
disk or a damaged file. `memoryStore()` is for tests: use `keyValueStore(port, namespace)` over a
key-value API, or the Python backend below for files.

## What is in the package

| Import | For |
| --- | --- |
| `@shelveslabs/data` | datasets, transactions, migrations, quotas, snapshots and backup files |
| `/history` | counts and readings per day, kept for years in little space |
| `/sync` | merging what two devices keep |
| `/cache` | public data that can be asked for again |
| `/art` | remote images, in memory and on disk |
| `/backend` | the same data in files, through a Python backend |
| `/testing` | stores, clocks and backends in memory, with failures on demand |

## Python backend

`backend/shelveslabs_data` (Python 3.11 or later, standard library only) ships in the package. Copy
it into your backend and declare the same datasets, at the same versions:

```python
from shelveslabs_data import DataMethods, Dataset

settings = Dataset(
    "settings", 1, "device", "essential",
    validate=lambda value: isinstance(value, dict) and isinstance(value.get("theme"), str),
)
methods = DataMethods([data_folder], [settings])
```

Expose its `data_*` methods to the frontend and open the data over them:

```ts
import { openBackend } from "@shelveslabs/data/backend";

// `call(method, args)` runs one backend method.
const backend = await openBackend(call);
if (backend.ok) {
  const store = backend.value.store(dataFolder);
  const { data } = await openData({ store, product: "notes" });
}
```

[`native/`](native) has the same backend as a Rust crate. Both read and write the same files, one
process at a time.

## Development

```bash
pnpm install
pnpm check                      # format, types, lint and tests
pnpm build && pnpm check:pack   # the package as it is published
cd native && cargo test         # both backends, compared
```

The tests need `python3` 3.11 or later on the path. There are two TypeScripts because version 7
checks the types but cannot write declarations, which version 6 does for the build.

## License

MIT
