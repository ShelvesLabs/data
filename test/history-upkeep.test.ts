import { describe, expect, it } from "vitest";
import { faultyStore } from "../src/testing/index";
import {
  applyRetention,
  consolidate,
  historyDataset,
  type HistoryRecord,
  mergeHistory,
  periodRange,
  queryRange,
  removeHistory,
  type Segment,
} from "../src/history/index";
import { unwrap } from "./helpers";
import { count, here, historyAt, plays, there, wrote } from "./history-helpers";

type Opened = Awaited<ReturnType<typeof historyAt>>;

const total = async ({ data }: Opened, period: string, account?: string) =>
  unwrap(
    await queryRange(data, plays, {
      range: periodRange(period),
      metrics: ["launches"],
      ...(account && { account }),
    }),
  )[0]?.value;

const segmentAt = async ({ data }: Opened, id: string, account = "unassigned") =>
  unwrap(await data.readDocument(plays, { account, id }))?.value;

const ids = async ({ data }: Opened, account = "unassigned") =>
  unwrap(await data.listDocuments(plays, { account }));

const daysOf = (year: number) =>
  Array.from({ length: 12 }, (_, month) => [
    count("launches", `${year}-${String(month + 1).padStart(2, "0")}-05`),
    count("launches", `${year}-${String(month + 1).padStart(2, "0")}-20`, 2),
  ]).flat();

const record = (more: Partial<HistoryRecord>): HistoryRecord => ({
  origin: there,
  period: "2026-03-10",
  metric: "launches",
  entity: "g1",
  kind: "count",
  value: 1,
  revision: 1,
  at: 0,
  ...more,
});

const segment = (records: HistoryRecord[], more: Partial<Segment> = {}): Segment => ({
  records,
  coverage: [],
  tombstones: [],
  ...more,
});

describe("consolidation", () => {
  it("folds a past month's days into one monthly record per series, once", async () => {
    const opened = await historyAt();
    await wrote(opened.writer(), [
      count("launches", "2026-02-03", 2),
      count("launches", "2026-02-04", 3),
      count("launches", "2026-02-04", 1, "g2"),
      count("launches", "2026-03-01", 7),
    ]);
    expect(unwrap(await consolidate(opened.data, plays, { clock: opened.clock }))).toBe(1);
    const february = await segmentAt(opened, "2026-02");
    expect(february?.records.map((r) => [r.period, r.entity, r.value])).toEqual([
      ["2026-02", "g1", 5],
      ["2026-02", "g2", 1],
    ]);
    expect((await segmentAt(opened, "2026-03"))?.records[0]?.period).toBe("2026-03-01");
    expect(unwrap(await consolidate(opened.data, plays, { clock: opened.clock }))).toBe(0);
    expect(await total(opened, "2026-02")).toBe(5);
  });

  it("folds days before months and months before years, keeping each year's figure", async () => {
    const opened = await historyAt("2029-01-15T12:00:00Z");
    await wrote(opened.writer(), [...daysOf(2026), ...daysOf(2027), ...daysOf(2028)]);
    const { data, clock } = opened;
    unwrap(await applyRetention(data, plays, { daily: 24, monthly: 120 }, { clock }));
    expect((await segmentAt(opened, "2026-06"))?.records.map((r) => r.period)).toEqual(["2026-06"]);
    expect((await segmentAt(opened, "2027-06"))?.records).toHaveLength(2);
    expect(await total(opened, "2026")).toBe(36);
    unwrap(await applyRetention(data, plays, { daily: 1, monthly: 12 }, { clock }));
    expect(await ids(opened)).toEqual([
      "2026",
      "2027",
      "2028-01",
      "2028-02",
      "2028-03",
      "2028-04",
      "2028-05",
      "2028-06",
      "2028-07",
      "2028-08",
      "2028-09",
      "2028-10",
      "2028-11",
      "2028-12",
    ]);
    expect((await segmentAt(opened, "2026"))?.records.map((r) => [r.period, r.value])).toEqual([
      ["2026", 36],
    ]);
    expect([
      await total(opened, "2026"),
      await total(opened, "2027"),
      await total(opened, "2028"),
    ]).toEqual([36, 36, 36]);
    expect(unwrap(await applyRetention(data, plays, { daily: 1, monthly: 12 }, { clock }))).toBe(0);
  });
});

describe("removal", () => {
  it("takes one account's month with its coverage and leaves a tombstone", async () => {
    const opened = await historyAt();
    for (const account of ["u1", "u2"]) {
      const w = opened.writer(here, { account });
      unwrap(w.cover({ from: "2026-02-20", to: "2026-03-20" }));
      await wrote(w, [count("launches", "2026-02-25"), count("launches", "2026-03-10", 4)]);
    }
    const march = periodRange("2026-03");
    const { data, clock } = opened;
    expect(unwrap(await removeHistory(data, plays, { account: "u1", range: march, clock }))).toBe(
      1,
    );
    const cut = await segmentAt(opened, "2026-03", "u1");
    expect(cut?.records).toEqual([]);
    expect(cut?.coverage).toEqual([]);
    expect(cut?.tombstones).toEqual([
      {
        origin: here,
        metric: "launches",
        entity: "g1",
        kind: "count",
        range: march,
        at: clock.now(),
      },
    ]);
    expect(await total(opened, "2026-03", "u2")).toBe(4);
    expect(await total(opened, "2026-02", "u1")).toBe(1);
    expect(unwrap(await removeHistory(data, plays, { clock }))).toBe(4);
    expect(await total(opened, "2026-02", "u2")).toBeUndefined();
    expect(await removeHistory(data, plays, { range: { from: "2026-03", to: "x" } })).toMatchObject(
      {
        code: "bad-period",
      },
    );
  });
});

describe("tombstones", () => {
  it("keep one per series and range, the latest removal, however often it comes", async () => {
    const opened = await historyAt();
    const { data, clock } = opened;
    const march = periodRange("2026-03");
    for (let time = 0; time < 3; time++) {
      await wrote(opened.writer(), [count("launches", "2026-03-10")]);
      unwrap(await removeHistory(data, plays, { range: march, clock }));
      clock.advance(1000);
    }
    const stones = (await segmentAt(opened, "2026-03"))?.tombstones;
    expect(stones?.map((stone) => stone.at)).toEqual([clock.now() - 1000]);
  });

  it("left over from earlier removals collapse at the next write", async () => {
    const opened = await historyAt();
    const stone = { origin: here, metric: "launches", entity: "g1", kind: "count" as const };
    const range = periodRange("2026-03");
    const stones = [1, 2, 3].map((at) => ({ ...stone, range, at }));
    const id = { account: "unassigned", id: "2026-03" };
    unwrap(
      await opened.data.transaction((t) => t.write(plays, segment([], { tombstones: stones }), id)),
    );
    await wrote(opened.writer(), [count("launches", "2026-03-10", 1, "g2")]);
    expect((await segmentAt(opened, "2026-03"))?.tombstones).toEqual([{ ...stone, range, at: 3 }]);
  });
});

describe("a merge", () => {
  it("adds what is new, keeps the higher revision and leaves out what was removed", async () => {
    const opened = await historyAt();
    const { data, clock } = opened;
    await wrote(opened.writer(there), [
      count("launches", "2026-03-10", 5),
      count("launches", "2026-03-12"),
    ]);
    unwrap(await removeHistory(data, plays, { range: periodRange("2026-03-12"), clock }));
    const incoming = segment([
      record({ period: "2026-03-10", value: 2, revision: 0 }),
      record({ period: "2026-03-11", value: 3 }),
      record({ period: "2026-03-12", value: 9, revision: 5 }),
    ]);
    const file = [{ account: "unassigned", id: "2026-03", segment: incoming }];
    unwrap(await mergeHistory(data, plays, file));
    const values = (await segmentAt(opened, "2026-03"))?.records.map((r) => [r.period, r.value]);
    expect(values).toEqual([
      ["2026-03-10", 5],
      ["2026-03-11", 3],
    ]);
    unwrap(await mergeHistory(data, plays, file, { revive: true }));
    expect(await total(opened, "2026-03")).toBe(17);
  });

  it("counts a consolidated month over its days once, through an import", async () => {
    const source = await historyAt();
    await wrote(source.writer(there), [
      count("launches", "2026-02-03", 2),
      count("launches", "2026-02-04", 3),
    ]);
    unwrap(await consolidate(source.data, plays, { clock: source.clock }));
    const file = unwrap(await source.data.exportBackup({ container: "archive" }));
    const opened = await historyAt();
    await wrote(opened.writer(there), [
      count("launches", "2026-02-03", 2),
      count("launches", "2026-02-04", 3),
    ]);
    unwrap(await opened.data.importBackup(file));
    expect(await total(opened, "2026-02")).toBe(5);
  });

  it("keeps a consolidated month over partial detail, adding only the days it lacks", async () => {
    const days = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, n) =>
        count("launches", `2026-02-${String(from + n).padStart(2, "0")}`),
      );
    const a = await historyAt();
    await wrote(a.writer(here), days(1, 28));
    const b = await historyAt();
    await wrote(b.writer(here), [...days(1, 15), count("launches", "2026-02-28")]);
    const file = unwrap(await b.data.exportBackup({ container: "text" }));
    unwrap(await consolidate(a.data, plays, { clock: a.clock }));
    await wrote(a.writer(there), days(3, 4));
    unwrap(await a.data.importBackup(file));
    expect(await total(a, "2026-02")).toBe(30);
    const month = (await segmentAt(a, "2026-02"))?.records.find((r) => r.period === "2026-02");
    expect(month?.folded).toHaveLength(28);
    expect(
      (await segmentAt(a, "2026-02"))?.records.filter((r) => r.origin.device === here.device),
    ).toHaveLength(1);
    unwrap(await consolidate(a.data, plays, { clock: a.clock }));
    expect(await total(a, "2026-02")).toBe(30);
  });

  it("brings the state of the first one when run three times", async () => {
    const source = await historyAt();
    await wrote(source.writer(there), [count("launches", "2026-03-10", 2)]);
    unwrap(source.writer(there).cover({ from: "2026-03-01", to: "2026-03-15" }));
    await source.writer(there).flush();
    const file = unwrap(await source.data.exportBackup({ container: "text" }));
    const opened = await historyAt();
    await wrote(opened.writer(here), [count("launches", "2026-03-10", 1)]);
    unwrap(await opened.data.importBackup(file));
    const first = await segmentAt(opened, "2026-03");
    unwrap(await opened.data.importBackup(file));
    const third = unwrap(await opened.data.importBackup(file));
    expect(await segmentAt(opened, "2026-03")).toEqual(first);
    expect(third.restored).toMatchObject({ plays: 0 });
    expect(await total(opened, "2026-03")).toBe(3);
  });
});

describe("upkeep over a store that went away", () => {
  it("answers the store's failure and changes nothing", async () => {
    const inner = await historyAt();
    await wrote(inner.writer(), [count("launches", "2026-02-03")]);
    const faults = faultyStore(inner.store);
    const opened = await historyAt(undefined, { store: faults.store });
    const { data, clock } = opened;
    faults.goAway();
    const unavailable = { ok: false, code: "unavailable" };
    expect(await consolidate(data, plays, { clock })).toMatchObject(unavailable);
    expect(await consolidate(data, plays, { clock, account: "unassigned" })).toMatchObject(
      unavailable,
    );
    expect(await applyRetention(data, plays, { daily: 1, monthly: 1 }, { clock })).toMatchObject(
      unavailable,
    );
    expect(await removeHistory(data, plays, { clock })).toMatchObject(unavailable);
    expect(await removeHistory(data, plays, { clock, account: "unassigned" })).toMatchObject(
      unavailable,
    );
    expect(
      await queryRange(data, plays, { range: periodRange("2026-02"), metrics: ["launches"] }),
    ).toMatchObject(unavailable);
    faults.heal();
    expect(await total(opened, "2026-02")).toBe(1);
  });

  it("does not read a segment whose records do not fit", async () => {
    const opened = await historyAt();
    await opened.store.write("plays:unassigned:2026-03", {
      version: 1,
      revision: 1,
      updatedAt: 0,
      value: segment([record({ value: -2 })]),
    });
    const read = await opened.data.readDocument(plays, { account: "unassigned", id: "2026-03" });
    expect(read).toMatchObject({ ok: false, code: "unreadable" });
    expect(historyDataset({ id: "small", quota: 10 }).quota).toBe(10);
  });
});
