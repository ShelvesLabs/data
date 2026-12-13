import type { Dataset } from "./datasets";
import { decode, isRecord, type StoredRecord } from "./documents";
import { done, type Failure, type Outcome, succeed } from "./errors";
import { commitChanges } from "./journal";
import { datasetOf, MIGRATED, PRESERVED } from "./keys";
import type { Change, Store } from "./store";

/** What a stored migration rewrote, and what it left as it was because it does not read. */
export interface MigrationReport {
  /** The store keys rewritten to the dataset's version. */
  readonly rewritten: readonly string[];
  /** The store keys left as they were because they do not read. */
  readonly unreadable: readonly string[];
}

interface Plan {
  readonly changes: Change[];
  readonly rewritten: string[];
  readonly unreadable: string[];
}

const ownKeys = (keys: readonly string[], dataset: Dataset) =>
  keys.filter((key) => !key.startsWith("_") && datasetOf(key) === dataset.id);

async function preserve(plan: Plan, store: Store, key: string, original: StoredRecord) {
  const kept = await store.read(`${PRESERVED}${key}`);
  if (!kept.ok) return kept;
  // The oldest original stays until the consumer clears it.
  if (kept.value === undefined) plan.changes.push({ key: `${PRESERVED}${key}`, value: original });
  return done;
}

async function rewrite(plan: Plan, store: Store, dataset: Dataset, key: string): Promise<Outcome> {
  const read = await store.read(key);
  if (!read.ok) return read;
  if (!isRecord(read.value) || read.value.version >= dataset.version) return done;
  const document = decode(dataset, read.value);
  if (!document.ok) {
    plan.unreadable.push(key);
    return done;
  }
  const preserved = await preserve(plan, store, key, read.value);
  if (!preserved.ok) return preserved;
  plan.changes.push({
    key,
    value: { ...read.value, version: dataset.version, value: document.value.value },
  });
  plan.rewritten.push(key);
  return done;
}

async function planFor(store: Store, dataset: Dataset): Promise<Outcome<Plan>> {
  const keys = await store.list();
  if (!keys.ok) return keys;
  const plan: Plan = { changes: [], rewritten: [], unreadable: [] };
  for (const key of ownKeys(keys.value, dataset)) {
    const step = await rewrite(plan, store, dataset, key);
    if (!step.ok) return step;
  }
  return succeed(plan);
}

async function guarded(store: Store, changes: Change[], guard: () => Promise<Failure | undefined>) {
  return (await guard()) ?? commitChanges(store, changes);
}

/**
 * Rewrites every stored document of a dataset to its version in one commit, keeping each
 * original under a preserved key, then records the dataset's marker. `guard` runs only when there
 * is something to rewrite; a failure it answers stops the rewrite.
 */
export async function migrateStored(
  store: Store,
  dataset: Dataset,
  guard: () => Promise<Failure | undefined>,
): Promise<Outcome<MigrationReport>> {
  const plan = await planFor(store, dataset);
  if (!plan.ok) return plan;
  const { changes, rewritten, unreadable } = plan.value;
  const committed = changes.length ? await guarded(store, changes, guard) : done;
  if (!committed.ok) return committed;
  const marked = await store.write(`${MIGRATED}${dataset.id}`, { version: dataset.version });
  return marked.ok ? succeed({ rewritten, unreadable }) : marked;
}

/** Removes the originals a stored migration kept for a dataset. */
export async function clearPreserved(store: Store, dataset: Dataset): Promise<Outcome> {
  const keys = await store.list();
  if (!keys.ok) return keys;
  const preserved = keys.value.filter(
    (key) => key.startsWith(PRESERVED) && datasetOf(key.slice(PRESERVED.length)) === dataset.id,
  );
  return preserved.length
    ? commitChanges(
        store,
        preserved.map((key) => ({ key })),
      )
    : done;
}
