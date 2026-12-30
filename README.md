# @shelveslabs/data

Local data for plugins. A plugin declares each dataset it keeps, with a schema version, a scope and
a durability, and binds a store: memory, a key-value place it already has, or files through its
backend. The library validates and migrates what it reads, writes several documents in one
journaled transaction, keeps quotas and answers every failure with a code the plugin words in its
own catalogs. It also keeps snapshots, reads and writes backup files, and keeps remote images within
set limits.

It knows no product: each plugin owns its schemas, its merge rules and what is essential.

## Install

```bash
pnpm add @shelveslabs/data
```

No runtime dependencies; ESM and CJS builds, each with its type declarations.

## Example

```ts
import { type Dataset, memoryStore, openData } from "@shelveslabs/data";

interface Settings {
  theme: string;
}

// Version 1 stored `dark` as a flag; version 2 names the theme.
const settings: Dataset<Settings> = {
  id: "settings",
  version: 2,
  scope: "device",
  durability: "essential",
  validate: (value): value is Settings =>
    typeof (value as Partial<Settings> | null)?.theme === "string",
  migrations: { 1: (value) => ({ theme: (value as { dark: boolean }).dark ? "dark" : "light" }) },
  reconcile: { merge: (_, incoming) => incoming, replace: (_, incoming) => incoming },
};

const { data } = await openData({ store: memoryStore(), product: "notes" });
data.registerDataset(settings);

await data.writeDocument(settings, { theme: "dark" });
const read = await data.readDocument(settings);
if (read.ok) console.log(read.value?.value.theme); // dark

const saved = await data.transaction((t) => {
  t.write(settings, { theme: "light" });
});
if (!saved.ok) console.log(saved.code); // for example "no-space", with `saved.params`
```

A transaction that fails leaves every value as it was, and reads keep answering while the store has
no room.

## Stores and clocks

`keyValueStore(port, namespace)` keeps every key under `<namespace>/`. A port with `list` is listed
through it; one without gets the list of keys kept under `<namespace>/` itself, rewritten when a key
comes or goes. Each document is a `StoredRecord`: the value with its schema version, revision and
write time; a port that keeps its own layout wraps and unwraps that shape.

Local days follow the system's zone by default; `zoneClock("Europe/Lisbon")` gives them by a named
zone, with the platform's zone data.

## Snapshots and backup files

`data.snapshots` keeps restore points in the store: the five newest automatic ones and every one
the user takes by hand, each deflated where the platform has compression streams; one kept plain
still reads. Import, restore, reset and stored migrations take one first, and stop when it cannot
be taken unless the user chose to go on without it.

`data.exportBackup` writes the essential datasets as a ZIP archive or as one JSON text, and answers
only after the file reads back and verifies. `data.previewImport` shows what an import would add,
replace, keep or remove; `data.importBackup` applies it in one commit, after checking the file's
size, paths, entries, checksums, format, product and scope. `data.backupDocuments` and
`data.snapshots.documents` read one dataset's documents from a file or a snapshot, migrated as a
read gives them, for a plugin that joins them by a rule of its own; nothing is written.
`data.recover`, called once the datasets are registered, sets aside what does not read and offers
the newest snapshot that does.

## History

`@shelveslabs/data/history` keeps counts, sums, extremes, latest readings and sets per account,
origin, local day, metric and entity. `recordWriter` gathers values in memory and persists them
together; `queryRange` answers a half-open range of local days with the days it covers, never
turning a gap into zero; `consolidate` and `applyRetention` fold days into months and months into
years; `removeHistory` leaves tombstones so `mergeHistory` and imports do not bring removed periods
back, and two devices' records merge without counting twice.

## Sync between devices

`@shelveslabs/data/sync` merges what two devices keep, each on its own. `mergeEntries` joins two
lists by id: for an id on both sides the entry with the newer `updatedAt` stays, whole, and an entry
removed since its last change is left out. `mergeTombstones` joins the removals, and `ended` says
which ones to let go; `mergeFields` joins values by key, each with a clock of its own. On equal
clocks the content decides, or a rule the plugin gives, so both devices end with the same result
whichever merges first. `sameValue` says whether two values hold the same content, whatever the
order of their keys, so a device up to date has nothing to write.

```ts
import { mergeEntries, mergeTombstones } from "@shelveslabs/data/sync";

const removed = mergeTombstones(own.removed, theirs.removed);
const notes = mergeEntries(own.notes, theirs.notes, { tombstones: removed });
```

`sharedCopy` keeps the text the devices share, over a transport the plugin gives: two functions that
read and write a text under a key. `read` gives the copy or says why there is none (`absent`,
`unreadable` or `failed`); `fit` picks the value, or the first smaller version given with it, whose
text is within the ceiling; `write` counts only once the text reads back. The ceiling is the
transport's or the plugin's, never the library's, and a codec changes the text's form, to compress
it or to add a checksum. While the last read found a copy it could not read, such as one of a newer
version, `write` leaves it there unless the plugin asks for it with `replace`. A copy that arrives
after that read is written over, so read in every pass.

```ts
import { mergeEntries, sameValue, sharedCopy } from "@shelveslabs/data/sync";

const copy = sharedCopy<Note[]>({ transport, key: "notes", ceiling: 100_000 });
const theirs = await copy.read();
const merged = theirs.ok ? mergeEntries(own, theirs.value.value) : own;
if (!theirs.ok || !sameValue(theirs.value.value, merged)) {
  const fitted = await copy.fit(merged);
  if (fitted.ok) await copy.write(fitted.value);
}
```

`syncPasses` runs the plugin's own pass (read, merge, keep, write) one at a time: at once on
`request`, a while after the last `changed`, and periodically from `start`. Triggers that come
during a pass make a single one after it. The `still` a pass receives turns false when sync is no
longer allowed, `stop` was called or the `scope`, such as the account, is another; a pass that asks
it before each effect keeps what it merged for one account away from the next.

## Cached public data

`@shelveslabs/data/cache` keeps public data that is slow to ask for and can be asked for again, such
as what a catalog says of each book. Nothing about an account or a person belongs in it. Each space
has a version, an age and a size; `load` gives what is held at once, stale entries included, and
asks for the rest in one call, so there is something to show while the new values come.

```ts
import { keyValueStore } from "@shelveslabs/data";
import { openCache } from "@shelveslabs/data/cache";

const cache = openCache({ store: keyValueStore(port, "cache") });
const tags = cache.space<string[]>({
  name: "tags",
  version: 1,
  freshFor: 14 * 86_400_000,
  maxBytes: 512 * 1024,
  validate: (value): value is string[] => Array.isArray(value),
});

// `askTags(ids)` resolves with `[id, tags]` pairs; an id with no answer is asked again next time.
const { held, arriving } = await tags.load(ids, askTags);
show(held);
show(await arriving);
```

A space is read once, in a few reads, and answers from memory after that; `get` gives an entry at
once when it is. Changes are written together a few seconds later, and `end` writes what waits, so
call it when the plugin stops. Past `maxBytes` (1 MiB by default) the entries least recently used
leave. Another version, a damaged page or a full disk leaves entries absent or in memory, never a
rejection. `measure` and `clear` serve a cache settings page, and `expire` removes what is too old
and the spaces no longer declared. Captures, backups and resets leave the cache alone. It works over
any store, the Python backend's files included; give it a namespace or folder of its own.

## Remote images

`@shelveslabs/data/art` keeps images from the origins a plugin names. `ask` downloads an image once,
without credentials, holds it in memory behind an object address and keeps it on disk for the next
start; `peek` gives that address at once when the image is held. An image kept for a week is shown
and downloaded again behind it, one kept for a month is removed, and every count and size has a
limit (`ART_LIMITS`: 320 images and 48 MiB in memory, 1,000 images and 128 MiB on disk, 4 MiB per
image). `warm` holds the newest kept images, for a plugin to call once it is idle; `expire` removes
what is past the limits; `clear` and `measure` serve a cache settings page. An address outside the
origins, a failed download or a place without the platform's objects gives the address back, so the
caller always has something to show.

```ts
import { openArt, systemArtPorts } from "@shelveslabs/data/art";

const art = openArt({ origins: ["https://images.example.com"], ports: systemArtPorts() });
image.src = await art.ask("https://images.example.com/covers/12.jpg");
```

Stores opened with the same `name` (`data-art-1` by default) share one box on disk. The ports take
the platform's own `fetch`, `URL`, `caches` and `Response`; `systemArtPorts` binds them, those of
the page the code runs in or of the one it is given.

## Python backend

A plugin with a Python backend keeps its data in files, and the backend runs every operation over
them: captures, snapshots, imports, restores, resets, recovery and history. The package ships
`shelveslabs_data` (Python 3.11 or later, standard library only) under `backend/`; copy it into the
backend, declare the same datasets there, at the same versions (an operation with a dataset the
backend lacks, or has at another version, fails with `unknown-dataset`), and expose its `data_*`
methods to the frontend:

```python
from shelveslabs_data import DataMethods, Dataset, history_dataset

settings = Dataset(
    "settings", 1, "device", "essential",
    validate=lambda value: isinstance(value, dict) and isinstance(value.get("theme"), str),
)
methods = DataMethods([data_folder], [settings, history_dataset("usage")])
```

Each method takes named arguments and answers a dict, `{"ok": True, ...}` or
`{"ok": False, "code": ..., "params": ...}`, and never raises. Every file goes through a synced
temporary file and a rename, and commits survive a full disk and a stop at any step. A file is read
only when it is a regular one, never through a link, and up to a limit: 16 MiB for a backup file,
64 MiB for a stored value. An export never writes over a name already in use. On the frontend,
`openBackend` from `@shelveslabs/data/backend` checks the protocol over the plugin's call function;
data opened over its store sends each operation to the backend, with the same calls as anywhere
else:

```ts
import { openBackend } from "@shelveslabs/data/backend";

// `call(method, args)` runs one backend method and resolves with its answer.
const backend = await openBackend(call);
if (backend.ok) {
  const { data } = await openData({ store: backend.value.store(dataFolder), product: "notes" });
}
```

`@shelveslabs/data/testing` gives what tests need: a key-value port and a backend in memory (given
the datasets, it runs the backend's operations too), a manual clock with a time zone, a store whose
writes fail when the test says so, art ports in memory (`memoryArtPorts`) whose downloads and disk
fail on demand, and a copy transport in memory (`memoryCopyTransport`) whose calls a test holds,
fails or alters.

## Rust crate

`native/` holds the crate `shelveslabs-data`, the same backend side in Rust for a backend without
Python: records, journaled commits and their recovery, snapshots with their rotation, backup files
read within limits, and the `data_*` methods with the datasets they use. It writes the same files,
reads the same values and gives the same answers as the Python package, so either can open a
folder the other wrote, one at a time; the Python package stays what the npm tarball ships. A
release build strips local paths with
`RUSTFLAGS="--remap-path-prefix=$HOME=~" cargo build --release`.

## Development

```bash
pnpm install
pnpm check        # format, types, lint, tests with coverage, backend tests
pnpm build
pnpm check:pack   # package lint, type resolution, entry sizes and the packed package
cd native && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
cargo deny check advisories licenses bans sources
cargo about generate --config about.toml -o THIRD_PARTY_NOTICES.md about.hbs
```

The crate's tests compare its files, reads and answers with the Python package's, through `python3`
or `$DATA_PYTHON`. Its oldest supported Rust is the manifest's `rust-version`, and
`THIRD_PARTY_NOTICES.md`, shipped in the crate, lists the licenses of the crates it compiles in.

Contributing, releases and security reports follow the organization's
[defaults](https://github.com/shelveslabs/.github).

## License

MIT
