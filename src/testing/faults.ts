import { fail, type Outcome } from "../errors";
import type { Store } from "../store";

/** The failures a test can give a store's writes. */
export type FaultCode = "unavailable" | "no-space" | "no-access";

/** A store wrapped so a test decides when its calls fail. */
export interface StoreFaults {
  /**
   * The wrapped store, to hand to the code under test. It has no commit of its own, so the
   * library's journal runs over it.
   */
  readonly store: Store;
  /**
   * Lets `after` more writes and removes through, then fails every one with `code`: a full disk,
   * a lost permission, or a cut at any step of a commit.
   */
  failWrites(code?: FaultCode, after?: number): void;
  /** Fails every call, reads included, as a store that went away. */
  goAway(): void;
  /** Lets every call through again. */
  heal(): void;
  /** How many writes and removes went through. */
  changes(): number;
}

/** {@link StoreFaults} over a store. */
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
