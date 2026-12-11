import { describe, expect, it } from "vitest";
import { memoryStore, openData, type Store } from "../src/index";
import { faultyStore } from "../src/testing/index";
import { dataset, type Settings, unwrap } from "./helpers";

const v2 = dataset<Settings>({
  id: "prefs",
  scope: "account",
  version: 2,
  migrations: { 1: (value) => ({ theme: (value as { colour: string }).colour }) },
});

const old = (colour: unknown) => ({ version: 1, revision: 3, updatedAt: 9, value: { colour } });

async function stored(store: Store) {
  await store.write("prefs:u1", old("dark"));
  await store.write("prefs:u2", old("light"));
  await store.write("prefs:u3", { version: 1, revision: 1, updatedAt: 0, value: "broken" });
  await store.write("prefsx:u1", old("other"));
  const { data } = await openData({ product: "app", store });
  data.registerDataset(v2);
  return data;
}

const contents = async (store: Store) => {
  const keys = unwrap(await store.list());
  const values = await Promise.all(keys.map(async (key) => [key, unwrap(await store.read(key))]));
  return Object.fromEntries(values);
};

describe("a stored migration", () => {
  it("rewrites each document, keeps the original and leaves what does not read", async () => {
    const store = memoryStore();
    const data = await stored(store);
    expect(unwrap(await data.migrateStored(v2))).toEqual({
      rewritten: ["prefs:u1", "prefs:u2"],
      unreadable: ["prefs:u3"],
    });
    const after = await contents(store);
    expect(after["prefs:u1"]).toEqual({
      version: 2,
      revision: 3,
      updatedAt: 9,
      value: { theme: "dark" },
    });
    expect(after["_preserved:prefs:u1"]).toEqual(old("dark"));
    expect(after["_migrated:prefs"]).toEqual({ version: 2 });
    expect(after["prefsx:u1"]).toEqual(old("other"));
  });

  it("takes a pre-migration snapshot first, and stops when it cannot", async () => {
    const store = memoryStore();
    const data = await stored(store);
    unwrap(await data.migrateStored(v2));
    expect(unwrap(await data.snapshots.list()).map((info) => info.kind)).toEqual(["pre-migration"]);
    const inner = memoryStore();
    await stored(inner);
    const faults = faultyStore(inner);
    const { data: full } = await openData({ product: "app", store: faults.store });
    full.registerDataset(v2);
    faults.failWrites("no-space");
    expect(await full.migrateStored(v2)).toMatchObject({ code: "safety-failed" });
  });

  it("changes nothing when run again on its own output", async () => {
    const store = memoryStore();
    const data = await stored(store);
    await data.migrateStored(v2);
    const first = await contents(store);
    expect(unwrap(await data.migrateStored(v2)).rewritten).toEqual([]);
    expect(await contents(store)).toEqual(first);
  });

  it("writes no marker when cut before it, and a second run only adds the marker", async () => {
    const inner = memoryStore();
    await stored(inner);
    const faults = faultyStore(inner);
    const { data } = await openData({ product: "app", store: faults.store });
    data.registerDataset(v2);
    // Four staged values, the journal, four applied, the journal and staging cleared: then the marker.
    faults.failWrites("unavailable", 13);
    expect((await data.migrateStored(v2, { withoutRestorePoint: true })).ok).toBe(false);
    expect(Object.keys(await contents(inner))).not.toContain("_migrated:prefs");
    faults.heal();
    expect(unwrap(await data.migrateStored(v2, { withoutRestorePoint: true })).rewritten).toEqual(
      [],
    );
    expect((await contents(inner))["_migrated:prefs"]).toEqual({ version: 2 });
  });

  it("keeps the oldest original across two migrations until it is cleared", async () => {
    const store = memoryStore();
    await stored(store);
    await openData({ product: "app", store }).then(({ data }) => {
      data.registerDataset(v2);
      return data.migrateStored(v2);
    });
    const v3 = {
      ...v2,
      version: 3,
      migrations: { ...v2.migrations, 2: (value: unknown) => value },
    };
    const { data } = await openData({ product: "app", store });
    data.registerDataset(v3);
    await data.migrateStored(v3);
    expect((await contents(store))["_preserved:prefs:u1"]).toEqual(old("dark"));
    await data.clearPreserved(v3);
    expect(
      Object.keys(await contents(store)).filter((key) => key.startsWith("_preserved:")),
    ).toEqual([]);
  });
});
