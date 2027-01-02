import { fail, succeed } from "../errors";
import type { Clock, Outcome } from "../index";

/** `YYYY-MM-DD`, `YYYY-MM` or `YYYY`. */
export type Period = string;

/** Days as `YYYY-MM-DD`; `to` is exclusive. */
export interface Range {
  readonly from: string;
  readonly to: string;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SHAPE = /^\d{4}(-\d{2}(-\d{2})?)?$/;

const toDayText = (index: number) => new Date(index * DAY).toISOString().slice(0, 10);

export const localDay = (clock: Clock, at: number): string =>
  new Date(at + clock.offsetMinutes(at) * MINUTE).toISOString().slice(0, 10);

function toDayIndex(day: string): number {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return Date.UTC(year, month - 1, date) / DAY;
}

export function isPeriod(period: string): boolean {
  if (!SHAPE.test(period)) return false;
  const day = `${period}-01-01`.slice(0, 10);
  return toDayText(toDayIndex(day)) === day;
}

export const getLevel = (period: Period): "day" | "month" | "year" =>
  period.length === 10 ? "day" : period.length === 7 ? "month" : "year";

export function periodRange(period: Period): Range {
  const from = `${period}-01-01`.slice(0, 10);
  const [year = 0, month = 1] = from.split("-").map(Number);
  const level = getLevel(period);
  if (level === "day") return { from, to: toDayText(toDayIndex(from) + 1) };
  if (level === "month") return { from, to: toDayText(Date.UTC(year, month, 1) / DAY) };
  return { from, to: `${year + 1}-01-01` };
}

export const isInside = (inner: Range, outer: Range) =>
  inner.from >= outer.from && inner.to <= outer.to;

export const overlaps = (a: Range, b: Range) => a.from < b.to && b.from < a.to;

export function checkRange(range: Range): Outcome<Range> {
  const days = [range.from, range.to].every((end) => end.length === 10 && isPeriod(end));
  if (!days) return fail("bad-period", { from: range.from, to: range.to });
  return range.from < range.to ? succeed(range) : fail("bad-range", { ...range });
}

export function listMonths(range: Range): string[] {
  const months: string[] = [];
  for (
    let month = range.from.slice(0, 7);
    month < range.to;
    month = periodRange(month).to.slice(0, 7)
  )
    months.push(month);
  return months;
}

export function listYears(range: Range): string[] {
  const years: string[] = [];
  for (let year = Number(range.from.slice(0, 4)); `${year}-01-01` < range.to; year++)
    years.push(String(year));
  return years;
}

export function joinRanges(ranges: readonly Range[]): Range[] {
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

export function clipRange(range: Range, to: Range): Range | undefined {
  const part = { from: max(range.from, to.from), to: min(range.to, to.to) };
  return part.from < part.to ? part : undefined;
}

export function cutRange(range: Range, cut: Range): Range[] {
  if (!overlaps(range, cut)) return [range];
  const left = { from: range.from, to: cut.from };
  const right = { from: cut.to, to: range.to };
  return [left, right].filter((part) => part.from < part.to);
}
