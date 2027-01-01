import type { Clock } from "../ports";

export interface ManualClock extends Clock {
  set(at: number): void;
  advance(milliseconds: number): void;
}

export interface ManualClockOptions {
  readonly at?: number;
  readonly timeZone?: string;
  readonly offsetMinutes?: number | ((at: number) => number);
}

export function manualClock(options: ManualClockOptions = {}): ManualClock {
  let now = options.at ?? 0;
  const offset = options.offsetMinutes ?? 0;
  return {
    now: () => now,
    offsetMinutes: (at) => (typeof offset === "number" ? offset : offset(at)),
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    set: (at) => {
      now = at;
    },
    advance: (milliseconds) => {
      now += milliseconds;
    },
  };
}
