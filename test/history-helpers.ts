import { memoryStore, openData, type Store } from "../src/index";
import {
  type Entry,
  historyDataset,
  type Origin,
  type RecordWriter,
  recordWriter,
  type Schedule,
} from "../src/history/index";
import { type ManualClock, manualClock } from "../src/testing/index";
import { unwrap } from "./helpers";

export const plays = historyDataset({ id: "plays", observed: ["total"] });

export const here: Origin = { device: "tablet", epoch: 1 };
export const there: Origin = { device: "laptop", epoch: 1 };

export const at = (text: string) => Date.parse(text);

/** A schedule the test runs by hand. */
export function handSchedule() {
  const due: (() => void)[] = [];
  const schedule: Schedule = (run) => {
    due.push(run);
    return () => {
      due.splice(due.indexOf(run), 1);
    };
  };
  return {
    schedule,
    due,
    runAll: () => {
      for (const run of due.splice(0)) run();
    },
  };
}

export async function historyAt(
  start = "2026-03-15T12:00:00Z",
  options: { store?: Store; offsetMinutes?: number | ((at: number) => number) } = {},
) {
  const clock: ManualClock = manualClock({
    at: at(start),
    offsetMinutes: options.offsetMinutes ?? 0,
  });
  const store = options.store ?? memoryStore();
  const { data } = await openData({ product: "app", store, clock });
  data.registerDataset(plays);
  const writer = (origin = here, more: { account?: string } = {}) =>
    recordWriter(data, plays, {
      origin,
      clock,
      ...(more.account && { account: () => more.account }),
    });
  return { data, store, clock, writer };
}

/** Records each entry, then flushes. */
export async function wrote(writer: RecordWriter, entries: readonly Entry[]) {
  for (const entry of entries) unwrap(writer.record(entry));
  unwrap(await writer.flush());
}

export const count = (metric: string, period: string, value = 1, entity = "g1"): Entry => ({
  metric,
  entity,
  kind: "count",
  value,
  period,
});
