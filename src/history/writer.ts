import { done } from "../errors";
import { type Clock, type Data, type Outcome, type Schedule, systemClock } from "../index";
import { systemSchedule } from "../system";
import { checkRange, clipRange, listMonths, localDay, periodRange, type Range } from "./periods";
import {
  type Coverage,
  checkRecord,
  EMPTY,
  getRecordKey,
  type HistoryRecord,
  joinValues,
  type Kind,
  type Origin,
  type Segment,
  sortRecords,
  type Value,
} from "./records";
import { runInBackend } from "./remote";
import { getSegmentId, type HistoryDataset, mergeCoverage, mergeTombstones } from "./segments";

export interface Entry {
  readonly metric: string;
  readonly entity?: string;
  readonly kind: Kind;
  readonly value: Value;
  readonly at?: number;
  readonly period?: string;
}

export interface WriterOptions {
  readonly origin: Origin;
  readonly account?: () => string | undefined;
  readonly delay?: number;
  readonly clock?: Clock;
  readonly schedule?: Schedule;
}

export interface RecordWriter {
  record(entry: Entry): Outcome;
  cover(range: Range): Outcome;
  flush(): Promise<Outcome>;
  close(): Promise<Outcome>;
}

interface Pending {
  readonly records: Map<string, HistoryRecord>;
  readonly coverage: Range[];
}

const createPending = (): Pending => ({ records: new Map(), coverage: [] });

function addRecord(pending: Pending, record: HistoryRecord) {
  const key = getRecordKey(record);
  const own = pending.records.get(key);
  // A value gathered later wins a tie in time, as a later revision would.
  const next = { ...record, revision: (own?.revision ?? 0) + 1 };
  const value = own ? joinValues(own, next) : record.value;
  pending.records.set(key, { ...next, value, at: Math.max(own?.at ?? 0, record.at) });
}

function addPart(current: Segment | undefined, part: Part): Segment {
  const base = current ?? EMPTY;
  const added = part.records.map((record) => {
    const own = base.records.find((item) => getRecordKey(item) === getRecordKey(record));
    const next = { ...record, revision: (own?.revision ?? 0) + 1 };
    return own ? { ...next, value: joinValues(own, next), at: Math.max(own.at, record.at) } : next;
  });
  const keys = new Set(added.map(getRecordKey));
  const others = base.records.filter((record) => !keys.has(getRecordKey(record)));
  return {
    ...base,
    records: sortRecords([...others, ...added]),
    coverage: mergeCoverage(base.coverage, part.coverage),
    tombstones: mergeTombstones(base.tombstones, []),
  };
}

interface Part {
  readonly id: string;
  readonly records: HistoryRecord[];
  readonly coverage: Coverage[];
}

function splitBySegment(pending: Pending, origin: Origin): Part[] {
  const parts = new Map<string, Part>();
  const getPart = (id: string) => {
    const part = parts.get(id) ?? { id, records: [], coverage: [] };
    parts.set(id, part);
    return part;
  };
  for (const record of pending.records.values()) {
    getPart(getSegmentId(record.period)).records.push(record);
  }
  for (const range of pending.coverage) {
    for (const month of listMonths(range)) {
      const inMonth = clipRange(range, periodRange(month));
      if (inMonth) getPart(month).coverage.push({ origin, range: inMonth });
    }
  }
  return [...parts.values()];
}

export function writeParts(
  data: Data,
  dataset: HistoryDataset,
  account: string,
  parts: readonly Part[],
): Promise<Outcome> {
  return data.transaction((t) => {
    for (const part of parts) {
      t.update(dataset, (current) => addPart(current, part), { account, id: part.id });
    }
  });
}

export function recordWriter(
  data: Data,
  dataset: HistoryDataset,
  options: WriterOptions,
): RecordWriter {
  const { clock = systemClock() } = options;
  let pending = createPending();
  let cancel: (() => void) | undefined;

  async function flush(): Promise<Outcome> {
    cancel?.();
    cancel = undefined;
    const taken = pending;
    pending = createPending();
    if (!taken.records.size && !taken.coverage.length) return done;
    const account = options.account?.() ?? "unassigned";
    const parts = splitBySegment(taken, options.origin);
    const args = { dataset: dataset.id, account, parts };
    const written = await (runInBackend(data, "data_history_write", args) ??
      writeParts(data, dataset, account, parts));
    if (!written.ok) {
      for (const record of taken.records.values()) addRecord(pending, record);
      pending.coverage.push(...taken.coverage);
    }
    return written;
  }

  function scheduleFlush() {
    const { delay, schedule = systemSchedule } = options;
    if (!cancel && delay) cancel = schedule(() => void flush(), delay);
  }

  const stop = data.beforeCapture(flush);
  return {
    record: (entry) => {
      const at = entry.at ?? clock.now();
      const period = entry.period ?? localDay(clock, at);
      const record = { ...entry, at, period, origin: options.origin, revision: 0 };
      const refusal = checkRecord(record);
      if (refusal) return refusal;
      addRecord(pending, record);
      scheduleFlush();
      return done;
    },
    cover: (range) => {
      const checked = checkRange(range);
      if (!checked.ok) return checked;
      pending.coverage.push(range);
      scheduleFlush();
      return done;
    },
    flush,
    close: () => {
      stop();
      return flush();
    },
  };
}
