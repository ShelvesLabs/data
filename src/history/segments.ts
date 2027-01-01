import { succeed } from "../errors";
import type { Data, Dataset, Outcome } from "../index";
import { getLevel, joinRanges, overlaps, type Period, periodRange, type Range } from "./periods";
import {
  type Coverage,
  dropFolded,
  EMPTY,
  getRecordKey,
  getSeriesKey,
  type HistoryRecord,
  isSegment,
  type Segment,
  sortRecords,
  type Tombstone,
} from "./records";

export interface HistoryDataset extends Dataset<Segment> {
  readonly observed: ReadonlySet<string>;
}

export interface HistoryOptions {
  readonly id: string;
  readonly observed?: readonly string[];
  readonly quota?: number;
}

export const getSegmentId = (period: Period): string =>
  getLevel(period) === "year" ? period : period.slice(0, 7);

const isRemoved = (tombstones: readonly Tombstone[], record: HistoryRecord) =>
  tombstones.some(
    (tombstone) =>
      getSeriesKey(tombstone) === getSeriesKey(record) &&
      overlaps(tombstone.range, periodRange(record.period)),
  );

function mergeRecords(current: Segment, incoming: Segment, revive: boolean) {
  const merged = new Map(current.records.map((record) => [getRecordKey(record), record]));
  for (const record of incoming.records) {
    if (!revive && isRemoved(current.tombstones, record)) continue;
    const key = getRecordKey(record);
    const own = merged.get(key);
    if (!own || record.revision > own.revision) merged.set(key, record);
  }
  return [...merged.values()];
}

// Sorted by their text, so the same content always gives the same segment.
const sortByKey = <T>(items: ReadonlyMap<string, T>): T[] =>
  [...items].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, item]) => item);

export function mergeCoverage(a: readonly Coverage[], b: readonly Coverage[]): Coverage[] {
  const origins = new Map<string, { origin: Coverage["origin"]; ranges: Range[] }>();
  for (const { origin, range } of [...a, ...b]) {
    const key = JSON.stringify(origin);
    const found = origins.get(key) ?? { origin, ranges: [] };
    found.ranges.push(range);
    origins.set(key, found);
  }
  return sortByKey(origins).flatMap(({ origin, ranges }) =>
    joinRanges(ranges).map((range) => ({ origin, range })),
  );
}

export function mergeTombstones(a: readonly Tombstone[], b: readonly Tombstone[]): Tombstone[] {
  const latest = new Map<string, Tombstone>();
  for (const tombstone of [...a, ...b]) {
    const { at, ...rest } = tombstone;
    const key = JSON.stringify(rest);
    const own = latest.get(key);
    if (!own || at > own.at) latest.set(key, tombstone);
  }
  const byText = [...latest.values()].map((item) => [JSON.stringify(item), item] as const);
  return sortByKey(new Map(byText));
}

export function mergeSegments(
  current: Segment | undefined,
  incoming: Segment,
  revive = false,
): Segment {
  const base = current ?? EMPTY;
  return {
    records: sortRecords(dropFolded(mergeRecords(base, incoming, revive))),
    coverage: mergeCoverage(base.coverage, incoming.coverage),
    tombstones: mergeTombstones(base.tombstones, incoming.tombstones),
  };
}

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

export async function listAccounts(
  data: Data,
  dataset: HistoryDataset,
): Promise<Outcome<string[]>> {
  const keys = await data.store.list();
  if (!keys.ok) return keys;
  const prefix = `${dataset.id}:`;
  const own = keys.value.filter((key) => key.startsWith(prefix));
  return succeed([...new Set(own.map((key) => key.split(":")[1] ?? ""))]);
}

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
