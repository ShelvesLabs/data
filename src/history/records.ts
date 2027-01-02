import { fail } from "../errors";
import type { Failure } from "../index";
import { getLevel, isPeriod, type Period, periodRange, type Range } from "./periods";

export type Kind = "count" | "sum" | "max" | "min" | "last" | "set";

export type Value = number | readonly string[];

export interface Origin {
  readonly device: string;
  /** Raise it when the device starts again from a restored or imported state. */
  readonly epoch: number;
}

export interface HistoryRecord {
  readonly origin: Origin;
  readonly period: Period;
  readonly metric: string;
  readonly entity?: string;
  readonly kind: Kind;
  readonly value: Value;
  readonly revision: number;
  readonly at: number;
  /** The days or months a monthly or yearly record counts; all of them when left out. */
  readonly folded?: readonly Period[];
}

export interface Tombstone {
  readonly origin: Origin;
  readonly metric: string;
  readonly entity?: string;
  readonly kind: Kind;
  readonly range: Range;
  readonly at: number;
}

export interface Coverage {
  readonly origin: Origin;
  readonly range: Range;
}

export interface Segment {
  readonly records: readonly HistoryRecord[];
  readonly coverage: readonly Coverage[];
  readonly tombstones: readonly Tombstone[];
}

export const EMPTY: Segment = { records: [], coverage: [], tombstones: [] };

type Identified = Pick<HistoryRecord, "origin" | "metric" | "entity" | "kind">;

export const getSeriesKey = (record: Identified): string =>
  JSON.stringify([
    record.origin.device,
    record.origin.epoch,
    record.metric,
    record.entity ?? "",
    record.kind,
  ]);

export const getRecordKey = (record: Identified & { readonly period: Period }): string =>
  `${getSeriesKey(record)}${record.period}`;

const isNumber = (value: Value): value is number =>
  typeof value === "number" && Number.isFinite(value);

const FITS_KIND: Record<Kind, (value: Value) => boolean> = {
  count: (value) => isNumber(value) && Number.isInteger(value) && value >= 0,
  sum: isNumber,
  max: isNumber,
  min: isNumber,
  last: isNumber,
  set: (value) => Array.isArray(value) && value.every((member) => typeof member === "string"),
};

export function checkRecord(
  record: Pick<HistoryRecord, "kind" | "value" | "period">,
): Failure | undefined {
  if (!isPeriod(record.period)) return fail("bad-period", { period: record.period });
  const fit = FITS_KIND[record.kind] as ((value: Value) => boolean) | undefined;
  return fit?.(record.value) ? undefined : fail("bad-value", { kind: record.kind });
}

export const pickLater = <T extends Pick<HistoryRecord, "at" | "revision">>(a: T, b: T): T =>
  b.at > a.at || (b.at === a.at && b.revision > a.revision) ? b : a;

const JOIN_BY_KIND: Record<Exclude<Kind, "last">, (a: Value, b: Value) => Value> = {
  count: (a, b) => (a as number) + (b as number),
  sum: (a, b) => (a as number) + (b as number),
  max: (a, b) => Math.max(a as number, b as number),
  min: (a, b) => Math.min(a as number, b as number),
  set: (a, b) => [...new Set([...(a as string[]), ...(b as string[])])].sort(),
};

export function joinValues<T extends Pick<HistoryRecord, "kind" | "value" | "at" | "revision">>(
  a: T,
  b: T,
): Value {
  return a.kind === "last" ? pickLater(a, b).value : JOIN_BY_KIND[a.kind](a.value, b.value);
}

const isObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null;

const isRecord = (raw: unknown): raw is HistoryRecord =>
  isObject(raw) &&
  isObject(raw.origin) &&
  typeof raw.metric === "string" &&
  typeof raw.period === "string" &&
  Number.isInteger(raw.revision) &&
  typeof raw.at === "number";

export const isSegment = (raw: unknown): raw is Segment =>
  isObject(raw) &&
  Array.isArray(raw.records) &&
  raw.records.every((record) => isRecord(record) && checkRecord(record) === undefined) &&
  Array.isArray(raw.coverage) &&
  Array.isArray(raw.tombstones);

export const sortRecords = (records: readonly HistoryRecord[]) =>
  [...records].sort((a, b) => (getRecordKey(a) < getRecordKey(b) ? -1 : 1));

export const getFoldedUnit = (consolidated: Period, period: Period): Period =>
  getLevel(consolidated) === "month" ? period : period.slice(0, 7);

export function hasFolded(consolidated: HistoryRecord, record: HistoryRecord): boolean {
  const within = record.period.startsWith(`${consolidated.period}-`);
  if (!within || getSeriesKey(consolidated) !== getSeriesKey(record)) return false;
  return consolidated.folded?.includes(getFoldedUnit(consolidated.period, record.period)) ?? true;
}

export function listCountedRanges({ period, folded = [] }: HistoryRecord): Range[] {
  const isNamed = folded.length > 0 && folded.every(isPeriod);
  return (isNamed ? folded : [period]).map(periodRange);
}

export function dropFolded(records: readonly HistoryRecord[]): HistoryRecord[] {
  const consolidated = records.filter((record) => getLevel(record.period) !== "day");
  return records.filter((record) => !consolidated.some((other) => hasFolded(other, record)));
}

export function joinRecords(records: readonly [HistoryRecord, ...HistoryRecord[]]): HistoryRecord {
  const [first, ...rest] = records;
  return rest.reduce(
    (sum, record) => ({
      ...record,
      value: joinValues(sum, record),
      at: Math.max(sum.at, record.at),
      revision: Math.max(sum.revision, record.revision),
    }),
    first,
  );
}
