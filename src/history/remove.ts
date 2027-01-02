import { succeed } from "../errors";
import { type Clock, type Data, type Outcome, systemClock } from "../index";
import { checkRange, clipRange, cutRange, overlaps, periodRange, type Range } from "./periods";
import { EMPTY, type HistoryRecord, type Segment, type Tombstone } from "./records";
import { runInBackend } from "./remote";
import { type HistoryDataset, listAccounts, mergeSegments } from "./segments";

export interface RemoveOptions {
  readonly account?: string;
  readonly range?: Range;
  readonly clock?: Clock;
}

const EVERYTHING: Range = { from: "0000-01-01", to: "9999-12-31" };

function cutSegment(segment: Segment, id: string, range: Range, at: number): Segment {
  const removedRange = clipRange(range, periodRange(id)) ?? range;
  const records: HistoryRecord[] = [];
  const tombstones: Tombstone[] = [...segment.tombstones];
  for (const record of segment.records) {
    if (!overlaps(periodRange(record.period), range)) {
      records.push(record);
      continue;
    }
    const { origin, metric, entity, kind } = record;
    const series = { origin, metric, ...(entity !== undefined && { entity }), kind };
    tombstones.push({ ...series, range: removedRange, at });
  }
  const coverage = segment.coverage.flatMap(({ origin, range: covered }) =>
    cutRange(covered, range).map((part) => ({ origin, range: part })),
  );
  return mergeSegments({ records, coverage, tombstones: [] }, { ...EMPTY, tombstones });
}

async function findTargets(data: Data, dataset: HistoryDataset, range: Range, account?: string) {
  const accounts = account ? succeed([account]) : await listAccounts(data, dataset);
  if (!accounts.ok) return accounts;
  const found: { account: string; id: string }[] = [];
  for (const one of accounts.value) {
    const ids = await data.listDocuments(dataset, { account: one });
    if (!ids.ok) return ids;
    for (const id of ids.value) {
      if (overlaps(periodRange(id), range)) found.push({ account: one, id });
    }
  }
  return succeed(found);
}

export async function removeLocally(
  data: Data,
  dataset: HistoryDataset,
  range: Range,
  at: number,
  account?: string,
): Promise<Outcome<number>> {
  const found = await findTargets(data, dataset, range, account);
  if (!found.ok) return found;
  const committed = await data.transaction((t) => {
    for (const place of found.value) {
      const next = (current?: Segment) => cutSegment(current ?? EMPTY, place.id, range, at);
      t.update(dataset, next, place);
    }
  });
  return committed.ok ? succeed(found.value.length) : committed;
}

export async function removeHistory(
  data: Data,
  dataset: HistoryDataset,
  options: RemoveOptions = {},
): Promise<Outcome<number>> {
  const range = options.range ? checkRange(options.range) : succeed(EVERYTHING);
  if (!range.ok) return range;
  const at = (options.clock ?? systemClock()).now();
  const args = {
    dataset: dataset.id,
    at,
    ...(options.range && { range: options.range }),
    ...(options.account && { account: options.account }),
  };
  return (
    runInBackend<number>(data, "data_history_remove", args, "changed") ??
    removeLocally(data, dataset, range.value, at, options.account)
  );
}

export interface IncomingSegment {
  readonly account: string;
  readonly id: string;
  readonly segment: Segment;
}

export interface MergeOptions {
  /** Bring back what the user removed. */
  readonly revive?: boolean;
}

export async function mergeHistory(
  data: Data,
  dataset: HistoryDataset,
  incoming: readonly IncomingSegment[],
  options: MergeOptions = {},
): Promise<Outcome> {
  const revive = options.revive ?? false;
  const args = { dataset: dataset.id, segments: incoming, revive };
  return (
    runInBackend(data, "data_history_merge", args) ??
    data.transaction((t) => {
      for (const { account, id, segment } of incoming) {
        const next = (current?: Segment) => mergeSegments(current, segment, revive);
        t.update(dataset, next, { account, id });
      }
    })
  );
}
