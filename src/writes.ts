import type { Dataset } from "./datasets";
import { buildKey, isRecord, type Place, type StoredRecord } from "./documents";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { getDatasetId } from "./keys";
import type { Change, Store } from "./store";
import { byteLength } from "./text";

export interface WritePlace extends Place {
  readonly revision?: number;
}

async function readCurrent(store: Store, key: string): Promise<Outcome<StoredRecord | undefined>> {
  const read = await store.read(key);
  // A corrupt value can still be written over.
  if (!read.ok) return read.code === "corrupt" ? succeed(undefined) : read;
  return succeed(isRecord(read.value) ? read.value : undefined);
}

function checkCurrent(
  dataset: Dataset,
  current: StoredRecord,
  revision?: number,
): Failure | undefined {
  if (current.version > dataset.version) {
    return fail("newer-schema", { dataset: dataset.id, version: current.version });
  }
  if (revision !== undefined && revision < current.revision) {
    return fail("stale-revision", { dataset: dataset.id, revision: current.revision });
  }
  return undefined;
}

async function checkQuota(
  store: Store,
  dataset: Dataset,
  change: Change,
): Promise<Failure | undefined> {
  if (dataset.quota === undefined) return undefined;
  const sizes = await store.measure();
  if (!sizes.ok) return sizes;
  let total = byteLength(JSON.stringify(change.value));
  for (const [key, bytes] of Object.entries(sizes.value)) {
    if (key !== change.key && getDatasetId(key) === dataset.id) total += bytes;
  }
  return total > dataset.quota
    ? fail("over-quota", { dataset: dataset.id, quota: dataset.quota })
    : undefined;
}

export async function prepareWrite<T>(
  store: Store,
  dataset: Dataset<T>,
  value: T,
  place: WritePlace & { readonly now: number },
): Promise<Outcome<Change>> {
  const key = buildKey(dataset, place);
  if (!key.ok) return key;
  if (!dataset.validate(value)) return fail("invalid-value", { dataset: dataset.id });
  const current = await readCurrent(store, key.value);
  if (!current.ok) return current;
  const refusal = current.value && checkCurrent(dataset, current.value, place.revision);
  if (refusal) return refusal;
  const revision = place.revision ?? (current.value?.revision ?? 0) + 1;
  const record = { version: dataset.version, revision, updatedAt: place.now, value };
  const change = { key: key.value, value: record };
  return (await checkQuota(store, dataset, change)) ?? succeed(change);
}
