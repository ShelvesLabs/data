import { fail, type Outcome } from "../errors";
import type { Store } from "../store";

export type FaultCode = "unavailable" | "no-space" | "no-access";

export interface StoreFaults {
  readonly store: Store;
  /** Lets `after` more changes through first. */
  failWrites(code?: FaultCode, after?: number): void;
  goAway(): void;
  heal(): void;
  changes(): number;
}

export function faultyStore(inner: Store): StoreFaults {
  let code: FaultCode = "unavailable";
  let budget = Number.POSITIVE_INFINITY;
  let gone = false;
  let changed = 0;
  const away = () => Promise.resolve(fail("unavailable"));
  const reach = <T>(call: () => Promise<Outcome<T>>) => (gone ? away() : call());
  const change = (call: () => Promise<Outcome>) => {
    if (budget <= 0) return Promise.resolve(fail(code));
    budget -= 1;
    changed += 1;
    return call();
  };
  const store: Store = {
    kind: inner.kind,
    writable: () => !gone && budget > 0 && inner.writable(),
    read: (key) => reach(() => inner.read(key)),
    write: (key, value) => reach(() => change(() => inner.write(key, value))),
    remove: (key) => reach(() => change(() => inner.remove(key))),
    list: () => reach(() => inner.list()),
    measure: () => reach(() => inner.measure()),
  };
  return {
    store,
    failWrites: (next = "unavailable", after = 0) => {
      code = next;
      budget = after;
    },
    goAway: () => {
      gone = true;
    },
    heal: () => {
      gone = false;
      budget = Number.POSITIVE_INFINITY;
    },
    changes: () => changed,
  };
}
