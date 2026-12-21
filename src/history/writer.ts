import { type Clock, type Data, type Outcome, systemClock } from "../index";
import { succeed } from "./outcome";
import { checkedRange, clipped, localDay, monthsOf, type Range, periodRange } from "./periods";
import {
  type Coverage,
  EMPTY,
  type HistoryRecord,
  identityOf,
  join,
  type Kind,
  type Origin,
  ordered,
  recordError,
  type Segment,
  type Value,
} from "./records";
import { inBackend } from "./remote";
import { type HistoryDataset, mergedCoverage, mergedTombstones, segmentOf } from "./segments";

/** One value to record; the period is the day of `at` unless given. */
export interface Entry {
  /** The metric's id. */
  readonly metric: string;
  /** The entity the value is about, for a metric kept per entity. */
  readonly entity?: string;
  /** How the value joins another of the same record. */
  readonly kind: Kind;
  /** The value to join in. */
  readonly value: Value;
  /** UTC milliseconds; now when left out. */
  readonly at?: number;
  /** A day, month or year as text. */
  readonly period?: string;
}

/** Calls `run` once after `delay` milliseconds; gives the call that cancels it. */
export type Schedule = (run: () => void, delay: number) => () => void;

/** What a {@link recordWriter} writes under and how often. */
export interface WriterOptions {
  /** The device and epoch the records are written as. */
  readonly origin: Origin;
  /** The account the records are kept for; `unassigned` when left out or when it gives none. */
  readonly account?: () => string | undefined;
  /** Milliseconds between two persists; 0 persists only on flush. */
  readonly delay?: number;
  /** The clock that says what now is; the system's when left out. */
  readonly clock?: Clock;
  /** Sets the timer for a delayed persist; the system's timer when left out. */
  readonly schedule?: Schedule;
}

/** Gathers records in memory and persists them together. */
export interface RecordWriter {
  /** Gathers a value, joined with any gathered for the same record. */
  record(entry: Entry): Outcome;
  /** Records that this origin was collecting over a range of days. */
  cover(range: Range): Outcome;
  /** Persists what is gathered now; a failure keeps it for the next. */
  flush(): Promise<Outcome>;
  /** Persists what is gathered and stops. */
  close(): Promise<Outcome>;
}

interface Timers {
  setTimeout(run: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}

const timers = globalThis as unknown as Timers;

const systemSchedule: Schedule = (run, delay) => {
  const handle = timers.setTimeout(run, delay);
  return () => timers.clearTimeout(handle);
};

interface Pending {
  readonly records: Map<string, HistoryRecord>;
  readonly coverage: Range[];
}

const emptyPending = (): Pending => ({ records: new Map(), coverage: [] });

function gathered(pending: Pending, record: HistoryRecord) {
  const key = identityOf(record);
  const own = pending.records.get(key);
  // A value gathered later wins a tie in time, as a later revision would.
  const next = { ...record, revision: (own?.revision ?? 0) + 1 };
  const value = own ? join(own, next) : record.value;
  pending.records.set(key, { ...next, value, at: Math.max(own?.at ?? 0, record.at) });
}

function stored(current: Segment, record: HistoryRecord): HistoryRecord {
  const own = current.records.find((item) => identityOf(item) === identityOf(record));
  const revision = (own?.revision ?? 0) + 1;
  const next = { ...record, revision };
  return own ? { ...next, value: join(own, next), at: Math.max(own.at, record.at) } : next;
}

function written(current: Segment | undefined, part: Segment): Segment {
  const base = current ?? EMPTY;
  const records = part.records.map((record) => stored(base, record));
  const kept = base.records.filter(
    (item) => !records.some((record) => identityOf(record) === identityOf(item)),
  );
  const coverage = mergedCoverage(base.coverage, part.coverage);
  const tombstones = mergedTombstones(base.tombstones, []);
  return { ...base, records: ordered([...kept, ...records]), coverage, tombstones };
}

/** A segment's new records and coverage, to join into what it holds. */
export interface Part {
  readonly id: string;
  readonly records: HistoryRecord[];
  readonly coverage: Coverage[];
}

function monthly(range: Range, origin: Origin): [string, Coverage][] {
  return monthsOf(range).flatMap((month) => {
    const inMonth = clipped(range, periodRange(month));
    return inMonth ? [[month, { origin, range: inMonth }] as [string, Coverage]] : [];
  });
}

function partsOf(pending: Pending, origin: Origin): Part[] {
  const parts = new Map<string, Part>();
  const part = (id: string) => {
    const found = parts.get(id) ?? { id, records: [], coverage: [] };
    parts.set(id, found);
    return found;
  };
  for (const record of pending.records.values())
    part(segmentOf(record.period)).records.push(record);
  const spans = pending.coverage.flatMap((range) => monthly(range, origin));
  for (const [month, span] of spans) part(month).coverage.push(span);
  return [...parts.values()];
}

/** Joins each part into its segment of one account, in one transaction. */
export function writeParts(
  data: Data,
  dataset: HistoryDataset,
  account: string,
  parts: readonly Part[],
): Promise<Outcome> {
  return data.transaction((t) => {
    for (const { id, records, coverage } of parts) {
      const segment = { ...EMPTY, records, coverage };
      t.update(dataset, (current) => written(current, segment), { account, id });
    }
  });
}

function persist(
  data: Data,
  dataset: HistoryDataset,
  account: string,
  pending: Pending,
  origin: Origin,
) {
  const parts = partsOf(pending, origin);
  const args = { dataset: dataset.id, account, parts };
  return inBackend(data, "data_history_write", args) ?? writeParts(data, dataset, account, parts);
}

interface State {
  readonly data: Data;
  readonly dataset: HistoryDataset;
  readonly options: WriterOptions;
  pending: Pending;
  cancel?: (() => void) | undefined;
}

const isEmpty = (pending: Pending) => !pending.records.size && !pending.coverage.length;

function keepFor(state: State, taken: Pending) {
  for (const record of taken.records.values()) gathered(state.pending, record);
  state.pending.coverage.push(...taken.coverage);
}

async function flushed(state: State): Promise<Outcome> {
  state.cancel?.();
  state.cancel = undefined;
  const taken = state.pending;
  state.pending = emptyPending();
  if (isEmpty(taken)) return succeed(undefined);
  const account = state.options.account?.() ?? "unassigned";
  const saved = await persist(state.data, state.dataset, account, taken, state.options.origin);
  if (!saved.ok) keepFor(state, taken);
  return saved;
}

function soon(state: State) {
  const { delay } = state.options;
  if (state.cancel || !delay) return;
  const schedule = state.options.schedule ?? systemSchedule;
  state.cancel = schedule(() => void flushed(state), delay);
}

function recorded(state: State, clock: Clock, entry: Entry): Outcome {
  const at = entry.at ?? clock.now();
  const period = entry.period ?? localDay(clock, at);
  const record = { ...entry, at, period, origin: state.options.origin, revision: 0 };
  const refusal = recordError(record);
  if (refusal) return refusal;
  gathered(state.pending, record);
  soon(state);
  return succeed(undefined);
}

function covered(state: State, range: Range): Outcome {
  const checked = checkedRange(range);
  if (!checked.ok) return checked;
  state.pending.coverage.push(range);
  soon(state);
  return succeed(undefined);
}

/**
 * A writer of one origin's records into a history dataset. It persists at most once per `delay`,
 * at once on {@link RecordWriter.flush}, and before every capture of `data`.
 */
export function recordWriter(
  data: Data,
  dataset: HistoryDataset,
  options: WriterOptions,
): RecordWriter {
  const clock = options.clock ?? systemClock();
  const state: State = { data, dataset, options, pending: emptyPending() };
  const flush = () => flushed(state);
  const stop = data.beforeCapture(flush);
  return {
    record: (entry) => recorded(state, clock, entry),
    cover: (range) => covered(state, range),
    flush,
    close: () => {
      stop();
      return flush();
    },
  };
}
