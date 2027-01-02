import { sha256 } from "./checksum";
import { done, type Failure, fail, type Outcome, succeed } from "./errors";
import { JOURNAL, STAGED } from "./keys";
import type { Change, Recovery, Store } from "./store";
import { byteLength, cloneJson, isObject } from "./text";

interface Entry {
  readonly key: string;
  readonly staged?: string;
  readonly sum?: string;
  // Without it the journal still reads; its commit then rolls back without undoing.
  readonly before?: { readonly value?: unknown };
}

const hashValue = (value: unknown) => sha256(JSON.stringify(value));

async function buildEntries(store: Store, changes: readonly Change[]): Promise<Outcome<Entry[]>> {
  const entries: Entry[] = [];
  for (const [index, change] of changes.entries()) {
    const read = await store.read(change.key);
    // A corrupt value can still be written over.
    if (!read.ok && read.code !== "corrupt") return read;
    const before = read.ok && read.value !== undefined ? { value: read.value } : {};
    entries.push(
      "value" in change
        ? { key: change.key, staged: `${STAGED}${index}`, sum: hashValue(change.value), before }
        : { key: change.key, before },
    );
  }
  return succeed(entries);
}

async function stageValues(store: Store, changes: readonly Change[]): Promise<Outcome> {
  for (const [index, change] of changes.entries()) {
    if (!("value" in change)) continue;
    const written = await store.write(`${STAGED}${index}`, change.value);
    if (!written.ok) return written;
  }
  return done;
}

async function applyChanges(store: Store, changes: readonly Change[]): Promise<Outcome> {
  for (const change of changes) {
    const applied = await ("value" in change
      ? store.write(change.key, change.value)
      : store.remove(change.key));
    if (!applied.ok) return applied;
  }
  return done;
}

async function clearStaged(store: Store): Promise<Outcome> {
  const keys = await store.list();
  if (!keys.ok) return keys;
  for (const key of keys.value) {
    if (!key.startsWith(STAGED)) continue;
    const removed = await store.remove(key);
    if (!removed.ok) return removed;
  }
  return done;
}

// The commit ends with its journal; staged values that would not go wait for the next one.
async function removeJournal(store: Store, recovery: Recovery): Promise<Outcome<Recovery>> {
  const removed = await store.remove(JOURNAL);
  if (!removed.ok) {
    const read = await store.read(JOURNAL);
    // A store that answers neither the removal nor the read leaves no way to know.
    if (!read.ok) return fail("unconfirmed");
    if (read.value !== undefined) return removed;
  }
  await clearStaged(store);
  return succeed(recovery);
}

// Every value is staged before the journal, so a journal always names a complete set.
export async function commitChanges(store: Store, changes: readonly Change[]): Promise<Outcome> {
  if (store.commit) return store.commit(changes);
  const entries = await buildEntries(store, changes);
  if (!entries.ok) return entries;
  let prepared = await stageValues(store, changes);
  if (prepared.ok) {
    prepared = await store.write(JOURNAL, { step: "apply", entries: entries.value });
  }
  if (!prepared.ok) {
    await clearStaged(store);
    return prepared;
  }
  const applied = await applyChanges(store, changes);
  if (!applied.ok) return applied;
  const finished = await removeJournal(store, "finished");
  return finished.ok ? done : finished;
}

const isEntry = (raw: unknown): raw is Entry =>
  isObject(raw) &&
  typeof raw.key === "string" &&
  (raw.before === undefined || isObject(raw.before));

function parseEntries(journal: unknown): readonly Entry[] | undefined {
  const entries = (journal as { entries?: unknown } | null)?.entries;
  return Array.isArray(entries) && entries.every(isEntry) ? entries : undefined;
}

async function readStagedChange(store: Store, entry: Entry): Promise<Change | undefined> {
  if (!entry.staged) return { key: entry.key };
  const read = await store.read(entry.staged);
  const intact = read.ok && read.value !== undefined && hashValue(read.value) === entry.sum;
  return intact ? { key: entry.key, value: read.value } : undefined;
}

// Staged values go first and the keys go back last to first, so no step needs more room than
// the store had.
async function undoEntries(store: Store, entries: readonly Entry[]): Promise<Outcome<Recovery>> {
  const cleared = await clearStaged(store);
  if (!cleared.ok) return cleared;
  const changes = [...entries]
    .reverse()
    .flatMap(({ key, before }) => (before ? [{ key, ...before }] : []));
  const undone = await applyChanges(store, changes);
  return undone.ok ? removeJournal(store, "rolled-back") : undone;
}

async function replayEntries(store: Store, entries: readonly Entry[]): Promise<Outcome<Recovery>> {
  const changes = await Promise.all(entries.map((entry) => readStagedChange(store, entry)));
  if (!changes.every((change) => change !== undefined)) return undoEntries(store, entries);
  const applied = await applyChanges(store, changes);
  return applied.ok ? removeJournal(store, "finished") : undoEntries(store, entries);
}

async function settleJournal(
  store: Store,
  settle: typeof replayEntries,
): Promise<Outcome<Recovery>> {
  if (store.recover) return store.recover();
  const journal = await store.read(JOURNAL);
  if (!journal.ok) return journal;
  if (journal.value === undefined) {
    await clearStaged(store);
    return succeed("none");
  }
  const entries = parseEntries(journal.value);
  return entries ? settle(store, entries) : removeJournal(store, "rolled-back");
}

export const recoverJournal = (store: Store): Promise<Outcome<Recovery>> =>
  settleJournal(store, replayEntries);

export const undoJournal = (store: Store): Promise<Outcome<Recovery>> =>
  settleJournal(store, undoEntries);

/** The store as it was before the commit its journal names, for reading only. */
export async function openStoreBefore(store: Store, failure: Failure): Promise<Store | undefined> {
  if (store.recover) return undefined;
  const journal = await store.read(JOURNAL);
  if (!journal.ok) return undefined;
  const before = new Map<string, unknown>();
  for (const entry of parseEntries(journal.value) ?? []) {
    if (entry.before) before.set(entry.key, entry.before.value);
  }
  const existing = [...before].filter(([, value]) => value !== undefined);
  const isUnchanged = (key: string) =>
    !before.has(key) && key !== JOURNAL && !key.startsWith(STAGED);
  const refuse = () => Promise.resolve(failure);
  return {
    kind: store.kind,
    writable: () => false,
    read: async (key) => (before.has(key) ? succeed(cloneJson(before.get(key))) : store.read(key)),
    write: refuse,
    remove: refuse,
    list: async () => {
      const keys = await store.list();
      if (!keys.ok) return keys;
      return succeed([...keys.value.filter(isUnchanged), ...existing.map(([key]) => key)].sort());
    },
    measure: async () => {
      const sizes = await store.measure();
      if (!sizes.ok) return sizes;
      const others = Object.entries(sizes.value).filter(([key]) => !before.has(key));
      const earlier = existing.map(([key, value]) => [key, byteLength(JSON.stringify(value))]);
      return succeed(Object.fromEntries([...others, ...earlier]));
    },
  };
}
