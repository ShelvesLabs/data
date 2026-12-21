import type { Data, Dataset, Outcome } from "../index";
import { succeed } from "./outcome";
import { joined, levelOf, overlaps, type Period, type Range, periodRange } from "./periods";
import {
  type Coverage,
  EMPTY,
  type HistoryRecord,
  identityOf,
  isSegment,
  ordered,
  type Segment,
  seriesOf,
  type Tombstone,
  unheld,
} from "./records";

/** A dataset of history segments, with the metrics read from one source. */
export interface HistoryDataset extends Dataset<Segment> {
  /** Metrics whose values on two origins are two readings of one figure: a query answers the later. */
  readonly observed: ReadonlySet<string>;
}

/** What a history dataset is declared with. */
export interface HistoryOptions {
  /** The dataset's id. */
  readonly id: string;
  /** The ids of the metrics whose values are readings of one figure. */
  readonly observed?: readonly string[];
  /** The most bytes the dataset may hold. */
  readonly quota?: number;
}

/** The document a period's records live in: the month for days and months, the year for years. */
export const segmentOf = (period: Period): string =>
  levelOf(period) === "year" ? period : period.slice(0, 7);

const covers = (tombstone: Tombstone, record: HistoryRecord) =>
  seriesOf(tombstone) === seriesOf(record) && overlaps(tombstone.range, periodRange(record.period));

/** Whether a tombstone left by the user's removal covers a record. */
export const removed = (tombstones: readonly Tombstone[], record: HistoryRecord) =>
  tombstones.some((tombstone) => covers(tombstone, record));

const higher = (a: HistoryRecord, b: HistoryRecord) => (b.revision > a.revision ? b : a);

function mergedRecords(current: Segment, incoming: Segment, revive: boolean) {
  const kept = new Map(current.records.map((record) => [identityOf(record), record]));
  const wanted = incoming.records.filter(
    (record) => revive || !removed(current.tombstones, record),
  );
  for (const record of wanted) {
    const own = kept.get(identityOf(record));
    kept.set(identityOf(record), own ? higher(own, record) : record);
  }
  return [...kept.values()];
}

const textOf = (value: unknown) => JSON.stringify(value);

/** Each origin's spans joined where they overlap or touch, in one stored order. */
export function mergedCoverage(a: readonly Coverage[], b: readonly Coverage[]): Coverage[] {
  const origins = new Map<string, { origin: Coverage["origin"]; ranges: Range[] }>();
  for (const span of [...a, ...b]) {
    const key = textOf(span.origin);
    const found = origins.get(key) ?? { origin: span.origin, ranges: [] };
    found.ranges.push(span.range);
    origins.set(key, found);
  }
  return [...origins.entries()]
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .flatMap(([, { origin, ranges }]) => joined(ranges).map((range) => ({ origin, range })));
}

const spanOf = ({ at: _, ...span }: Tombstone) => textOf(span);

/** One tombstone per series and range, the latest removal kept, in one stored order. */
export function mergedTombstones(a: readonly Tombstone[], b: readonly Tombstone[]): Tombstone[] {
  const all = new Map<string, Tombstone>();
  for (const tombstone of [...a, ...b]) {
    const span = spanOf(tombstone);
    const own = all.get(span);
    if (!own || tombstone.at > own.at) all.set(span, tombstone);
  }
  const keyed = [...all.values()].map((tombstone) => [textOf(tombstone), tombstone] as const);
  return keyed.sort(([x], [y]) => (x < y ? -1 : 1)).map(([, tombstone]) => tombstone);
}

/**
 * Joins two segments of one period: new identities added, the higher revision kept, nothing a
 * tombstone covers brought back, and no detail a consolidated record already counts.
 */
export function mergeSegments(
  current: Segment | undefined,
  incoming: Segment,
  revive = false,
): Segment {
  const base = current ?? EMPTY;
  return {
    records: ordered(unheld(mergedRecords(base, incoming, revive))),
    coverage: mergedCoverage(base.coverage, incoming.coverage),
    tombstones: mergedTombstones(base.tombstones, incoming.tombstones),
  };
}

/** A history dataset: account-scoped, essential, in the backup's `history` folder. */
export function historyDataset(options: HistoryOptions): HistoryDataset {
  return {
    id: options.id,
    version: 1,
    scope: "account",
    durability: "essential",
    section: "history",
    validate: isSegment,
    reconcile: {
      merge: (current, incoming) => mergeSegments(current, incoming),
      replace: (_, incoming) => incoming,
    },
    observed: new Set(options.observed ?? []),
    ...(options.quota !== undefined && { quota: options.quota }),
  };
}

/** The accounts a history dataset holds segments for. */
export async function accountsOf(data: Data, dataset: HistoryDataset): Promise<Outcome<string[]>> {
  const keys = await data.store.list();
  if (!keys.ok) return keys;
  const prefix = `${dataset.id}:`;
  const own = keys.value.filter((key) => key.startsWith(prefix));
  return succeed([...new Set(own.map((key) => key.split(":")[1] ?? ""))]);
}

/** The segments among `ids` that exist, with their ids. */
export async function readSegments(
  data: Data,
  dataset: HistoryDataset,
  account: string,
  ids: readonly string[],
): Promise<Outcome<[string, Segment][]>> {
  const found: [string, Segment][] = [];
  for (const id of ids) {
    const read = await data.readDocument(dataset, { account, id });
    if (!read.ok) return read;
    if (read.value) found.push([id, read.value.value]);
  }
  return succeed(found);
}
