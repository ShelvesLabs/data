import { DataError } from "../errors";
import type { Schedule } from "../ports";
import { MAX_TIMER_DELAY, systemSchedule } from "../system";

export interface SyncPassesOptions {
  /** Ask `still` before each effect: it turns false when the pass may not go on. */
  readonly pass: (still: () => boolean) => Promise<void>;
  readonly allowed: () => boolean;
  /** Whose state the pass works on; no pass begins while it is `undefined`. */
  readonly scope?: () => string | number | undefined;
  readonly wait: number;
  readonly period: number;
  readonly onError: (error: unknown) => void;
  readonly schedule?: Schedule;
}

export interface SyncPasses {
  start(): void;
  changed(): void;
  /** Never await it inside a pass: it waits for that pass to end. */
  request(): Promise<void>;
  stop(): void;
}

function checkDelay(limit: "wait" | "period", delay: number, least: number): void {
  if (!(delay >= least && delay <= MAX_TIMER_DELAY)) throw new DataError("bad-value", { limit });
}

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
    // Set before any of the consumer's functions runs: each may request too.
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
