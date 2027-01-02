import { succeed } from "../errors";
import type { Data, Outcome } from "../index";
import {
  checkRange,
  clipRange,
  cutRange,
  isInside,
  joinRanges,
  listMonths,
  listYears,
  overlaps,
  periodRange,
  type Range,
} from "./periods";
import {
  dropFolded,
  type HistoryRecord,
  joinRecords,
  listCountedRanges,
  pickLater,
  type Value,
} from "./records";
import { runInBackend } from "./remote";
import { type HistoryDataset, readSegments } from "./segments";

export interface RangeQuery {
  readonly account?: string;
  readonly range: Range;
  readonly metrics: readonly string[];
  readonly entities?: readonly string[];
}

export type Status = "known" | "partial" | "unknown";

export interface HistoryResult {
  readonly metric: string;
  readonly entity?: string;
  readonly value?: Value;
  readonly covered: readonly Range[];
  readonly status: Status;
}

function splitByRange(records: readonly HistoryRecord[], range: Range) {
  const within: HistoryRecord[] = [];
  const cut: HistoryRecord[] = [];
  for (const record of records) {
    const counted = listCountedRanges(record);
    if (counted.every((days) => isInside(days, range))) within.push(record);
    else if (counted.some((days) => overlaps(days, range))) cut.push(record);
  }
  return { within, cut };
}

function groupByEntity(records: readonly HistoryRecord[]) {
  const groups = new Map<string, HistoryRecord[]>();
  for (const record of records) {
    const group = groups.get(record.entity ?? "");
    if (group) group.push(record);
    else groups.set(record.entity ?? "", [record]);
  }
  return groups;
}

function keepLatestPerPeriod(records: readonly HistoryRecord[]): HistoryRecord[] {
  const byPeriod = new Map<string, HistoryRecord>();
  for (const record of records) {
    const own = byPeriod.get(record.period);
    byPeriod.set(record.period, own ? pickLater(own, record) : record);
  }
  return [...byPeriod.values()];
}

function joinByEntity(
  records: readonly HistoryRecord[],
  wanted: readonly string[] | undefined,
  isObserved: boolean,
): Pick<HistoryResult, "entity" | "value">[] {
  const groups = groupByEntity(records);
  const found = [...new Set(records.map((record) => record.entity))];
  const entities = wanted ?? (found.length ? found : [undefined]);
  return entities.map((entity) => {
    const group = groups.get(entity ?? "") ?? [];
    const [first, ...rest] = isObserved ? keepLatestPerPeriod(group) : group;
    return {
      ...(entity !== undefined && { entity }),
      ...(first && { value: joinRecords([first, ...rest]).value }),
    };
  });
}

// A period joined with days out of the range cannot be told apart, so it is not covered.
function computeCoverage(collected: readonly Range[], cut: readonly HistoryRecord[], range: Range) {
  let covered = collected;
  for (const { period } of cut) {
    covered = covered.flatMap((span) => cutRange(span, periodRange(period)));
  }
  const [first] = covered;
  const isWhole = covered.length === 1 && first?.from === range.from && first.to === range.to;
  const status: Status = isWhole ? "known" : covered.length ? "partial" : "unknown";
  return { covered, status };
}

export async function queryRange(
  data: Data,
  dataset: HistoryDataset,
  query: RangeQuery,
): Promise<Outcome<HistoryResult[]>> {
  const checked = checkRange(query.range);
  if (!checked.ok) return checked;
  const args = { dataset: dataset.id, query };
  const asked = runInBackend<HistoryResult[]>(data, "data_history_query", args, "results");
  if (asked) return asked;
  const range = checked.value;
  const ids = [...listMonths(range), ...listYears(range)];
  const read = await readSegments(data, dataset, query.account ?? "unassigned", ids);
  if (!read.ok) return read;
  const segments = read.value.map(([, segment]) => segment);

  const counted = dropFolded(segments.flatMap((segment) => segment.records));
  const { within, cut } = splitByRange(counted, range);
  const collected = joinRanges(
    segments.flatMap(({ coverage }) =>
      coverage.flatMap((span) => clipRange(span.range, range) ?? []),
    ),
  );

  const results = query.metrics.flatMap((metric) => {
    const isMetric = (record: HistoryRecord) => record.metric === metric;
    const coverage = computeCoverage(collected, cut.filter(isMetric), range);
    const isObserved = dataset.observed.has(metric);
    const joined = joinByEntity(within.filter(isMetric), query.entities, isObserved);
    return joined.map((result) => ({ metric, ...result, ...coverage }));
  });
  return succeed(results);
}
