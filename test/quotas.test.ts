import { describe, expect, it } from "vitest";
import { memoryStore, openData, type Store } from "../src/index";
import { manualClock } from "../src/testing/index";
import { dataset, unwrap } from "./helpers";

describe("measuring", () => {
  it("puts each key's bytes in its place and reads no value", async () => {
    const inner = memoryStore();
    let reads = 0;
    const store: Store = {
      ...inner,
      read: (key) => {
        reads += 1;
        return inner.read(key);
      },
    };
    const { data } = await openData({ product: "app", store, clock: manualClock() });
    data.registerDataset(dataset());
    data.registerDataset(dataset({ id: "empty" }));
    await data.writeDocument(dataset(), { theme: "dark" });
    for (const key of ["_journal", "_staged:0", "_snapshot:1", "_quarantine:x", "stray"]) {
      await inner.write(key, "abc");
    }
    reads = 0;
    const measured = unwrap(await data.measure());
    expect(reads).toBe(0);
    expect(measured).toMatchObject({
      datasets: { settings: 65, empty: 0 },
      journal: 5,
      staging: 5,
      snapshots: 5,
      backups: 0,
      quarantine: 5,
      unclaimed: 5,
    });
    expect(measured.total).toBe(90);
  });
});

describe("a quota", () => {
  const small = dataset({ id: "notes", quota: 150 });

  async function withQuota() {
    const { data } = await openData({ product: "app", store: memoryStore(), clock: manualClock() });
    data.registerDataset(small);
    return data;
  }

  it("refuses a write past it and writes nothing", async () => {
    const data = await withQuota();
    expect((await data.writeDocument(small, { theme: "a" }, { id: "one" })).ok).toBe(true);
    const outcome = await data.writeDocument(small, { theme: "x".repeat(60) }, { id: "two" });
    expect(outcome).toMatchObject({ code: "over-quota", params: { dataset: "notes", quota: 150 } });
    expect(unwrap(await data.listDocuments(small))).toEqual(["one"]);
  });

  it("counts a replaced document once, and never drops one to make room", async () => {
    const data = await withQuota();
    await data.writeDocument(small, { theme: "a".repeat(30) }, { id: "one" });
    expect((await data.writeDocument(small, { theme: "b".repeat(30) }, { id: "one" })).ok).toBe(
      true,
    );
    expect((await data.writeDocument(small, { theme: "c".repeat(30) }, { id: "two" })).ok).toBe(
      false,
    );
    expect(unwrap(await data.readDocument(small, { id: "one" }))?.value.theme).toBe("b".repeat(30));
  });
});
