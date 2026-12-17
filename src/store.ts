import { done, type ErrorCode, fail, failureOf, type Outcome, succeed } from "./errors";
import { isValidKey } from "./keys";
import type { StoreKind } from "./ports";
import { copy } from "./text";

/** One write, or a removal when `value` is left out, inside a commit. */
export interface Change {
  /** The key written or removed. */
  readonly key: string;
  /** The new value; left out for a removal. */
  readonly value?: unknown;
}

/** How an interrupted commit ended when the store opened again. */
export type Recovery = "none" | "finished" | "rolled-back";

/**
 * Values under keys in one namespace. Every value is copied both ways, so changing what a read
 * gave changes nothing stored. Keys are 1 to 200 letters, digits, `.`, `-`, `_` and `:`.
 */
export interface Store {
  /** Whether the values outlive the process. */
  readonly kind: StoreKind;
  /** Whether the last write went through. */
  writable(): boolean;
  /** The value under the key, or `undefined` when there is none. */
  read(key: string): Promise<Outcome<unknown>>;
  /** Stores a value under the key. */
  write(key: string, value: unknown): Promise<Outcome>;
  /** Removes the key. */
  remove(key: string): Promise<Outcome>;
  /** Every key, sorted. */
  list(): Promise<Outcome<string[]>>;
  /** The bytes each key holds, read from sizes, never from values. */
  measure(): Promise<Outcome<Record<string, number>>>;
  /** Applies the changes whole or not at all, when the store does that itself. */
  commit?(changes: readonly Change[]): Promise<Outcome>;
  /** Finishes or rolls back a commit cut short, when the store keeps its own journal. */
  recover?(): Promise<Outcome<Recovery>>;
}

/** What an adapter does; the store around it checks keys, copies values and maps failures. */
export interface StoreOps {
  read(key: string): unknown;
  write(key: string, value: unknown, text: string): void | Promise<void>;
  remove(key: string): void | Promise<void>;
  list(): string[] | Promise<string[]>;
  measure(): Record<string, number> | Promise<Record<string, number>>;
  commit?(changes: readonly Change[]): void | Promise<void>;
  recover?(): Recovery | Promise<Recovery>;
}

const LOST_WRITES: ReadonlySet<ErrorCode> = new Set(["unavailable", "no-access"]);

async function attempt<T>(work: () => T | Promise<T>): Promise<Outcome<T>> {
  try {
    return succeed(await work());
  } catch (error) {
    return failureOf(error);
  }
}

const badKey = (key: string) => fail("invalid-key", { key });

function encoded(value: unknown): Outcome<string> {
  const text = JSON.stringify(value);
  return text === undefined ? fail("invalid-value") : succeed(text);
}

const keyError = (change: Change) => (isValidKey(change.key) ? undefined : badKey(change.key));

const copied = (changes: readonly Change[]): Change[] =>
  changes.map((c) => ("value" in c ? { key: c.key, value: copy(c.value) } : { key: c.key }));

export function createStore(kind: StoreKind, ops: StoreOps): Store {
  let writable = true;
  const track = async (work: () => void | Promise<void>): Promise<Outcome> => {
    const outcome = await attempt(work);
    writable = outcome.ok || !LOST_WRITES.has(outcome.code);
    return outcome.ok ? done : outcome;
  };
  const write = (key: string, value: unknown): Promise<Outcome> => {
    if (!isValidKey(key)) return Promise.resolve(badKey(key));
    const text = encoded(value);
    if (!text.ok) return Promise.resolve(text);
    return track(() => ops.write(key, JSON.parse(text.value), text.value));
  };
  const { commit, recover } = ops;
  return {
    kind,
    writable: () => writable,
    read: async (key) =>
      isValidKey(key) ? attempt(async () => copy(await ops.read(key))) : badKey(key),
    write,
    remove: async (key) => (isValidKey(key) ? track(() => ops.remove(key)) : badKey(key)),
    list: () => attempt(async () => [...(await ops.list())].sort()),
    measure: () => attempt(() => ops.measure()),
    ...(commit && {
      commit: async (changes: readonly Change[]) =>
        changes.map(keyError).find(Boolean) ?? track(() => commit(copied(changes))),
    }),
    ...(recover && { recover: () => attempt(recover) }),
  };
}
