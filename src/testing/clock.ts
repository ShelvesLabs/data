import type { Clock } from "../ports";

/** A clock that moves only when the test moves it. */
export interface ManualClock extends Clock {
  /** Moves the clock to an instant, in milliseconds since the epoch. */
  set(at: number): void;
  /** Moves the clock forward. */
  advance(milliseconds: number): void;
}

/** Where a {@link manualClock} starts and the zone it reports. */
export interface ManualClockOptions {
  /** The start, in milliseconds since the epoch; 0 when left out. */
  readonly at?: number;
  /** The IANA name the clock reports; none when left out. */
  readonly timeZone?: string;
  /** Minutes to add to UTC, a fixed number or one per instant; 0 when left out. */
  readonly offsetMinutes?: number | ((at: number) => number);
}

/** A {@link ManualClock}. */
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
