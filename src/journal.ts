// A commit over a plain store: stage every value, record the journal, apply, then clear both.
// Staged values are written before the journal, so a journal on disk always names a complete
// set; the checksums catch a staged value that changed after it was written. The journal also
// keeps what each key held, so such a commit is undone instead of left half applied, and the
// store still reads as it was while there is no way to undo it.
import { sha256 } from "./checksum";
import { done, fail, type Failure, type Outcome, succeed } from "./errors";
import { JOURNAL, STAGED } from "./keys";
import type { Change, Recovery, Store } from "./store";
import { byteLength, copy } from "./text";

interface Before {
  readonly value?: unknown;
}

interface Entry {
  readonly key: string;
  readonly staged?: string;
  readonly sum?: string;
  // Optional, so a journal without it still reads; its commit then rolls back without undoing.
  readonly before?: Before;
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

async function beforeOf(store: Store, key: string): Promise<Outcome<Before>> {
  const read = await store.read(key);
  // A value that no longer reads can still be written over; undoing the commit removes it.
  if (!read.ok) return read.code === "corrupt" ? succeed({}) : read;
  return succeed(read.value === undefined ? {} : { value: read.value });
}

async function journalOf(store: Store, changes: readonly Change[]): Promise<Outcome<Journal>> {
  const entries: Entry[] = [];
  for (const [at, change] of changes.entries()) {
    const before = await beforeOf(store, change.key);
    if (!before.ok) return before;
    entries.push({ ...entryOf(change, at), before: before.value });
  }
  return succeed({ step: "apply", entries });
}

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

// A store that keeps its own list of keys may fail after the journal went, and one that answers
// neither the removal nor the read leaves no way to know.
async function journalLeft(store: Store, failure: Failure): Promise<Failure | undefined> {
  const read = await store.read(JOURNAL);
  if (!read.ok) return fail("unconfirmed");
  return read.value === undefined ? undefined : failure;
}

// The commit ends with its journal: staged values that would not go are left for the next one.
async function cleared(store: Store, recovery: Recovery): Promise<Outcome<Recovery>> {
  const removed = await store.remove(JOURNAL);
  const left = removed.ok ? undefined : await journalLeft(store, removed);
  if (left) return left;
  await clearStaged(store);
  return succeed(recovery);
}

// Staged values with no journal are what a commit cut before its journal left; nothing was applied.
async function leftovers(store: Store): Promise<Outcome<Recovery>> {
  await clearStaged(store);
  return succeed("none");
}

// A failure before the journal is recorded leaves nothing applied; the staged values go.
async function dropped(store: Store, failure: Failure): Promise<Failure> {
  await clearStaged(store);
  return failure;
}

async function prepare(store: Store, changes: readonly Change[]): Promise<Outcome<Journal>> {
  const journal = await journalOf(store, changes);
  if (!journal.ok) return journal;
  const staged = await stage(store, changes);
  return staged.ok ? journal : dropped(store, staged);
}

/**
 * Applies the changes whole or not at all. A failure after the journal is recorded leaves it for
 * {@link undoJournal}, and a stop there for {@link recoverJournal}.
 */
export async function commitChanges(store: Store, changes: readonly Change[]): Promise<Outcome> {
  if (store.commit) return store.commit(changes);
  const journal = await prepare(store, changes);
  if (!journal.ok) return journal;
  const recorded = await store.write(JOURNAL, journal.value);
  if (!recorded.ok) return dropped(store, recorded);
  const applied = await apply(store, changes);
  if (!applied.ok) return applied;
  const finished = await cleared(store, "finished");
  return finished.ok ? done : finished;
}

const isObject = (raw: unknown): raw is object =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);

const isEntry = (raw: unknown): raw is Entry =>
  isObject(raw) &&
  typeof (raw as Entry).key === "string" &&
  ((raw as Entry).before === undefined || isObject((raw as Entry).before));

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

function undoOf({ key, before }: Entry): Change[] {
  if (!before) return [];
  return ["value" in before ? { key, value: before.value } : { key }];
}

// Every key goes back to what it held, whether or not the cut commit reached it. The staged values
// go first and the keys go back last to first, so no step needs more room than the store had.
async function undo(store: Store, entries: readonly Entry[]): Promise<Outcome<Recovery>> {
  const freed = await clearStaged(store);
  if (!freed.ok) return freed;
  const undone = await apply(store, [...entries].reverse().flatMap(undoOf));
  return undone.ok ? cleared(store, "rolled-back") : undone;
}

async function replay(store: Store, entries: readonly Entry[]): Promise<Outcome<Recovery>> {
  const changes = await Promise.all(entries.map((entry) => stagedChange(store, entry)));
  if (!changes.every((change) => change !== undefined)) return undo(store, entries);
  const applied = await apply(store, changes);
  return applied.ok ? cleared(store, "finished") : undo(store, entries);
}

type Settle = (store: Store, entries: readonly Entry[]) => Promise<Outcome<Recovery>>;

async function settled(store: Store, settle: Settle): Promise<Outcome<Recovery>> {
  if (store.recover) return store.recover();
  const journal = await store.read(JOURNAL);
  if (!journal.ok) return journal;
  if (journal.value === undefined) return leftovers(store);
  const entries = entriesOf(journal.value);
  return entries ? settle(store, entries) : cleared(store, "rolled-back");
}

/**
 * Finishes a commit cut after its journal when every staged value is intact and fits, and
 * otherwise rolls it back, writing each key's earlier value again.
 */
export const recoverJournal = (store: Store): Promise<Outcome<Recovery>> => settled(store, replay);

/** Rolls back a commit that answered a failure. */
export const undoJournal = (store: Store): Promise<Outcome<Recovery>> => settled(store, undo);

const isOwn = (key: string) => key === JOURNAL || key.startsWith(STAGED);

const sizeOf = (value: unknown) => byteLength(JSON.stringify(value));

function heldBy(store: Store, entries: readonly Entry[], failure: Failure): Store {
  const held = new Map(
    entries.flatMap(({ key, before }): [string, unknown][] =>
      before ? [[key, before.value]] : [],
    ),
  );
  const earlier = [...held].filter(([, value]) => value !== undefined);
  const refuse = () => Promise.resolve(failure);
  return {
    kind: store.kind,
    writable: () => false,
    read: (key) =>
      held.has(key) ? Promise.resolve(succeed(copy(held.get(key)))) : store.read(key),
    write: refuse,
    remove: refuse,
    list: async () => {
      const keys = await store.list();
      if (!keys.ok) return keys;
      const others = keys.value.filter((key) => !held.has(key) && !isOwn(key));
      return succeed([...others, ...earlier.map(([key]) => key)].sort());
    },
    measure: async () => {
      const sizes = await store.measure();
      if (!sizes.ok) return sizes;
      const others = Object.entries(sizes.value).filter(([key]) => !held.has(key));
      const sized = earlier.map(([key, value]): [string, number] => [key, sizeOf(value)]);
      return succeed(Object.fromEntries([...others, ...sized]));
    },
  };
}

/**
 * The store as it was before the commit its journal holds, for a commit that cannot be settled
 * yet: every write answers the failure. None when the store does not read either.
 */
export async function storeBefore(store: Store, failure: Failure): Promise<Store | undefined> {
  if (store.recover) return undefined;
  const journal = await store.read(JOURNAL);
  return journal.ok ? heldBy(store, entriesOf(journal.value) ?? [], failure) : undefined;
}
