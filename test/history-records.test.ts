import { describe, expect, it } from "vitest";
import { type Data, memoryStore } from "../src/index";
import { queryRange, recordWriter } from "../src/history/index";
import { faultyStore } from "../src/testing/index";
import { unwrap } from "./helpers";
import { at, count, handSchedule, here, historyAt, plays, there, wrote } from "./history-helpers";

const march = { from: "2026-03-01", to: "2026-04-01" };

const valueIn = async (data: Parameters<typeof queryRange>[0], metric: string, more = {}) =>
  unwrap(await queryRange(data, plays, { range: march, metrics: [metric], ...more }))[0]?.value;

describe("a history record", () => {
  it("joins by its kind and refuses a value that does not fit it", async () => {
    const { data, writer } = await historyAt();
    const w = writer();
    const day = "2026-03-10";
    await wrote(w, [
      count("launches", day, 2),
      count("launches", day, 3),
      { metric: "minutes", kind: "sum", value: 1.5, period: day },
      { metric: "minutes", kind: "sum", value: 2, period: day },
      { metric: "longest", kind: "max", value: 7, period: day },
      { metric: "longest", kind: "max", value: 4, period: day },
      { metric: "shortest", kind: "min", value: 7, period: day },
      { metric: "shortest", kind: "min", value: 4, period: day },
      { metric: "battery", kind: "last", value: 80, period: day, at: at("2026-03-10T10:00Z") },
      { metric: "battery", kind: "last", value: 60, period: day, at: at("2026-03-10T09:00Z") },
      { metric: "tags", kind: "set", value: ["b", "a"], period: day },
      { metric: "tags", kind: "set", value: ["c", "a"], period: day },
    ]);
    await wrote(w, [count("launches", day, 1)]);
    expect(await valueIn(data, "launches")).toBe(6);
    expect(await valueIn(data, "minutes")).toBe(3.5);
    expect(await valueIn(data, "longest")).toBe(7);
    expect(await valueIn(data, "shortest")).toBe(4);
    expect(await valueIn(data, "battery")).toBe(80);
    expect(await valueIn(data, "tags")).toEqual(["a", "b", "c"]);
    expect(w.record({ metric: "launches", kind: "count", value: -1 })).toMatchObject({
      code: "bad-value",
    });
    expect(w.record({ metric: "tags", kind: "set", value: 3 })).toMatchObject({
      code: "bad-value",
    });
    expect(w.record({ metric: "x", kind: "sum", value: Number.NaN })).toMatchObject({
      code: "bad-value",
    });
    expect(w.record({ ...count("x", "2026-02-30") })).toMatchObject({ code: "bad-period" });
  });

  it("keeps the value written later when two readings share an instant", async () => {
    const { data, writer } = await historyAt();
    const w = writer();
    const reading = (value: number) => ({
      metric: "level",
      kind: "last" as const,
      value,
      period: "2026-03-10",
    });
    await wrote(w, [reading(1), reading(2)]);
    expect(await valueIn(data, "level")).toBe(2);
    await wrote(w, [reading(3)]);
    expect(await valueIn(data, "level")).toBe(3);
  });

  it("persists once per delay, and keeps what a failed write gathered", async () => {
    const faults = faultyStore(memoryStore());
    const { data, clock } = await historyAt(undefined, { store: faults.store });
    const hand = handSchedule();
    let persists = 0;
    const counted: Data = {
      ...data,
      transaction: (gather) => {
        persists += 1;
        return data.transaction(gather);
      },
    };
    const w = recordWriter(counted, plays, { origin: here, clock, delay: 1000, ...hand });
    for (let n = 0; n < 10; n++) unwrap(w.record(count("launches", "2026-03-10")));
    expect(hand.due).toHaveLength(1);
    hand.runAll();
    expect(await valueIn(data, "launches")).toBe(10);
    expect(persists).toBe(1);
    unwrap(w.record(count("launches", "2026-03-10", 5)));
    faults.failWrites("no-space");
    expect(await w.flush()).toMatchObject({ ok: false, code: "no-space" });
    faults.heal();
    unwrap(w.record(count("launches", "2026-03-10", 1)));
    unwrap(await w.close());
    expect(await valueIn(data, "launches")).toBe(16);
    expect(hand.due).toHaveLength(0);
  });

  it("lands before a capture, and the capture carries it", async () => {
    const { data, writer } = await historyAt();
    const w = writer();
    unwrap(w.record(count("launches", "2026-03-10", 4)));
    const captured = unwrap(await data.capture());
    expect(captured.entries["history/plays.json"]).toContain('"value":4');
    const entry = captured.manifest.datasets.find((item) => item.id === "plays");
    expect(entry?.period).toEqual({ from: "2026-03", to: "2026-03" });
  });

  it("writes under its own origin after an import that carries another", async () => {
    const source = await historyAt();
    await wrote(source.writer(there), [count("launches", "2026-03-10", 2)]);
    const file = unwrap(await source.data.exportBackup({ container: "text" }));
    const { data, writer } = await historyAt();
    unwrap(await data.importBackup(file));
    await wrote(writer(here), [count("launches", "2026-03-10", 3)]);
    const segment = unwrap(
      await data.readDocument(plays, { account: "unassigned", id: "2026-03" }),
    );
    const origins = segment?.value.records.map((record) => record.origin.device);
    expect(origins).toEqual(["laptop", "tablet"]);
    expect(await valueIn(data, "launches")).toBe(5);
  });
});
