import { describe, expect, it } from "vitest";
import type { Capture } from "../src/index";
import { contents, DAY, notes, opened, settings, unwrap } from "./helpers";

const quarantined = async (store: Parameters<typeof contents>[0]) =>
  Object.keys(await contents(store)).filter((key) => key.startsWith("_quarantine:"));

describe("recovery at start", () => {
  it("finds nothing to do when every dataset reads", async () => {
    const { data } = await opened();
    await data.writeDocument(settings, { theme: "dark" });
    expect(unwrap(await data.recover())).toEqual({ unreadable: [], quarantined: 0, degraded: [] });
  });

  it("keeps at most three copies of what does not read, none older than a week", async () => {
    const { data, store, clock } = await opened();
    for (let day = 0; day <= 8; day += 2) {
      await store.write("settings", { broken: day });
      const report = unwrap(await data.recover());
      expect(report).toMatchObject({ unreadable: ["settings"], quarantined: 1 });
      expect(report.offer).toBeUndefined();
      clock.advance(2 * DAY);
    }
    const copies = await quarantined(store);
    expect(copies).toHaveLength(3);
    const times = copies.map((key) => Number(key.split(":")[1]));
    expect(Math.min(...times)).toBeGreaterThanOrEqual(clock.now() - 2 * DAY - 7 * DAY);
    expect(unwrap(await data.recover())).toMatchObject({ quarantined: 0 });
    expect(unwrap(await data.snapshots.list())).toEqual([]);
  });

  it("offers the newest snapshot that reads, with what was written since, and applies nothing", async () => {
    const { data, store, clock } = await opened();
    await data.writeDocument(notes, { text: "kept" }, { account: "u1", id: "n1" });
    const point = unwrap(await data.snapshots.create("manual"));
    clock.advance(DAY);
    await data.writeDocument(notes, { text: "newer" }, { account: "u1", id: "n2" });
    await store.write("notes:u1:n1", "broken");
    const before = await contents(store);
    const report = unwrap(await data.recover());
    expect(report).toMatchObject({
      unreadable: ["notes"],
      quarantined: 1,
      degraded: [],
      offer: { datasets: ["notes"], changedSince: 1 },
    });
    expect(report.offer?.snapshot.id).toBe("taken" in point ? point.taken.id : "");
    const after = await contents(store);
    expect(after["notes:u1:n1"]).toBe("broken");
    expect(after.settings).toBeUndefined();
    expect(Object.keys(after).length).toBe(Object.keys(before).length + 1);
  });

  it("goes on degraded when no snapshot reads, and an import still works", async () => {
    const { data: source } = await opened();
    await source.writeDocument(settings, { theme: "saved" });
    const file = unwrap(await source.exportBackup({ container: "text" }));
    const { data, store } = await opened();
    await data.snapshots.create("manual");
    const [only] = unwrap(await data.snapshots.list());
    await store.write(`_snapshot:${only?.id}`, "broken");
    await store.write("settings", "broken");
    const report = unwrap(await data.recover(["settings"]));
    expect(report).toMatchObject({ unreadable: ["settings"], degraded: ["settings"] });
    expect(report.offer).toBeUndefined();
    unwrap(await data.importBackup(file));
    const [safety] = unwrap(await data.snapshots.list());
    expect(safety?.kind).toBe("pre-import");
    const point = unwrap(await store.read(`_snapshot:${safety?.id}`)) as Capture;
    expect(point.manifest.complete).toEqual(["settings"]);
    expect(unwrap(await data.readDocument(settings))?.value).toEqual({ theme: "saved" });
  });
});
