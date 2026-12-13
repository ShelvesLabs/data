// Folding finer periods into coarser ones: days into months, months into years.
import { type Clock, type Data, type Outcome, systemClock } from "../index";
import { succeed } from "./outcome";
import { localDay, levelOf, type Period } from "./periods";
import {
  EMPTY,
  type HistoryRecord,
  holds,
  joinAll,
  ordered,
  type Segment,
  seriesOf,
  unitIn,
} from "./records";
import { inBackend } from "./remote";
import { accountsOf, type HistoryDataset, mergedCoverage, readSegments } from "./segments";

/** Whose history to fold and when now is. */
export interface CompactOptions {
  /** Every account when left out. */
  readonly account?: string;
  /** The clock that says what now is; the system's when left out. */
  readonly clock?: Clock;
}

/** How long each level stays, in months back from the current one. */
export interface Retention {
  /** Months that keep their daily records; older ones become monthly totals. */
  readonly daily: number;
  /** Months that keep their monthly records; whole years older than that become yearly totals. */
  readonly monthly: number;
}

function bySeries(records: readonly HistoryRecord[]) {
  const groups = new Map<string, [HistoryRecord, ...HistoryRecord[]]>();
  for (const record of records) {
    const own = groups.get(seriesOf(record));
    if (own) own.push(record);
    else groups.set(seriesOf(record), [record]);
  }
  return groups;
}

function foldSeries(
  period: Period,
  base: HistoryRecord | undefined,
  finer: [HistoryRecord, ...HistoryRecord[]],
): HistoryRecord {
  const joined = joinAll(base ? [base, ...finer] : finer);
  const units = finer.map((record) => unitIn(period, record.period));
  const folded = [...new Set([...(base?.folded ?? []), ...units])].sort();
  return { ...joined, period, folded, revision: joined.revision + 1 };
}

// Finer records a consolidated one already holds are dropped; the rest join it.
function foldInto(
  period: Period,
  consolidated: readonly HistoryRecord[],
  finer: readonly HistoryRecord[],
): HistoryRecord[] {
  const fresh = finer.filter((record) => !consolidated.some((other) => holds(other, record)));
  const groups = bySeries(fresh);
  const kept = consolidated.filter((record) => !groups.has(seriesOf(record)));
  const base = (key: string) => consolidated.find((record) => seriesOf(record) === key);
  const joined = [...groups].map(([key, records]) => foldSeries(period, base(key), records));
  return [...kept, ...joined];
}

const isDay = (record: HistoryRecord) => levelOf(record.period) === "day";

const hasDays = (segment: Segment) => segment.records.some(isDay);

/** A month's segment with its days folded into one monthly record per series that names them. */
export function foldMonth(segment: Segment, month: Period): Segment {
  if (!hasDays(segment)) return segment;
  const days = segment.records.filter(isDay);
  const months = segment.records.filter((record) => !isDay(record));
  return { ...segment, records: ordered(foldInto(month, months, days)) };
}

/** The month `count` months before another. */
export function monthsBefore(month: Period, count: number): Period {
  const [year = 0, number = 1] = month.split("-").map(Number);
  const index = year * 12 + number - 1 - count;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

const currentMonth = (clock: Clock) => localDay(clock, clock.now()).slice(0, 7);

async function segmentsOf(data: Data, dataset: HistoryDataset, account: string) {
  const ids = await data.listDocuments(dataset, { account });
  return ids.ok ? readSegments(data, dataset, account, ids.value) : ids;
}

type Plan = {
  account: string;
  id: string;
  next: (current: Segment | undefined) => Segment | undefined;
};

async function planned(
  data: Data,
  dataset: HistoryDataset,
  account: string | undefined,
  pick: (account: string, segments: [string, Segment][]) => Plan[],
): Promise<Outcome<Plan[]>> {
  const accounts = account ? succeed([account]) : await accountsOf(data, dataset);
  if (!accounts.ok) return accounts;
  const plans: Plan[] = [];
  for (const one of accounts.value) {
    const segments = await segmentsOf(data, dataset, one);
    if (!segments.ok) return segments;
    plans.push(...pick(one, segments.value));
  }
  return succeed(plans);
}

async function applied(data: Data, dataset: HistoryDataset, plans: Outcome<Plan[]>) {
  if (!plans.ok) return plans;
  const committed = await data.transaction((t) => {
    for (const { account, id, next } of plans.value) t.update(dataset, next, { account, id });
  });
  return committed.ok ? succeed(plans.value.length) : committed;
}

const monthsToFold = (before: Period) => (account: string, segments: [string, Segment][]) =>
  segments
    .filter(([id, segment]) => id.length === 7 && id < before && hasDays(segment))
    .map(([id]) => ({ account, id, next: (current?: Segment) => foldMonth(current ?? EMPTY, id) }));

/** Folds the daily records of the months before `month`, as {@link consolidate} does. */
export async function consolidateIn(
  data: Data,
  dataset: HistoryDataset,
  month: Period,
  account?: string,
): Promise<Outcome<number>> {
  return applied(data, dataset, await planned(data, dataset, account, monthsToFold(month)));
}

const accountArg = (options: CompactOptions) =>
  options.account === undefined ? {} : { account: options.account };

/**
 * Folds the daily records of every past month into monthly ones, in one transaction. Answers how
 * many months it folded; a second run folds none.
 */
export async function consolidate(
  data: Data,
  dataset: HistoryDataset,
  options: CompactOptions = {},
): Promise<Outcome<number>> {
  const month = currentMonth(options.clock ?? systemClock());
  const args = { dataset: dataset.id, month, ...accountArg(options) };
  return (
    inBackend<number>(data, "data_history_consolidate", args, "changed") ??
    consolidateIn(data, dataset, month, options.account)
  );
}

/** A year's segment with its months' records folded into one yearly record per series that names them. */
export function foldYear(
  year: Period,
  months: readonly [string, Segment][],
  current: Segment | undefined,
): Segment {
  const monthly = months.flatMap(([id, segment]) => foldMonth(segment, id).records);
  const base = current ?? EMPTY;
  return {
    records: ordered(foldInto(year, base.records, monthly)),
    coverage: mergedCoverage(
      base.coverage,
      months.flatMap(([, month]) => month.coverage),
    ),
    tombstones: [...base.tombstones, ...months.flatMap(([, month]) => month.tombstones)],
  };
}

const yearOf = (id: string) => id.slice(0, 4);

function yearsToFold(before: Period) {
  return (account: string, segments: [string, Segment][]): Plan[] => {
    const months = segments.filter(([id]) => id.length === 7 && `${yearOf(id)}-12` < before);
    const years = [...new Set(months.map(([id]) => yearOf(id)))];
    return years.flatMap((year) => {
      const own = months.filter(([id]) => yearOf(id) === year);
      const fold = (current?: Segment) => foldYear(year, own, current);
      const gone = own.map(([id]) => ({ account, id, next: () => undefined }));
      return [{ account, id: year, next: fold }, ...gone];
    });
  };
}

function retained(retention: Retention, now: Period) {
  const toYears = yearsToFold(monthsBefore(now, retention.monthly));
  const toMonths = monthsToFold(monthsBefore(now, retention.daily));
  return (account: string, segments: [string, Segment][]) => {
    const years = toYears(account, segments);
    const taken = new Set(years.map((plan) => plan.id));
    return [...years, ...toMonths(account, segments).filter((plan) => !taken.has(plan.id))];
  };
}

/** Applies a retention as of `month`, as {@link applyRetention} does. */
export async function retainIn(
  data: Data,
  dataset: HistoryDataset,
  retention: Retention,
  month: Period,
  account?: string,
): Promise<Outcome<number>> {
  const plans = await planned(data, dataset, account, retained(retention, month));
  return applied(data, dataset, plans);
}

/**
 * Applies a retention in one transaction: months past `daily` fold their days, and whole years
 * past `monthly` fold their months, so no value is dropped. Answers how many segments it changed.
 */
export async function applyRetention(
  data: Data,
  dataset: HistoryDataset,
  retention: Retention,
  options: CompactOptions = {},
): Promise<Outcome<number>> {
  const month = currentMonth(options.clock ?? systemClock());
  const { daily, monthly } = retention;
  const args = { dataset: dataset.id, month, daily, monthly, ...accountArg(options) };
  return (
    inBackend<number>(data, "data_history_retain", args, "changed") ??
    retainIn(data, dataset, retention, month, options.account)
  );
}
