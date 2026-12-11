// A commit over a plain store: stage every value, record the journal, apply, then clear both.
// Staged values are written before the journal, so a journal on disk always names a complete
// set; the checksums catch a staged value that changed after it was written.
import { sha256 } from "./checksum";
import { done, type Failure, type Outcome, succeed } from "./errors";
import { JOURNAL, STAGED } from "./keys";
import type { Change, Recovery, Store } from "./store";

interface Entry {
  readonly key: string;
  readonly staged?: string;
  readonly sum?: string;
}

interface Journal {
  readonly step: "apply";
  readonly entries: readonly Entry[];
}

const sumOf = (value: unknown) => sha256(JSON.stringify(value));

async function inOrder<T>(
  items: readonly T[],
  work: (item: T, at: number) => Promise<Outcome<unknown>>,
): Promise<Outcome> {
  for (const [at, item] of items.entries()) {
    const outcome = await work(item, at);
    if (!outcome.ok) return outcome;
  }
  return done;
}

const entryOf = (change: Change, at: number): Entry =>
  "value" in change
    ? { key: change.key, staged: `${STAGED}${at}`, sum: sumOf(change.value) }
    : { key: change.key };

const stage = (store: Store, changes: readonly Change[]) =>
  inOrder(changes, (change, at) =>
    "value" in change ? store.write(`${STAGED}${at}`, change.value) : Promise.resolve(done),
  );

const apply = (store: Store, changes: readonly Change[]) =>
  inOrder(changes, (change) =>
    "value" in change ? store.write(change.key, change.value) : store.remove(change.key),
  );

async function clearStaged(store: Store): Promise<Outcome> {
  const keys = await store.list();
  if (!keys.ok) return keys;
  return inOrder(
    keys.value.filter((key) => key.startsWith(STAGED)),
    (key) => store.remove(key),
  );
}

async function cleared(store: Store, recovery: Recovery): Promise<Outcome<Recovery>> {
  const removed = await store.remove(JOURNAL);
  const staged = removed.ok ? await clearStaged(store) : removed;
  return staged.ok ? succeed(recovery) : staged;
}

// Staged values with no journal are what a commit cut before its journal left; nothing was applied.
async function leftovers(store: Store): Promise<Outcome<Recovery>> {
  const staged = await clearStaged(store);
  return staged.ok ? succeed("none") : staged;
}

// A failure before the journal is recorded leaves nothing applied; the staged values go.
async function dropped(store: Store, failure: Failure): Promise<Failure> {
  await clearStaged(store);
  return failure;
}

/**
 * Applies the changes whole or not at all. A failure after the journal is recorded leaves it for
 * {@link recoverJournal} to finish.
 */
export async function commitChanges(store: Store, changes: readonly Change[]): Promise<Outcome> {
  if (store.commit) return store.commit(changes);
  const staged = await stage(store, changes);
  if (!staged.ok) return dropped(store, staged);
  const journal: Journal = { step: "apply", entries: changes.map(entryOf) };
  const recorded = await store.write(JOURNAL, journal);
  if (!recorded.ok) return dropped(store, recorded);
  const applied = await apply(store, changes);
  if (!applied.ok) return applied;
  const finished = await cleared(store, "finished");
  return finished.ok ? done : finished;
}

const isEntry = (raw: unknown): raw is Entry =>
  typeof raw === "object" && raw !== null && typeof (raw as Entry).key === "string";

function entriesOf(raw: unknown): readonly Entry[] | undefined {
  const entries = (raw as Partial<Journal> | null)?.entries;
  return Array.isArray(entries) && entries.every(isEntry) ? entries : undefined;
}

async function stagedChange(store: Store, entry: Entry): Promise<Change | undefined> {
  if (!entry.staged) return { key: entry.key };
  const read = await store.read(entry.staged);
  const intact = read.ok && read.value !== undefined && sumOf(read.value) === entry.sum;
  return intact ? { key: entry.key, value: read.value } : undefined;
}

async function replay(store: Store, entries: readonly Entry[]): Promise<Outcome<Recovery>> {
  const changes = await Promise.all(entries.map((entry) => stagedChange(store, entry)));
  if (!changes.every((change) => change !== undefined)) return cleared(store, "rolled-back");
  const applied = await apply(store, changes);
  return applied.ok ? cleared(store, "finished") : applied;
}

/** Finishes a commit cut after its journal when every staged value is intact, and rolls it back otherwise. */
export async function recoverJournal(store: Store): Promise<Outcome<Recovery>> {
  if (store.recover) return store.recover();
  const journal = await store.read(JOURNAL);
  if (!journal.ok) return journal;
  if (journal.value === undefined) return leftovers(store);
  const entries = entriesOf(journal.value);
  return entries ? replay(store, entries) : cleared(store, "rolled-back");
}
