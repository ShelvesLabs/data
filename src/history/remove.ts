import { type Clock, type Data, type Outcome, systemClock } from "../index";
import { succeed } from "./outcome";
import { checkedRange, clipped, overlaps, type Range, periodRange, without } from "./periods";
import { EMPTY, type HistoryRecord, type Segment, type Tombstone } from "./records";
import { inBackend } from "./remote";
import { accountsOf, type HistoryDataset, mergeSegments } from "./segments";

/** What to remove: a range, an account, or with neither the whole dataset. */
export interface RemoveOptions {
  /** Every account when left out. */
  readonly account?: string;
  /** Every period when left out. */
  readonly range?: Range;
  /** The clock that says what now is; the system's when left out. */
  readonly clock?: Clock;
}

const EVERYTHING: Range = { from: "0000-01-01", to: "9999-12-31" };

function tombstoneOf(record: HistoryRecord, range: Range, at: number): Tombstone {
  const { origin, metric, entity, kind } = record;
  return { origin, metric, ...(entity !== undefined && { entity }), kind, range, at };
}

/** A segment without what falls in a range, with a tombstone per removed series. */
export function cutSegment(segment: Segment, id: string, range: Range, at: number): Segment {
  const span = clipped(range, periodRange(id)) ?? range;
  const hit = (record: HistoryRecord) => overlaps(periodRange(record.period), range);
  const gone = segment.records.filter(hit);
  const tombstones = gone.map((record) => tombstoneOf(record, span, at));
  const coverage = segment.coverage.flatMap((item) =>
    without(item.range, range).map((part) => ({ origin: item.origin, range: part })),
  );
  const cut = {
    records: segment.records.filter((record) => !hit(record)),
    coverage,
    tombstones: [],
  };
  return mergeSegments(cut, { ...EMPTY, tombstones: [...segment.tombstones, ...tombstones] });
}

async function idsIn(data: Data, dataset: HistoryDataset, account: string, range: Range) {
  const ids = await data.listDocuments(dataset, { account });
  if (!ids.ok) return ids;
  return succeed(ids.value.filter((id) => overlaps(periodRange(id), range)));
}

async function targets(data: Data, dataset: HistoryDataset, range: Range, account?: string) {
  const accounts = account ? succeed([account]) : await accountsOf(data, dataset);
  if (!accounts.ok) return accounts;
  const found: [string, string][] = [];
  for (const one of accounts.value) {
    const ids = await idsIn(data, dataset, one, range);
    if (!ids.ok) return ids;
    found.push(...ids.value.map((id): [string, string] => [one, id]));
  }
  return succeed(found);
}

/** Removes what falls in a range, at an instant, as {@link removeHistory} does. */
export async function removeIn(
  data: Data,
  dataset: HistoryDataset,
  range: Range,
  at: number,
  account?: string,
): Promise<Outcome<number>> {
  const found = await targets(data, dataset, range, account);
  if (!found.ok) return found;
  const committed = await data.transaction((t) => {
    for (const [one, id] of found.value) {
      const next = (current?: Segment) => cutSegment(current ?? EMPTY, id, range, at);
      t.update(dataset, next, { account: one, id });
    }
  });
  return committed.ok ? succeed(found.value.length) : committed;
}

const scopeOf = (options: RemoveOptions, range: Range) => ({
  ...(options.range && { range }),
  ...(options.account && { account: options.account }),
});

/**
 * Removes the records, consolidations and coverage in scope, in one transaction, and leaves a
 * tombstone per removed series and range so a merge does not bring them back. Answers how many
 * segments it changed.
 */
export async function removeHistory(
  data: Data,
  dataset: HistoryDataset,
  options: RemoveOptions = {},
): Promise<Outcome<number>> {
  const range = options.range ? checkedRange(options.range) : succeed(EVERYTHING);
  if (!range.ok) return range;
  const at = (options.clock ?? systemClock()).now();
  const args = { dataset: dataset.id, at, ...scopeOf(options, range.value) };
  return (
    inBackend<number>(data, "data_history_remove", args, "changed") ??
    removeIn(data, dataset, range.value, at, options.account)
  );
}

/** One segment of a file to merge, where it goes. */
export interface IncomingSegment {
  /** The account the segment belongs to. */
  readonly account: string;
  /** The segment's id: its month `YYYY-MM` or year `YYYY`. */
  readonly id: string;
  /** The segment's records, coverage and tombstones. */
  readonly segment: Segment;
}

/** Whether a merge brings back what the user removed. */
export interface MergeOptions {
  /** True to bring back what a tombstone covers. */
  readonly revive?: boolean;
}

/**
 * Merges segments into the dataset in one transaction: new records added, the higher revision
 * kept, and what a tombstone covers left out unless `revive` is set. Merging the same segments
 * again changes nothing.
 */
export async function mergeHistory(
  data: Data,
  dataset: HistoryDataset,
  incoming: readonly IncomingSegment[],
  options: MergeOptions = {},
): Promise<Outcome> {
  const revive = options.revive ?? false;
  const args = { dataset: dataset.id, segments: incoming, revive };
  return (
    inBackend(data, "data_history_merge", args) ??
    data.transaction((t) => {
      for (const { account, id, segment } of incoming) {
        const next = (current?: Segment) => mergeSegments(current, segment, revive);
        t.update(dataset, next, { account, id });
      }
    })
  );
}
