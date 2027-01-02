import { describe, expect, it } from "vitest";
import {
  consolidate,
  type HistoryRecord,
  localDay,
  periodRange,
  queryRange,
  type Range,
} from "../src/history/index";
import { unwrap } from "./helpers";
import { at, count, here, historyAt, plays, there, wrote } from "./history-helpers";

type Opened = Awaited<ReturnType<typeof historyAt>>;

const ask = async ({ data }: Opened, range: Range, metric = "launches", more = {}) =>
  unwrap(await queryRange(data, plays, { range, metrics: [metric], ...more }));

const one = async (opened: Opened, range: Range, metric = "launches") =>
  (await ask(opened, range, metric))[0];

// UTC-3, and UTC-2 in summer: from 18 October 2026 to 21 February 2027, at local midnight.
const summer = (instant: number) =>
  instant >= at("2026-10-18T03:00Z") && instant < at("2027-02-21T02:00Z") ? -120 : -180;

const record = (more: Partial<HistoryRecord>): HistoryRecord => ({
  origin: here,
  period: "2026-03-10",
  metric: "launches",
  entity: "g1",
  kind: "count",
  value: 1,
  revision: 1,
  at: 0,
  ...more,
});

describe("a range query", () => {
  it("keeps a gap as a gap and tells how much of the range is covered", async () => {
    const opened = await historyAt();
    const w = opened.writer();
    unwrap(w.cover({ from: "2026-03-10", to: "2026-04-01" }));
    await wrote(w, [
      count("launches", "2026-03-10"),
      count("launches", "2026-03-11"),
      count("launches", "2026-03-13"),
    ]);
    expect(await one(opened, periodRange("2026-03"))).toEqual({
      metric: "launches",
      entity: "g1",
      value: 3,
      covered: [{ from: "2026-03-10", to: "2026-04-01" }],
      status: "partial",
    });
    expect(await one(opened, periodRange("2026-03-12"))).toEqual({
      metric: "launches",
      covered: [{ from: "2026-03-12", to: "2026-03-13" }],
      status: "known",
    });
    expect(await one(opened, { from: "2026-03-01", to: "2026-03-10" })).toMatchObject({
      status: "unknown",
      covered: [],
    });
  });

  it("puts each instant under its local day, across a change of time and a new year", async () => {
    const opened = await historyAt("2026-10-17T12:00:00Z", { offsetMinutes: summer });
    const w = opened.writer();
    const instants = [
      "2026-10-18T03:30Z",
      "2026-10-19T01:30Z",
      "2026-10-19T02:30Z",
      "2027-01-01T01:59Z",
      "2027-01-01T02:01Z",
      "2028-02-29T12:00Z",
    ];
    await wrote(
      w,
      instants.map((instant) => ({ metric: "launches", kind: "count", value: 1, at: at(instant) })),
    );
    expect(localDay(opened.clock, at("2026-10-19T02:30Z"))).toBe("2026-10-19");
    expect((await one(opened, periodRange("2026-10-18")))?.value).toBe(2);
    expect((await one(opened, { from: "2026-10-18", to: "2026-10-20" }))?.value).toBe(3);
    expect((await one(opened, periodRange("2026")))?.value).toBe(4);
    expect((await one(opened, periodRange("2027")))?.value).toBe(1);
    expect(periodRange("2028-02")).toEqual({ from: "2028-02-01", to: "2028-03-01" });
    expect((await one(opened, periodRange("2028-02")))?.value).toBe(1);
  });

  it("refuses a range that is empty or not made of days", async () => {
    const { data } = await historyAt();
    const range = (from: string, to: string) =>
      queryRange(data, plays, { range: { from, to }, metrics: ["launches"] });
    expect(await range("2026-03-02", "2026-03-02")).toMatchObject({ code: "bad-range" });
    expect(await range("2026-03-02", "2026-03-01")).toMatchObject({ code: "bad-range" });
    expect(await range("2026-03", "2026-04-01")).toMatchObject({ code: "bad-period" });
    expect(await range("2027-02-29", "2027-03-01")).toMatchObject({ code: "bad-period" });
  });

  it("counts a consolidated period once, with only the detail it does not hold", async () => {
    const opened = await historyAt();
    const segment = {
      records: [
        record({ period: "2026-03", value: 100, folded: ["2026-03-10"] }),
        record({ period: "2026-03-10", value: 2 }),
        record({ period: "2026-03-11", value: 1 }),
        record({ period: "2026-03", metric: "minutes", value: 40 }),
        record({ period: "2026-03-12", metric: "minutes", value: 5 }),
      ],
      coverage: [],
      tombstones: [],
    };
    await opened.data.writeDocument(plays, segment, { account: "unassigned", id: "2026-03" });
    expect((await one(opened, periodRange("2026-03")))?.value).toBe(101);
    expect((await one(opened, periodRange("2026-03"), "minutes"))?.value).toBe(40);
    expect((await one(opened, { from: "2026-03-10", to: "2026-03-20" }))?.value).toBe(101);
    expect((await one(opened, { from: "2026-03-11", to: "2026-03-20" }))?.value).toBe(1);
    const year = {
      ...segment,
      records: [record({ period: "2026", value: 500, folded: ["2026-01", "2026-02"] })],
    };
    await opened.data.writeDocument(plays, year, { account: "unassigned", id: "2026" });
    expect((await one(opened, periodRange("2026")))?.value).toBe(601);
  });

  it("answers for a month begun midway the same once its days are folded", async () => {
    const opened = await historyAt("2026-04-20T12:00:00Z");
    const w = opened.writer();
    unwrap(w.cover({ from: "2026-03-10", to: "2026-04-20" }));
    await wrote(w, [
      count("launches", "2026-03-10", 2),
      count("launches", "2026-03-25", 3),
      count("launches", "2026-04-02", 4),
      count("launches", "2026-04-02", 1, "g2"),
    ]);
    const since = { from: "2026-03-10", to: "2026-04-20" };
    const march = { from: "2026-03-10", to: "2026-04-01" };
    const before = [await ask(opened, since), await ask(opened, march)];
    expect(before[1]).toMatchObject([{ value: 5, status: "known" }]);
    unwrap(await consolidate(opened.data, plays, { clock: opened.clock }));
    expect([await ask(opened, since), await ask(opened, march)]).toEqual(before);
    expect(await one(opened, periodRange("2026-03"))).toMatchObject({
      value: 5,
      status: "partial",
    });
  });

  it("has no value, and covers no day, in the part of a folded month", async () => {
    const opened = await historyAt("2026-04-20T12:00:00Z");
    const w = opened.writer();
    unwrap(w.cover({ from: "2026-03-10", to: "2026-04-20" }));
    await wrote(w, [count("launches", "2026-03-10"), count("launches", "2026-03-25")]);
    unwrap(await consolidate(opened.data, plays, { clock: opened.clock }));
    const late = { from: "2026-03-20", to: "2026-04-01" };
    expect(await ask(opened, late)).toEqual([
      { metric: "launches", covered: [], status: "unknown" },
    ]);
    expect(await one(opened, { ...late, to: "2026-04-10" })).toMatchObject({
      covered: [{ from: "2026-04-01", to: "2026-04-10" }],
      status: "partial",
    });
    expect(await one(opened, { from: "2026-03-11", to: "2026-03-25" })).toMatchObject({
      status: "known",
    });
    const both = { range: late, metrics: ["minutes", "launches"] };
    expect(unwrap(await queryRange(opened.data, plays, both)).map((r) => r.status)).toEqual([
      "known",
      "unknown",
    ]);
    expect(await one(opened, late, "minutes")).toMatchObject({ covered: [late], status: "known" });
  });

  it("adds two origins' counts and answers the later of two readings of one total", async () => {
    const opened = await historyAt();
    const day = "2026-03-10";
    await wrote(opened.writer(here), [
      count("launches", day, 2),
      { metric: "total", kind: "last", value: 50, period: day, at: at("2026-03-10T10:00Z") },
    ]);
    await wrote(opened.writer(there), [
      count("launches", day, 3),
      { metric: "total", kind: "last", value: 60, period: day, at: at("2026-03-10T11:00Z") },
      { metric: "sessions", kind: "sum", value: 1, period: day },
    ]);
    expect((await one(opened, periodRange(day)))?.value).toBe(5);
    expect((await one(opened, periodRange(day), "total"))?.value).toBe(60);
    const both = await ask(opened, periodRange(day), "launches", { entities: ["g1", "g2"] });
    expect(both.map((result) => [result.entity, result.value])).toEqual([
      ["g1", 5],
      ["g2", undefined],
    ]);
  });
});
