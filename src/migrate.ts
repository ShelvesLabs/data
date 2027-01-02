import type { Dataset } from "./datasets";
import { decode, filterKeys, isRecord } from "./documents";
import { done, type Failure, type Outcome, succeed } from "./errors";
import { commitChanges } from "./journal";
import { getDatasetId, MIGRATED, PRESERVED } from "./keys";
import type { Change, Store } from "./store";

export interface MigrationReport {
  readonly rewritten: readonly string[];
  readonly unreadable: readonly string[];
}

interface Plan {
  readonly changes: Change[];
  readonly rewritten: string[];
  readonly unreadable: string[];
}

async function planDocument(
  plan: Plan,
  store: Store,
  dataset: Dataset,
  key: string,
): Promise<Outcome> {
  const read = await store.read(key);
  if (!read.ok) return read;
  const original = read.value;
  if (!isRecord(original) || original.version >= dataset.version) return done;
  const document = decode(dataset, original);
  if (!document.ok) {
    plan.unreadable.push(key);
    return done;
  }
  const preserved = await store.read(`${PRESERVED}${key}`);
  if (!preserved.ok) return preserved;
  // The oldest original stays until the consumer clears it.
  if (preserved.value === undefined)
    plan.changes.push({ key: `${PRESERVED}${key}`, value: original });
  const { value } = document.value;
  plan.changes.push({ key, value: { ...original, version: dataset.version, value } });
  plan.rewritten.push(key);
  return done;
}

export async function migrateStored(
  store: Store,
  dataset: Dataset,
  takeSafety: () => Promise<Failure | undefined>,
): Promise<Outcome<MigrationReport>> {
  const keys = await store.list();
  if (!keys.ok) return keys;
  const plan: Plan = { changes: [], rewritten: [], unreadable: [] };
  for (const key of filterKeys(keys.value, dataset)) {
    const planned = await planDocument(plan, store, dataset, key);
    if (!planned.ok) return planned;
  }
  const { changes, rewritten, unreadable } = plan;
  if (changes.length) {
    const committed = (await takeSafety()) ?? (await commitChanges(store, changes));
    if (!committed.ok) return committed;
  }
  const marked = await store.write(`${MIGRATED}${dataset.id}`, { version: dataset.version });
  return marked.ok ? succeed({ rewritten, unreadable }) : marked;
}

export async function clearPreserved(store: Store, dataset: Dataset): Promise<Outcome> {
  const keys = await store.list();
  if (!keys.ok) return keys;
  const changes = keys.value
    .filter(
      (key) =>
        key.startsWith(PRESERVED) && getDatasetId(key.slice(PRESERVED.length)) === dataset.id,
    )
    .map((key) => ({ key }));
  return changes.length ? commitChanges(store, changes) : done;
}
