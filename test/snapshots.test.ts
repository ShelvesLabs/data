import { describe, expect, it } from "vitest";
import { memoryStore, type SnapshotKind, type SnapshotTaken, type Store } from "../src/index";
import { faultyStore } from "../src/testing/index";
import { DAY, opened, settings, unwrap } from "./helpers";

const taken = (outcome: SnapshotTaken) => {
  if (!("taken" in outcome)) throw new Error(`skipped: ${outcome.skipped}`);
  return outcome.taken;
};

// A store that answers every snapshot it holds with other contents.
function misreading(inner: Store): Store {
  return {
    ...inner,
    read: async (key) => {
      const read = await inner.read(key);
      if (!read.ok || !key.startsWith("_snapshot:") || key === "_snapshot:index") return read;
      return { ok: true, value: { manifest: {}, entries: {} } };
    },
  };
}

describe("a snapshot", () => {
  it("keeps what each kind was taken with, and nothing is taken on its own", async () => {
    const { data, clock } = await opened();
    const kinds: SnapshotKind[] = [
      "manual",
      "automatic",
      "pre-import",
      "pre-restore",
      "pre-migration",
      "pre-reset",
      "pre-operation",
      "checkpoint",
    ];
    const infos = [];
    for (const kind of kinds) {
      await data.writeDocument(settings, { theme: kind });
      infos.push(taken(unwrap(await data.snapshots.create(kind, { themes: 1 }))));
    }
    expect(infos.map((info) => info.kind)).toEqual(kinds);
    expect(infos[7]).toMatchObject({ createdAt: DAY, watermark: 8, counts: { themes: 1 } });
    expect(infos[7]?.id).toMatch(/^[0-9a-f]{16}$/);
    expect(infos[7]?.size).toBeGreaterThan(0);
    // Every kind but manual counts among the five automatic ones kept.
    const list = unwrap(await data.snapshots.list());
    expect(list.map((info) => info.kind)).toEqual([...kinds.slice(3).reverse(), "manual"]);
    clock.advance(60 * 60 * 1000);
    expect(unwrap(await data.snapshots.list())).toEqual(list);
  });

  it("fails when the write fails or reads back different, and lists nothing", async () => {
    const faults = faultyStore(memoryStore());
    const { data } = await opened({ store: faults.store });
    faults.failWrites("no-space");
    expect(await data.snapshots.create("manual")).toMatchObject({ ok: false, code: "no-space" });
    faults.heal();
    expect(unwrap(await data.snapshots.list())).toEqual([]);

    const { data: other } = await opened({ store: misreading(memoryStore()) });
    expect(await other.snapshots.create("manual")).toMatchObject({ ok: false, code: "corrupt" });
    expect(unwrap(await other.snapshots.list())).toEqual([]);
  });

  it("keeps five automatic ones and every manual one", async () => {
    const { data } = await opened();
    const kinds = "MAAMAAMAAA";
    for (const [step, mark] of [...kinds].entries()) {
      await data.writeDocument(settings, { theme: `t${step}` });
      unwrap(await data.snapshots.create(mark === "M" ? "manual" : "automatic"));
    }
    const list = unwrap(await data.snapshots.list());
    expect(list.filter((info) => info.kind === "manual")).toHaveLength(3);
    expect(list.filter((info) => info.kind === "automatic")).toHaveLength(5);
    const store = await data.store.list();
    expect(unwrap(store).filter((key) => key.startsWith("_snapshot:"))).toHaveLength(9);
  });

  it("puts the new one first, read back whole, when the newest kept no longer reads", async () => {
    const { data, store } = await opened();
    for (let step = 0; step < 5; step++) {
      await data.writeDocument(settings, { theme: `t${step}` });
      await data.snapshots.create("automatic");
    }
    const [newest] = unwrap(await data.snapshots.list());
    await store.write(`_snapshot:${newest?.id}`, "broken");
    await data.writeDocument(settings, { theme: "last" });
    const next = taken(unwrap(await data.snapshots.create("automatic")));
    const list = unwrap(await data.snapshots.list());
    expect(list[0]?.id).toBe(next.id);
    expect(list).toHaveLength(5);
    expect((await data.restore(next.id)).ok).toBe(true);
  });

  it("leaves out an automatic one within the minimum gap or with nothing changed", async () => {
    const { data, clock } = await opened({ snapshots: { minimumGap: DAY } });
    taken(unwrap(await data.snapshots.create("automatic")));
    await data.writeDocument(settings, { theme: "dark" });
    expect(unwrap(await data.snapshots.create("automatic"))).toEqual({ skipped: "too-soon" });
    clock.advance(DAY);
    taken(unwrap(await data.snapshots.create("automatic")));
    clock.advance(DAY);
    expect(unwrap(await data.snapshots.create("automatic"))).toEqual({ skipped: "unchanged" });
    taken(unwrap(await data.snapshots.create("manual")));
    expect(unwrap(await data.snapshots.list())).toHaveLength(3);
  });

  it("warns past the size without removing a manual one", async () => {
    const { data } = await opened({ snapshots: { warnAt: 1000 } });
    await data.writeDocument(settings, { theme: "dark" });
    for (let step = 0; step < 3; step++) unwrap(await data.snapshots.create("manual"));
    const last = unwrap(await data.snapshots.create("manual"));
    expect(last).toMatchObject({ warning: { size: expect.any(Number) } });
    expect(unwrap(await data.snapshots.list())).toHaveLength(4);
  });

  it("is removed only when asked, and an unknown one is named", async () => {
    const { data } = await opened();
    const one = taken(unwrap(await data.snapshots.create("manual")));
    unwrap(await data.snapshots.remove(one.id));
    expect(unwrap(await data.snapshots.list())).toEqual([]);
    expect(await data.snapshots.remove(one.id)).toMatchObject({ code: "unknown-snapshot" });
    expect(await data.restore(one.id)).toMatchObject({ code: "unknown-snapshot" });
  });
});
