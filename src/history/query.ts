import type { Data, Outcome } from "../index";
import { succeed } from "./outcome";
import {
  checkedRange,
  clipped,
  inside,
  joined,
  monthsOf,
  type Range,
  periodRange,
  yearsOf,
} from "./periods";
import { type HistoryRecord, joinAll, later, type Segment, unheld, type Value } from "./records";
import { inBackend } from "./remote";
import { type HistoryDataset, readSegments } from "./segments";

/** What a range query asks for. */
export interface RangeQuery {
  /** `unassigned` when left out. */
  readonly account?: string;
  /** The days to answer for. */
  readonly range: Range;
  /** The ids of the metrics to answer for. */
  readonly metrics: readonly string[];
  /** Only these entities; every one found when left out. */
  readonly entities?: readonly string[];
}

/** Whether the range is covered: whole, in part, or not at all. */
export type Status = "known" | "partial" | "unknown";

/** One metric's value for one entity over the range: none when no record falls in it. */
export interface HistoryResult {
  /** The metric's id. */
  readonly metric: string;
  /** The entity, for a metric kept per entity. */
  readonly entity?: string;
  /** The metric's value over the range, with the kind's join applied. */
  readonly value?: Value;
  /** The spans of the range that some origin was collecting. */
  readonly covered: readonly Range[];
  /** Whether the covered spans fill the range. */
  readonly status: Status;
}

async function segmentsIn(
  data: Data,
  dataset: HistoryDataset,
  account: string,
  range: Range,
): Promise<Outcome<Segment[]>> {
  const years = yearsOf(range).filter((year) => inside(periodRange(year), range));
  const read = await readSegments(data, dataset, account, [...monthsOf(range), ...years]);
  return read.ok ? succeed(read.value.map(([, segment]) => segment)) : read;
}

/** The records that answer for a range: inside it, and not already counted by a consolidated one. */
export function answering(records: readonly HistoryRecord[], range: Range): HistoryRecord[] {
  return unheld(records).filter((record) => inside(periodRange(record.period), range));
}

const groupKey = (metric: string, entity?: string) => JSON.stringify([metric, entity ?? ""]);

function grouped(records: readonly HistoryRecord[]) {
  const groups = new Map<string, HistoryRecord[]>();
  for (const record of records) {
    const key = groupKey(record.metric, record.entity);
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return groups;
}

function observedOnce(records: readonly HistoryRecord[]): HistoryRecord[] {
  const byPeriod = new Map<string, HistoryRecord>();
  for (const record of records) {
    const own = byPeriod.get(record.period);
    byPeriod.set(record.period, own ? later(own, record) : record);
  }
  return [...byPeriod.values()];
}

function joinedValue(records: readonly HistoryRecord[]): Value | undefined {
  const [first, ...rest] = records;
  return first ? joinAll([first, ...rest]).value : undefined;
}

function coverageOf(segments: readonly Segment[], range: Range) {
  const spans = segments.flatMap((segment) => segment.coverage.map((span) => span.range));
  const covered = joined(spans.flatMap((span) => clipped(span, range) ?? []));
  const whole =
    covered.length === 1 && covered[0]?.from === range.from && covered[0].to === range.to;
  const status: Status = whole ? "known" : covered.length ? "partial" : "unknown";
  return { covered, status };
}

function pairsOf(query: RangeQuery, records: readonly HistoryRecord[]) {
  return query.metrics.flatMap((metric) => {
    const found = [...new Set(records.filter((r) => r.metric === metric).map((r) => r.entity))];
    const entities = query.entities ?? (found.length ? found : [undefined]);
    return entities.map((entity) => ({ metric, entity }));
  });
}

/**
 * Each metric's joined value per entity over a half-open range of local days, with the days
 * covered. Counts and sums of two origins add; an observed metric answers its later reading.
 */
export async function queryRange(
  data: Data,
  dataset: HistoryDataset,
  query: RangeQuery,
): Promise<Outcome<HistoryResult[]>> {
  const range = checkedRange(query.range);
  if (!range.ok) return range;
  const args = { dataset: dataset.id, query };
  const asked = inBackend<HistoryResult[]>(data, "data_history_query", args, "results");
  if (asked) return asked;
  const account = query.account ?? "unassigned";
  const segments = await segmentsIn(data, dataset, account, range.value);
  if (!segments.ok) return segments;
  const records = answering(
    segments.value.flatMap((segment) => segment.records),
    range.value,
  );
  const groups = grouped(records);
  const coverage = coverageOf(segments.value, range.value);
  return succeed(
    pairsOf(query, records).map(({ metric, entity }) => {
      const group = groups.get(groupKey(metric, entity)) ?? [];
      const counted = dataset.observed.has(metric) ? observedOnce(group) : group;
      const value = joinedValue(counted);
      return {
        metric,
        ...(entity !== undefined && { entity }),
        ...(value !== undefined && { value }),
        ...coverage,
      };
    }),
  );
}
