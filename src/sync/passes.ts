import { DataError } from "../errors";
import type { Schedule } from "../ports";
import { systemSchedule } from "../system";

/**
 * What a pass does, when it may run and when it does.
 *
 * @since 0.2.0
 */
export interface SyncPassesOptions {
  /**
   * One pass: read the copy, merge, keep the result, write the copy. `still` answers whether the
   * pass may go on; ask it before each effect.
   */
  readonly pass: (still: () => boolean) => Promise<void>;
  /** Whether a pass may run now. */
  readonly allowed: () => boolean;
  /**
   * Whose state the pass works on, such as a count of account changes; `undefined` while that is
   * not settled, and no pass begins. Left out, there is one owner.
   */
  readonly scope?: () => string | number | undefined;
  /** Milliseconds from the last change told to its pass. */
  readonly wait: number;
  /** Milliseconds between the passes that need no trigger, counted from the start. */
  readonly period: number;
  /** Hears what a failed pass threw; the next one runs as usual. */
  readonly onError: (error: unknown) => void;
  /** Sets the wait and the period; the system's timer when left out. */
  readonly schedule?: Schedule;
}

/**
 * Passes that run one at a time.
 *
 * @since 0.2.0
 */
export interface SyncPasses {
  /** Begins the period; no pass runs by it. */
  start(): void;
  /** Tells a change: a pass runs once `wait` has gone by without another. */
  changed(): void;
  /**
   * Runs a pass at once, or right after the one that runs, joined with every other trigger that
   * came meanwhile. Resolves when that pass ended, and at once when none may run. Inside a pass,
   * awaiting it never ends: the pass it asks for waits for the one that asks.
   */
  request(): Promise<void>;
  /** Ends for good: no pass begins after it, and the one that runs hears no from `still`. */
  stop(): void;
}

// The longest delay the platforms' timers take; a longer one fires at once.
const LONGEST = 2 ** 31 - 1;

function checkDelay(limit: "wait" | "period", delay: number, least: number): void {
  if (!(delay >= least && delay <= LONGEST)) throw new DataError("bad-value", { limit });
}

/**
 * Runs a consumer's sync pass on request, after its changes and periodically, never two at once.
 *
 * @throws {DataError} `bad-value` for a `wait` or a `period` no timer takes.
 *
 * @since 0.2.0
 *
 * @example
 * ```ts
 * import { mergeEntries, sameValue, syncPasses } from "@shelveslabs/data/sync";
 *
 * const passes = syncPasses({
 *   pass: async (still) => {
 *     const theirs = await copy.read();
 *     if (!still()) return;
 *     if (theirs.ok) notes.keep(mergeEntries(notes.all(), theirs.value.value));
 *     if (theirs.ok && sameValue(theirs.value.value, notes.all())) return;
 *     const fitted = await copy.fit(notes.all());
 *     if (!fitted.ok || !still()) return;
 *     const written = await copy.write(fitted.value);
 *     if (!written.ok) notes.tell(written.code);
 *   },
 *   allowed: () => settings.sync,
 *   scope: () => account.id,
 *   wait: 5_000,
 *   period: 300_000,
 *   onError: (error) => console.warn(error),
 * });
 * passes.start();
 * await passes.request();
 * ```
 */
export function syncPasses(options: SyncPassesOptions): SyncPasses {
  const { pass, allowed, scope = () => 0, wait, period, onError } = options;
  const { schedule = systemSchedule } = options;
  checkDelay("wait", wait, 0);
  checkDelay("period", period, 1);
  let running: Promise<void> | undefined;
  let joined: Promise<void> | undefined;
  let cancelWait: (() => void) | undefined;
  let cancelPeriod: (() => void) | undefined;
  let stopped = false;

  async function attempt(): Promise<void> {
    const owner = scope();
    const still = () => !stopped && allowed() && scope() === owner;
    if (owner !== undefined && still()) await pass(still);
  }

  async function run(): Promise<void> {
    try {
      await attempt();
    } catch (error) {
      onError(error);
    } finally {
      // Kept while another pass is joined, so nothing slips in between the two.
      if (!joined) running = undefined;
    }
  }

  function begin(): Promise<void> {
    joined = undefined;
    // Known as running before any of the consumer's functions is called: each may request too.
    running = Promise.resolve().then(run);
    return running;
  }

  function request(): Promise<void> {
    if (!running) return begin();
    joined ??= running.then(begin, begin);
    return joined;
  }

  function periodically(): void {
    cancelPeriod = schedule(() => {
      periodically();
      void request();
    }, period);
  }

  return {
    start: () => {
      if (!stopped && !cancelPeriod) periodically();
    },
    changed: () => {
      if (stopped) return;
      cancelWait?.();
      cancelWait = schedule(() => {
        cancelWait = undefined;
        void request();
      }, wait);
    },
    request,
    stop: () => {
      stopped = true;
      cancelWait?.();
      cancelPeriod?.();
    },
  };
}
