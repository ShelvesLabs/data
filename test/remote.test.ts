// The same steps over a store here and over the backend's files give the same answers: data over a
// backend store sends each operation there.
import { describe, expect, it } from "vitest";
import {
  applyRetention,
  consolidate,
  type HistoryDataset,
  mergeHistory,
  queryRange,
  recordWriter,
  removeHistory,
} from "../src/history/index";
import { type Dataset, fileStore, memoryStore, openData, type Store } from "../src/index";
import { manualClock, memoryBackend } from "../src/testing/index";
import { CATALOG, countingRandom } from "./catalog";

const [settings, notes] = CATALOG as [Dataset, Dataset];
const usage = CATALOG.find((dataset) => dataset.id === "usage") as HistoryDataset;
const DAY = 24 * 60 * 60 * 1000;
const MARCH = Date.UTC(2026, 2, 10);
const origin = { device: "tablet", epoch: 1 };

async function documentSteps(data: Awaited<ReturnType<typeof openData>>["data"]) {
  return [
    await data.writeDocument(settings, { theme: "dark" }),
    await data.transaction((t) => {
      t.write(notes, { text: "one" }, { account: "unassigned", id: "a" });
      t.write(notes, { text: "two" }, { account: "unassigned", id: "b" });
    }),
    await data.snapshots.create("manual", { items: 2 }),
    await data.snapshots.create("automatic"),
    await data.writeDocument(notes, { text: "three" }, { account: "unassigned", id: "c" }),
    await data.capture(),
  ];
}

async function transferSteps(data: Awaited<ReturnType<typeof openData>>["data"]) {
  const file = await data.exportBackup({ container: "text" });
  if (!file.ok) return [file];
  const listed = await data.snapshots.list();
  const first = listed.ok ? (listed.value.at(-1)?.id ?? "") : "";
  return [
    file,
    await data.previewImport(file.value),
    await data.backupDocuments(file.value, notes),
    await data.snapshots.documents(first, notes),
    await data.importBackup(file.value, { mode: "replace" }),
    await data.restore(first),
    await data.migrateStored(settings),
    await data.reset({ datasets: ["notes"] }),
    await data.snapshots.remove(first),
    await data.recover(),
    await data.snapshots.list(),
  ];
}

async function historySteps(
  data: Awaited<ReturnType<typeof openData>>["data"],
  clock: ReturnType<typeof manualClock>,
) {
  const writer = recordWriter(data, usage, { origin, clock });
  writer.record({ metric: "played", kind: "count", value: 2 });
  writer.record({ metric: "battery", kind: "last", value: 70 });
  writer.cover({ from: "2026-03-01", to: "2026-03-20" });
  const range = { from: "2026-03-01", to: "2026-04-01" };
  const later = manualClock({ at: MARCH + 60 * DAY });
  return [
    await writer.close(),
    await queryRange(data, usage, { range, metrics: ["played", "battery"] }),
    await consolidate(data, usage, { clock: later }),
    await queryRange(data, usage, { range, metrics: ["played"] }),
    await applyRetention(data, usage, { daily: 0, monthly: 0 }, { clock: later }),
    await mergeHistory(data, usage, [
      {
        account: "unassigned",
        id: "2026-03",
        segment: {
          records: [
            {
              origin,
              period: "2026-03-11",
              metric: "played",
              kind: "count",
              value: 1,
              revision: 1,
              at: 0,
            },
          ],
          coverage: [],
          tombstones: [],
        },
      },
    ]),
    await removeHistory(data, usage, {
      range: { from: "2026-03-11", to: "2026-03-12" },
      clock: later,
    }),
    await removeHistory(data, usage, { clock: later }),
    await data.capture({ all: true }),
  ];
}

async function steps(store: Store) {
  const clock = manualClock({ at: MARCH });
  const { data } = await openData({ store, product: "app", clock, random: countingRandom() });
  for (const dataset of CATALOG) data.registerDataset(dataset);
  return [
    ...(await documentSteps(data)),
    ...(await transferSteps(data)),
    ...(await historySteps(data, clock)),
  ];
}

describe("data over the backend's files", () => {
  it("answers every step as data over a store here", async () => {
    const backend = memoryBackend({ datasets: CATALOG, random: countingRandom() });
    const here = await steps(memoryStore());
    const there = await steps(fileStore(backend.call, "/data/app"));
    expect(there).toEqual(here);
    expect(here.every((outcome) => outcome.ok)).toBe(true);
  });

  it("is refused when the backend has another version of a dataset", async () => {
    const backend = memoryBackend({ datasets: CATALOG });
    const { data } = await openData({
      store: fileStore(backend.call, "/data/app"),
      product: "app",
    });
    data.registerDataset({ ...settings, version: 3 });
    expect(await data.capture()).toEqual({
      ok: false,
      code: "unknown-dataset",
      params: { dataset: "settings", version: 3 },
    });
  });
});
