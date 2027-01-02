import { done, type ErrorCode, fail, failureOf, type Outcome, succeed } from "./errors";
import { isValidKey } from "./keys";
import type { StoreKind } from "./ports";
import { cloneJson } from "./text";

/** A removal when `value` is left out. */
export interface Change {
  readonly key: string;
  readonly value?: unknown;
}

export type Recovery = "none" | "finished" | "rolled-back";

export interface Store {
  readonly kind: StoreKind;
  writable(): boolean;
  read(key: string): Promise<Outcome<unknown>>;
  write(key: string, value: unknown): Promise<Outcome>;
  remove(key: string): Promise<Outcome>;
  list(): Promise<Outcome<string[]>>;
  measure(): Promise<Outcome<Record<string, number>>>;
  commit?(changes: readonly Change[]): Promise<Outcome>;
  recover?(): Promise<Outcome<Recovery>>;
}

interface StoreOps {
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

const failKey = (key: string) => fail("invalid-key", { key });

const copyChange = (change: Change): Change =>
  "value" in change ? { key: change.key, value: cloneJson(change.value) } : { key: change.key };

export function createStore(kind: StoreKind, ops: StoreOps): Store {
  let writable = true;
  const attemptWrite = async (work: () => void | Promise<void>): Promise<Outcome> => {
    const outcome = await attempt(work);
    writable = outcome.ok || !LOST_WRITES.has(outcome.code);
    return outcome.ok ? done : outcome;
  };
  const { commit, recover } = ops;
  return {
    kind,
    writable: () => writable,
    read: async (key) =>
      isValidKey(key) ? attempt(async () => cloneJson(await ops.read(key))) : failKey(key),
    write: async (key, value) => {
      if (!isValidKey(key)) return failKey(key);
      const text = JSON.stringify(value);
      if (text === undefined) return fail("invalid-value");
      return attemptWrite(() => ops.write(key, JSON.parse(text), text));
    },
    remove: async (key) => (isValidKey(key) ? attemptWrite(() => ops.remove(key)) : failKey(key)),
    list: () => attempt(async () => [...(await ops.list())].sort()),
    measure: () => attempt(() => ops.measure()),
    ...(commit && {
      commit: async (changes: readonly Change[]) => {
        const bad = changes.find((change) => !isValidKey(change.key));
        return bad ? failKey(bad.key) : attemptWrite(() => commit(changes.map(copyChange)));
      },
    }),
    ...(recover && { recover: () => attempt(recover) }),
  };
}
