import type { Clock, Random, Schedule } from "./ports";

export function systemClock(): Clock {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    now: () => Date.now(),
    offsetMinutes: (at) => -new Date(at).getTimezoneOffset(),
    ...(timeZone ? { timeZone } : {}),
  };
}

const FIELDS = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
} as const;

function readOffset(format: Intl.DateTimeFormat, at: number): number {
  const parts = format.formatToParts(at);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
  const minute = Math.floor(at / 60_000) * 60_000;
  const local = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
  );
  return Math.round((local - minute) / 60_000);
}

export function zoneClock(timeZone: string): Clock {
  const format = new Intl.DateTimeFormat("en-US", { ...FIELDS, timeZone });
  return {
    now: () => Date.now(),
    timeZone: format.resolvedOptions().timeZone,
    offsetMinutes: (at) => readOffset(format, at),
  };
}

interface Crypto {
  getRandomValues(bytes: Uint8Array): Uint8Array;
}

export function systemRandom(): Random {
  const { crypto } = globalThis as unknown as { crypto: Crypto };
  return (size) => crypto.getRandomValues(new Uint8Array(size));
}

// Platform timers fire at once past this delay.
export const MAX_TIMER_DELAY = 2 ** 31 - 1;

interface Timers {
  setTimeout(run: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}

const timers = globalThis as unknown as Timers;

export const systemSchedule: Schedule = (run, delay) => {
  const handle = timers.setTimeout(run, delay);
  return () => timers.clearTimeout(handle);
};
