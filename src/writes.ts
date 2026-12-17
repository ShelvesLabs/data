import type { Dataset } from "./datasets";
import { isRecord, keyOf, type Place, type StoredRecord } from "./documents";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { datasetOf } from "./keys";
import type { Change, Store } from "./store";
import { byteLength } from "./text";

/** Where to write, and the document's new revision; left out, the stored one plus one. */
export interface WritePlace extends Place {
  /** The document's new revision; left out, the stored one plus one. */
  readonly revision?: number;
}

async function stored(store: Store, key: string): Promise<Outcome<StoredRecord | undefined>> {
  const read = await store.read(key);
  // A value that no longer reads can still be written over.
  if (!read.ok) return read.code === "corrupt" ? succeed(undefined) : read;
  return succeed(isRecord(read.value) ? read.value : undefined);
}

function refused(dataset: Dataset, record: StoredRecord, revision?: number): Failure | undefined {
  if (record.version > dataset.version) {
    return fail("newer-schema", { dataset: dataset.id, version: record.version });
  }
  if (revision !== undefined && revision < record.revision) {
    return fail("stale-revision", { dataset: dataset.id, revision: record.revision });
  }
  return undefined;
}

async function overQuota(
  store: Store,
  dataset: Dataset,
  change: Change,
): Promise<Failure | undefined> {
  if (dataset.quota === undefined) return undefined;
  const sizes = await store.measure();
  if (!sizes.ok) return sizes;
  const others = Object.entries(sizes.value)
    .filter(([key]) => key !== change.key && datasetOf(key) === dataset.id)
    .reduce((sum, [, bytes]) => sum + bytes, 0);
  const bytes = others + byteLength(JSON.stringify(change.value));
  return bytes > dataset.quota
    ? fail("over-quota", { dataset: dataset.id, quota: dataset.quota })
    : undefined;
}

async function recordFor<T>(
  store: Store,
  key: string,
  dataset: Dataset<T>,
  value: T,
  place: WritePlace & { readonly now: number },
): Promise<Outcome<StoredRecord>> {
  const current = await stored(store, key);
  if (!current.ok) return current;
  const refusal = current.value && refused(dataset, current.value, place.revision);
  if (refusal) return refusal;
  const revision = place.revision ?? (current.value?.revision ?? 0) + 1;
  return succeed({ version: dataset.version, revision, updatedAt: place.now, value });
}

/** The change that writes a document, after every check a write must pass. */
export async function prepareWrite<T>(
  store: Store,
  dataset: Dataset<T>,
  value: T,
  place: WritePlace & { readonly now: number },
): Promise<Outcome<Change>> {
  const key = keyOf(dataset, place);
  if (!key.ok) return key;
  if (!dataset.validate(value)) return fail("invalid-value", { dataset: dataset.id });
  const record = await recordFor(store, key.value, dataset, value, place);
  if (!record.ok) return record;
  const change = { key: key.value, value: record.value };
  return (await overQuota(store, dataset, change)) ?? succeed(change);
}
