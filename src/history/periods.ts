// Local days, months and years as text, and the half-open ranges between days.
import type { Clock, Outcome } from "../index";
import { fail, succeed } from "./outcome";

/** A local day `YYYY-MM-DD`, month `YYYY-MM` or year `YYYY`. */
export type Period = string;

/** From the first day, inclusive, to the last, exclusive, both `YYYY-MM-DD`. */
export interface Range {
  /** The first day, included. */
  readonly from: string;
  /** The day after the last. */
  readonly to: string;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SHAPE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

const dayText = (index: number) => new Date(index * DAY).toISOString().slice(0, 10);

/** The day an instant falls on, in the clock's zone at that instant. */
export const localDay = (clock: Clock, at: number): string =>
  new Date(at + clock.offsetMinutes(at) * MINUTE).toISOString().slice(0, 10);

/** Days since the epoch of a `YYYY-MM-DD`. */
export function dayIndex(day: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return Date.UTC(year, month - 1, date) / DAY;
}

/** Whether a period is a real day, month or year. */
export function isPeriod(period: string): boolean {
  if (!SHAPE.test(period)) return false;
  const day = `${period}-01-01`.slice(0, 10);
  return dayText(dayIndex(day)) === day;
}

export const levelOf = (period: Period): "day" | "month" | "year" =>
  period.length === 10 ? "day" : period.length === 7 ? "month" : "year";

/** The days a period covers, as a range. */
export function periodRange(period: Period): Range {
  const from = `${period}-01-01`.slice(0, 10);
  const [year = 0, month = 1] = from.split("-").map(Number);
  const level = levelOf(period);
  if (level === "day") return { from, to: dayText(dayIndex(from) + 1) };
  if (level === "month") return { from, to: dayText(Date.UTC(year, month, 1) / DAY) };
  return { from, to: `${year + 1}-01-01` };
}

export const inside = (inner: Range, outer: Range) =>
  inner.from >= outer.from && inner.to <= outer.to;

export const overlaps = (a: Range, b: Range) => a.from < b.to && b.from < a.to;

/** The range when both ends are days and it is not empty. */
export function checkedRange(range: Range): Outcome<Range> {
  const days = [range.from, range.to].every((end) => end.length === 10 && isPeriod(end));
  if (!days) return fail("bad-period", { from: range.from, to: range.to });
  return range.from < range.to ? succeed(range) : fail("bad-range", { ...range });
}

/** The months a range touches, in order. */
export function monthsOf(range: Range): string[] {
  const months: string[] = [];
  for (
    let month = range.from.slice(0, 7);
    month < range.to;
    month = periodRange(month).to.slice(0, 7)
  )
    months.push(month);
  return months;
}

/** The years a range touches, in order. */
export function yearsOf(range: Range): string[] {
  const years: string[] = [];
  for (let year = Number(range.from.slice(0, 4)); `${year}-01-01` < range.to; year++)
    years.push(String(year));
  return years;
}

/** Joins overlapping or touching ranges, in order. */
export function joined(ranges: readonly Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => (a.from < b.from ? -1 : 1));
  const out: Range[] = [];
  for (const range of sorted) {
    const last = out.at(-1);
    if (last && range.from <= last.to)
      out[out.length - 1] = { from: last.from, to: max(last.to, range.to) };
    else out.push(range);
  }
  return out;
}

const max = (a: string, b: string) => (a > b ? a : b);
const min = (a: string, b: string) => (a < b ? a : b);

/** The part of a range inside another, if any. */
export function clipped(range: Range, to: Range): Range | undefined {
  const part = { from: max(range.from, to.from), to: min(range.to, to.to) };
  return part.from < part.to ? part : undefined;
}

/** What is left of a range once another is taken out. */
export function without(range: Range, cut: Range): Range[] {
  if (!overlaps(range, cut)) return [range];
  const left = { from: range.from, to: cut.from };
  const right = { from: cut.to, to: range.to };
  return [left, right].filter((part) => part.from < part.to);
}
