import { succeed } from "../errors";
import { type Clock, type Data, type Outcome, systemClock } from "../index";
import { getLevel, localDay, type Period } from "./periods";
import {
  EMPTY,
  getFoldedUnit,
  getSeriesKey,
  type HistoryRecord,
  hasFolded,
  joinRecords,
  type Segment,
  sortRecords,
} from "./records";
import { runInBackend } from "./remote";
import { type HistoryDataset, listAccounts, mergeCoverage, readSegments } from "./segments";

export interface CompactOptions {
  readonly account?: string;
  readonly clock?: Clock;
}

/** Both in months back from the current one. */
export interface Retention {
  readonly daily: number;
  readonly monthly: number;
}

function groupBySeries(records: readonly HistoryRecord[]) {
  const groups = new Map<string, [HistoryRecord, ...HistoryRecord[]]>();
  for (const record of records) {
    const own = groups.get(getSeriesKey(record));
    if (own) own.push(record);
    else groups.set(getSeriesKey(record), [record]);
  }
  return groups;
}

function foldInto(
  period: Period,
  consolidated: readonly HistoryRecord[],
  finer: readonly HistoryRecord[],
): HistoryRecord[] {
  const fresh = finer.filter((record) => !consolidated.some((other) => hasFolded(other, record)));
  const groups = groupBySeries(fresh);
  const folded = consolidated.filter((record) => !groups.has(getSeriesKey(record)));
  for (const [key, records] of groups) {
    const base = consolidated.find((record) => getSeriesKey(record) === key);
    const joined = joinRecords(base ? [base, ...records] : records);
    const units = records.map((record) => getFoldedUnit(period, record.period));
    folded.push({
      ...joined,
      period,
      folded: [...new Set([...(base?.folded ?? []), ...units])].sort(),
      revision: joined.revision + 1,
    });
  }
  return folded;
}

const isDay = (record: HistoryRecord) => getLevel(record.period) === "day";

const hasDays = (segment: Segment) => segment.records.some(isDay);

function foldMonth(segment: Segment, month: Period): Segment {
  if (!hasDays(segment)) return segment;
  const days = segment.records.filter(isDay);
  const months = segment.records.filter((record) => !isDay(record));
  return { ...segment, records: sortRecords(foldInto(month, months, days)) };
}

function subtractMonths(month: Period, count: number): Period {
  const [year = 0, number = 1] = month.split("-").map(Number);
  const index = year * 12 + number - 1 - count;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

type Plan = {
  account: string;
  id: string;
  next: (current: Segment | undefined) => Segment | undefined;
};

async function planAccounts(
  data: Data,
  dataset: HistoryDataset,
  account: string | undefined,
  pick: (account: string, segments: [string, Segment][]) => Plan[],
): Promise<Outcome<Plan[]>> {
  const accounts = account ? succeed([account]) : await listAccounts(data, dataset);
  if (!accounts.ok) return accounts;
  const plans: Plan[] = [];
  for (const one of accounts.value) {
    const ids = await data.listDocuments(dataset, { account: one });
    if (!ids.ok) return ids;
    const segments = await readSegments(data, dataset, one, ids.value);
    if (!segments.ok) return segments;
    plans.push(...pick(one, segments.value));
  }
  return succeed(plans);
}

async function applyPlans(data: Data, dataset: HistoryDataset, plans: Outcome<Plan[]>) {
  if (!plans.ok) return plans;
  const committed = await data.transaction((t) => {
    for (const { account, id, next } of plans.value) t.update(dataset, next, { account, id });
  });
  return committed.ok ? succeed(plans.value.length) : committed;
}

const planMonths = (before: Period) => (account: string, segments: [string, Segment][]) =>
  segments
    .filter(([id, segment]) => id.length === 7 && id < before && hasDays(segment))
    .map(([id]) => ({ account, id, next: (current?: Segment) => foldMonth(current ?? EMPTY, id) }));

export async function consolidateLocally(
  data: Data,
  dataset: HistoryDataset,
  month: Period,
  account?: string,
): Promise<Outcome<number>> {
  return applyPlans(data, dataset, await planAccounts(data, dataset, account, planMonths(month)));
}

export async function consolidate(
  data: Data,
  dataset: HistoryDataset,
  options: CompactOptions = {},
): Promise<Outcome<number>> {
  const { account, clock = systemClock() } = options;
  const month = localDay(clock, clock.now()).slice(0, 7);
  const args = { dataset: dataset.id, month, ...(account !== undefined && { account }) };
  return (
    runInBackend<number>(data, "data_history_consolidate", args, "changed") ??
    consolidateLocally(data, dataset, month, account)
  );
}

function foldYear(
  year: Period,
  months: readonly [string, Segment][],
  current: Segment | undefined,
): Segment {
  const monthly = months.flatMap(([id, segment]) => foldMonth(segment, id).records);
  const base = current ?? EMPTY;
  return {
    records: sortRecords(foldInto(year, base.records, monthly)),
    coverage: mergeCoverage(
      base.coverage,
      months.flatMap(([, month]) => month.coverage),
    ),
    tombstones: [...base.tombstones, ...months.flatMap(([, month]) => month.tombstones)],
  };
}

const getYear = (id: string) => id.slice(0, 4);

function planYears(before: Period) {
  return (account: string, segments: [string, Segment][]): Plan[] => {
    const months = segments.filter(([id]) => id.length === 7 && `${getYear(id)}-12` < before);
    const years = [...new Set(months.map(([id]) => getYear(id)))];
    return years.flatMap((year) => {
      const own = months.filter(([id]) => getYear(id) === year);
      const fold = (current?: Segment) => foldYear(year, own, current);
      const gone = own.map(([id]) => ({ account, id, next: () => undefined }));
      return [{ account, id: year, next: fold }, ...gone];
    });
  };
}

function planRetention(retention: Retention, now: Period) {
  const toYears = planYears(subtractMonths(now, retention.monthly));
  const toMonths = planMonths(subtractMonths(now, retention.daily));
  return (account: string, segments: [string, Segment][]) => {
    const years = toYears(account, segments);
    const taken = new Set(years.map((plan) => plan.id));
    return [...years, ...toMonths(account, segments).filter((plan) => !taken.has(plan.id))];
  };
}

export async function retainLocally(
  data: Data,
  dataset: HistoryDataset,
  retention: Retention,
  month: Period,
  account?: string,
): Promise<Outcome<number>> {
  const plans = await planAccounts(data, dataset, account, planRetention(retention, month));
  return applyPlans(data, dataset, plans);
}

export async function applyRetention(
  data: Data,
  dataset: HistoryDataset,
  retention: Retention,
  options: CompactOptions = {},
): Promise<Outcome<number>> {
  const { account, clock = systemClock() } = options;
  const month = localDay(clock, clock.now()).slice(0, 7);
  const { daily, monthly } = retention;
  const args = {
    dataset: dataset.id,
    month,
    daily,
    monthly,
    ...(account !== undefined && { account }),
  };
  return (
    runInBackend<number>(data, "data_history_retain", args, "changed") ??
    retainLocally(data, dataset, retention, month, account)
  );
}
