import type { Failure } from "../index";
import { fail } from "./outcome";
import { isPeriod, levelOf, type Period, type Range } from "./periods";

/** How two values of one record join: counts and sums add, max and min keep their extreme, last keeps the later, a set joins its members. */
export type Kind = "count" | "sum" | "max" | "min" | "last" | "set";

/** A number, or the members of a `set`. */
export type Value = number | readonly string[];

/** One writer: a device, and the epoch it raises when it starts again from a restored or imported state. */
export interface Origin {
  /** The device's id. */
  readonly device: string;
  /** Rises when the device starts again from a restored or imported state. */
  readonly epoch: number;
}

/** One value of one metric for one entity over one period, as one origin wrote it. */
export interface HistoryRecord {
  /** The writer of the record. */
  readonly origin: Origin;
  /** The day, month or year the value is for. */
  readonly period: Period;
  /** The metric's id. */
  readonly metric: string;
  /** The entity the value is about, for a metric kept per entity. */
  readonly entity?: string;
  /** How the value joins another of the same record. */
  readonly kind: Kind;
  /** The value for the period. */
  readonly value: Value;
  /** Rises when the same writer writes the record again, so the higher revision wins in a
   *  merge. */
  readonly revision: number;
  /** The instant, in UTC milliseconds, of its last write. */
  readonly at: number;
  /**
   * On a monthly or yearly record, the days or months it holds; the whole period when left out.
   * A finer record of one of them is already counted here.
   */
  readonly folded?: readonly Period[];
}

/** What was removed on purpose: one identity, without its period, over a range, and when. */
export interface Tombstone {
  /** The writer whose records were removed. */
  readonly origin: Origin;
  /** The metric's id. */
  readonly metric: string;
  /** The entity, for a metric kept per entity. */
  readonly entity?: string;
  /** How the removed records join. */
  readonly kind: Kind;
  /** The days removed. */
  readonly range: Range;
  /** When the user removed them, in UTC milliseconds. */
  readonly at: number;
}

/** A span of days in which an origin was collecting. */
export interface Coverage {
  /** The origin that was collecting. */
  readonly origin: Origin;
  /** The days it was collecting. */
  readonly range: Range;
}

/** One stored document of a history dataset: a month's records, or a year's. */
export interface Segment {
  /** The records the segment holds. */
  readonly records: readonly HistoryRecord[];
  /** The spans in which each origin was collecting. */
  readonly coverage: readonly Coverage[];
  /** What the user removed from the segment, kept so a merge does not bring it back. */
  readonly tombstones: readonly Tombstone[];
}

export const EMPTY: Segment = { records: [], coverage: [], tombstones: [] };

type Identified = Pick<HistoryRecord, "origin" | "metric" | "entity" | "kind">;

/** The identity of a record without its period: who wrote what about which entity. */
export const seriesOf = (record: Identified): string =>
  JSON.stringify([
    record.origin.device,
    record.origin.epoch,
    record.metric,
    record.entity ?? "",
    record.kind,
  ]);

/** A record's identity: everything but its value and revision. */
export const identityOf = (record: Identified & { readonly period: Period }): string =>
  `${seriesOf(record)}${record.period}`;

const isNumber = (value: Value): value is number =>
  typeof value === "number" && Number.isFinite(value);

const fits: Record<Kind, (value: Value) => boolean> = {
  count: (value) => isNumber(value) && Number.isInteger(value) && value >= 0,
  sum: isNumber,
  max: isNumber,
  min: isNumber,
  last: isNumber,
  set: (value) => Array.isArray(value) && value.every((member) => typeof member === "string"),
};

/** Why a value does not fit its kind or its period is not one, if so. */
export function recordError(
  record: Pick<HistoryRecord, "kind" | "value" | "period">,
): Failure | undefined {
  if (!isPeriod(record.period)) return fail("bad-period", { period: record.period });
  const fit = fits[record.kind] as ((value: Value) => boolean) | undefined;
  return fit?.(record.value) ? undefined : fail("bad-value", { kind: record.kind });
}

/** The later of two writes: by time, then by revision. */
export const later = <T extends Pick<HistoryRecord, "at" | "revision">>(a: T, b: T): T =>
  b.at > a.at || (b.at === a.at && b.revision > a.revision) ? b : a;

const members = (a: Value, b: Value) =>
  [...new Set([...(a as string[]), ...(b as string[])])].sort();

const joins: Record<Exclude<Kind, "last">, (a: Value, b: Value) => Value> = {
  count: (a, b) => (a as number) + (b as number),
  sum: (a, b) => (a as number) + (b as number),
  max: (a, b) => Math.max(a as number, b as number),
  min: (a, b) => Math.min(a as number, b as number),
  set: members,
};

/** Two values of one kind joined; for `last`, the later write's. */
export function join<T extends Pick<HistoryRecord, "kind" | "value" | "at" | "revision">>(
  a: T,
  b: T,
): Value {
  return a.kind === "last" ? later(a, b).value : joins[a.kind](a.value, b.value);
}

const isObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null;

const isRecordShape = (raw: unknown): raw is HistoryRecord =>
  isObject(raw) &&
  isObject(raw.origin) &&
  typeof raw.metric === "string" &&
  typeof raw.period === "string" &&
  Number.isInteger(raw.revision) &&
  typeof raw.at === "number";

const fitsShape = (raw: unknown) => isRecordShape(raw) && recordError(raw) === undefined;

/** Whether a stored value is a segment whose records all fit. */
export const isSegment = (raw: unknown): raw is Segment =>
  isObject(raw) &&
  Array.isArray(raw.records) &&
  raw.records.every(fitsShape) &&
  Array.isArray(raw.coverage) &&
  Array.isArray(raw.tombstones);

const byIdentity = (a: HistoryRecord, b: HistoryRecord) => (identityOf(a) < identityOf(b) ? -1 : 1);

/** Records in one stored order, so equal segments are equal text. */
export const ordered = (records: readonly HistoryRecord[]) => [...records].sort(byIdentity);

/** The part of a finer period a consolidated one counts in: a day of a month, a month of a year. */
export const unitIn = (consolidated: Period, period: Period): Period =>
  levelOf(consolidated) === "month" ? period : period.slice(0, 7);

/** Whether a consolidated record already counts a finer record of its series. */
export function holds(consolidated: HistoryRecord, record: HistoryRecord): boolean {
  const within = record.period.startsWith(`${consolidated.period}-`);
  if (!within || seriesOf(consolidated) !== seriesOf(record)) return false;
  return consolidated.folded?.includes(unitIn(consolidated.period, record.period)) ?? true;
}

/** The records no consolidated record among them already counts. */
export function unheld(records: readonly HistoryRecord[]): HistoryRecord[] {
  const consolidated = records.filter((record) => levelOf(record.period) !== "day");
  return records.filter((record) => !consolidated.some((other) => holds(other, record)));
}

/** Several values of one series joined by their kind, with the latest time and revision. */
export function joinAll(records: readonly [HistoryRecord, ...HistoryRecord[]]): HistoryRecord {
  const [first, ...rest] = records;
  return rest.reduce(
    (sum, record) => ({
      ...record,
      value: join(sum, record),
      at: Math.max(sum.at, record.at),
      revision: Math.max(sum.revision, record.revision),
    }),
    first,
  );
}
