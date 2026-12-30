import { describe, expect, it } from "vitest";
import { done, type ErrorCode, fail } from "../src/errors";
import {
  type Dataset,
  fileStore,
  keyValueStore,
  memoryStore,
  openData,
  type Store,
} from "../src/index";
import { commitChanges } from "../src/journal";
import { faultyStore, memoryBackend, memoryKeyValue } from "../src/testing/index";
import { contents, dataset, listingKeyValue, type Settings, unwrap } from "./helpers";

const parts = dataset<Settings>({ id: "parts" });
const ids = ["a", "b", "c"];
// Staging three values, the journal, applying three, then clearing the journal and the staging.
const STEPS = 11;

async function seeded(store: Store) {
  const { data } = await openData({ product: "app", store });
  data.registerDataset(parts);
  for (const id of ids) await data.writeDocument(parts, { theme: "old" }, { id });
  return data;
}

const writeAll =
  (theme: string) =>
  (t: { write: (d: Dataset<Settings>, v: Settings, p: { id: string }) => void }) => {
    for (const id of ids) t.write(parts, { theme }, { id });
  };

async function themes(store: Store) {
  const opened = await openData({ product: "app", store });
  opened.data.registerDataset(parts);
  const reads = await Promise.all(ids.map((id) => opened.data.readDocument(parts, { id })));
  return { recovery: opened.recovery, themes: reads.map((r) => unwrap(r)?.value.theme) };
}

const leftovers = async (store: Store) =>
  unwrap(await store.list()).filter((key) => key.startsWith("_"));

async function cutAt(inner: Store, cut: number) {
  const faults = faultyStore(inner);
  const data = await seeded(inner);
  const opened = await openData({ product: "app", store: faults.store });
  opened.data.registerDataset(parts);
  faults.failWrites("unavailable", cut);
  const outcome = await opened.data.transaction(writeAll("new"));
  return { outcome, data };
}

describe.each([
  ["memory", () => memoryStore()],
  ["key-value", () => keyValueStore(memoryKeyValue(), "app")],
  ["listing key-value", () => keyValueStore(listingKeyValue(), "app")],
])("a transaction over the %s store", (_, create) => {
  it("lands whole or not at all, wherever it is cut", async () => {
    const seen = [];
    for (let cut = 0; cut <= STEPS; cut++) {
      const inner = create();
      const { outcome } = await cutAt(inner, cut);
      const after = await themes(inner);
      seen.push([cut, outcome.ok, unwrap(after.recovery), after.themes.join()]);
      expect(await leftovers(inner)).toEqual([]);
    }
    const old = "old,old,old";
    const fresh = "new,new,new";
    expect(seen).toEqual([
      ...[0, 1, 2, 3].map((cut) => [cut, false, "none", old]),
      ...[4, 5, 6, 7].map((cut) => [cut, false, "finished", fresh]),
      ...[8, 9, 10, 11].map((cut) => [cut, true, "none", fresh]),
    ]);
  });

  it("rolls back a journal whose staged value changed or went missing", async () => {
    for (const spoil of [
      (s: Store) => s.write("_staged:1", { tampered: true }),
      (s: Store) => s.remove("_staged:0"),
      (s: Store) => s.write("_journal", "unreadable"),
    ]) {
      const inner = create();
      await cutAt(inner, 4);
      await spoil(inner);
      expect(await themes(inner)).toEqual({
        recovery: { ok: true, value: "rolled-back" },
        themes: ["old", "old", "old"],
      });
      expect(await leftovers(inner)).toEqual([]);
    }
  });

  it("undoes the applied part of a cut commit whose staged value changed", async () => {
    for (const cut of [5, 6]) {
      const inner = create();
      await cutAt(inner, cut);
      await inner.write("_staged:2", { tampered: true });
      expect(await themes(inner)).toEqual({
        recovery: { ok: true, value: "rolled-back" },
        themes: ["old", "old", "old"],
      });
      expect(await leftovers(inner)).toEqual([]);
    }
  });
});

describe("transactions of one consumer", () => {
  it("run in call order, and a failed one does not stop the next", async () => {
    const data = await seeded(memoryStore());
    const bad = { theme: 1 } as unknown as Settings;
    const outcomes = await Promise.all([
      data.transaction((t) => t.write(parts, { theme: "first" }, { id: "a" })),
      data.transaction((t) => {
        t.write(parts, { theme: "second" }, { id: "a" });
        t.write(parts, bad, { id: "b" });
      }),
      data.transaction((t) => t.write(parts, { theme: "third" }, { id: "b" })),
    ]);
    expect(outcomes.map((o) => o.ok)).toEqual([true, false, true]);
    const read = await Promise.all(["a", "b"].map((id) => data.readDocument(parts, { id })));
    expect(read.map((r) => unwrap(r)?.value.theme)).toEqual(["first", "third"]);
  });

  it("keep the second of two writes to one key", async () => {
    const data = await seeded(memoryStore());
    await data.transaction((t) => {
      t.write(parts, { theme: "one" }, { id: "a" });
      t.write(parts, { theme: "two" }, { id: "a" });
      t.remove(parts, { id: "c" });
    });
    expect(unwrap(await data.readDocument(parts, { id: "a" }))?.value.theme).toBe("two");
    expect(unwrap(await data.readDocument(parts, { id: "c" }))).toBeUndefined();
  });

  it("read as before a commit that failed part way, then and once it is undone", async () => {
    const inner = memoryStore();
    const faults = faultyStore(inner);
    await seeded(inner);
    const { data } = await openData({ product: "app", store: faults.store });
    data.registerDataset(parts);
    faults.failWrites("unavailable", 5);
    expect((await data.transaction(writeAll("new"))).ok).toBe(false);
    const first = () => data.readDocument(parts, { id: "a" });
    expect(unwrap(await first())?.value.theme).toBe("old");
    faults.heal();
    expect(unwrap(await first())?.value.theme).toBe("old");
    expect(await leftovers(inner)).toEqual([]);
  });

  it("write the journal once for ten keys", async () => {
    const inner = memoryStore();
    const written: string[] = [];
    const counted: Store = {
      ...inner,
      write: (key, value) => {
        written.push(key);
        return inner.write(key, value);
      },
    };
    const { data } = await openData({ product: "app", store: counted });
    data.registerDataset(parts);
    await data.transaction((t) => {
      for (let n = 0; n < 10; n++) t.write(parts, { theme: "x" }, { id: `p${n}` });
    });
    expect(written.filter((key) => key === "_journal")).toHaveLength(1);
    expect(written.filter((key) => key.startsWith("_staged:"))).toHaveLength(10);
  });

  it("leave an empty one without a journal", async () => {
    const faults = faultyStore(memoryStore());
    const { data } = await openData({ product: "app", store: faults.store });
    expect(await data.transaction(() => {})).toEqual({ ok: true, value: undefined });
    expect(faults.changes()).toBe(0);
  });
});

describe("a commit whose earlier value does not read", () => {
  const unreadable = (code: ErrorCode) => {
    const inner = memoryStore();
    const store: Store = {
      ...inner,
      read: (key) => (key === "a" ? Promise.resolve(fail(code)) : inner.read(key)),
    };
    return { inner, store };
  };

  it("still writes over a corrupt one", async () => {
    const { inner, store } = unreadable("corrupt");
    expect(await commitChanges(store, [{ key: "a", value: 1 }])).toEqual(done);
    expect(await contents(inner)).toEqual({ a: 1 });
  });

  it("answers unconfirmed when nothing says whether the journal went", async () => {
    const inner = memoryStore();
    let away = false;
    const store: Store = {
      ...inner,
      read: (key) => (away ? Promise.resolve(fail("unavailable")) : inner.read(key)),
      remove: async (key) => {
        await inner.remove(key);
        away = true;
        return fail("unavailable");
      },
    };
    expect(await commitChanges(store, [{ key: "a", value: 1 }])).toMatchObject({
      code: "unconfirmed",
    });
    expect((await contents(inner)).a).toBe(1);
  });

  it("stops before staging anything when the store fails", async () => {
    const { inner, store } = unreadable("unavailable");
    const changes = [
      { key: "b", value: 2 },
      { key: "a", value: 1 },
    ];
    expect(await commitChanges(store, changes)).toMatchObject({ code: "unavailable" });
    expect(await contents(inner)).toEqual({});
  });
});

describe("a transaction over the file store", () => {
  it("goes to the backend as one commit, and opening asks the backend to recover", async () => {
    const backend = memoryBackend();
    const methods: string[] = [];
    const store = fileStore((method, args) => {
      methods.push(method);
      return backend.call(method, args);
    }, "/data/app");
    const { data, recovery } = await openData({ product: "app", store });
    data.registerDataset(parts);
    await data.transaction(writeAll("new"));
    expect(unwrap(recovery)).toBe("none");
    expect(methods.filter((m) => m === "data_commit" || m === "data_open")).toEqual([
      "data_open",
      "data_commit",
    ]);
    expect(unwrap(await data.readDocument(parts, { id: "b" }))?.value.theme).toBe("new");
  });
});
