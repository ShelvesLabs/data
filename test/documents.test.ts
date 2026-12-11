import { describe, expect, it } from "vitest";
import { type Dataset, memoryStore, openData, type Store } from "../src/index";
import { manualClock } from "../src/testing/index";
import { dataset, type Settings, unwrap } from "./helpers";

const record = (version: number, value: unknown, revision = 1) => ({
  version,
  revision,
  updatedAt: 0,
  value,
});

// Version 1 kept a colour name, 2 a pair, 3 the theme the reader wants.
const v3 = dataset<Settings>({
  version: 3,
  migrations: {
    1: (value) => ({ dark: (value as { colour: string }).colour === "black" }),
    2: (value) => ({ theme: (value as { dark: boolean }).dark ? "dark" : "light" }),
  },
});

async function opened(more: Partial<Dataset<Settings>> = {}, store: Store = memoryStore()) {
  const clock = manualClock({ at: 1_000 });
  const { data } = await openData({ product: "app", store, clock });
  const settings = { ...v3, ...more };
  data.registerDataset(settings);
  return { data, store, clock, settings };
}

describe("reading a document", () => {
  it("migrates it step by step and leaves the stored value as it was", async () => {
    const { data, store, settings } = await opened();
    await store.write("settings", record(1, { colour: "black" }));
    const read = unwrap(await data.readDocument(settings));
    expect(read).toEqual({
      value: { theme: "dark" },
      revision: 1,
      updatedAt: 0,
      version: 1,
      newer: false,
    });
    expect(unwrap(await store.read("settings"))).toEqual(record(1, { colour: "black" }));
  });

  it("answers missing-migration for a version with no step", async () => {
    const { data, store, settings } = await opened({
      migrations: { 2: v3.migrations?.[2] ?? String },
    });
    await store.write("settings", record(1, { colour: "black" }));
    expect(await data.readDocument(settings)).toMatchObject({
      code: "missing-migration",
      params: { dataset: "settings", from: 1 },
    });
  });

  it("answers unreadable for a value that fails validation, never the default", async () => {
    const { data, store, settings } = await opened();
    await store.write("settings", record(3, { theme: 7 }));
    expect(await data.readDocument(settings)).toMatchObject({ ok: false, code: "unreadable" });
    await store.write("settings", "not a record");
    expect(await data.readDocument(settings)).toMatchObject({ ok: false, code: "unreadable" });
    expect(unwrap(await store.read("settings"))).toBe("not a record");
  });

  it("answers nothing for a document never written", async () => {
    const { data, settings } = await opened();
    expect(await data.readDocument(settings)).toEqual({ ok: true, value: undefined });
  });

  it("reads a newer version as far as it validates and never writes it", async () => {
    const { data, store, settings } = await opened();
    await store.write("settings", record(4, { theme: "dark", font: "big" }));
    expect(unwrap(await data.readDocument(settings))).toMatchObject({ newer: true, version: 4 });
    expect(await data.writeDocument(settings, { theme: "light" })).toMatchObject({
      code: "newer-schema",
    });
    expect(unwrap(await store.read("settings"))).toEqual(record(4, { theme: "dark", font: "big" }));
  });
});

describe("writing a document", () => {
  it("stores the version, the next revision and the clock's time", async () => {
    const { data, store, clock, settings } = await opened();
    await data.writeDocument(settings, { theme: "dark" });
    clock.advance(500);
    expect(await data.writeDocument(settings, { theme: "light" })).toEqual({
      ok: true,
      value: { revision: 2, updatedAt: 1_500 },
    });
    expect(unwrap(await store.read("settings"))).toEqual({
      version: 3,
      revision: 2,
      updatedAt: 1_500,
      value: { theme: "light" },
    });
  });

  it("refuses a value the dataset would not read back", async () => {
    const { data, settings } = await opened();
    const bad = { theme: 1 } as unknown as Settings;
    expect(await data.writeDocument(settings, bad)).toMatchObject({ code: "invalid-value" });
  });

  it("writes over a stored value that no longer reads", async () => {
    const { data, store, settings } = await opened();
    await store.write("settings", "garbage");
    expect((await data.writeDocument(settings, { theme: "dark" })).ok).toBe(true);
  });

  it("removes a document", async () => {
    const { data, settings } = await opened();
    await data.writeDocument(settings, { theme: "dark" });
    await data.removeDocument(settings);
    expect(unwrap(await data.readDocument(settings))).toBeUndefined();
  });
});

describe("a collection", () => {
  const notes = dataset<Settings>({ id: "notes", scope: "account" });

  async function withNotes() {
    const { data, store, settings } = await opened();
    data.registerDataset(notes);
    return { data, store, settings };
  }

  it("keeps documents under ids per account", async () => {
    const { data, store } = await withNotes();
    await data.writeDocument(notes, { theme: "a" }, { account: "u1", id: "n2" });
    await data.writeDocument(notes, { theme: "b" }, { account: "u1", id: "n1" });
    await data.writeDocument(notes, { theme: "c" }, { account: "u2", id: "n3" });
    await data.writeDocument(notes, { theme: "d" }, { account: "u1" });
    expect(unwrap(await data.listDocuments(notes, { account: "u1" }))).toEqual(["n1", "n2"]);
    expect(unwrap(await store.list())).toContain("notes:u1:n2");
  });

  it("refuses a write older than the stored revision", async () => {
    const { data } = await withNotes();
    const place = { account: "u1", id: "n1" };
    await data.writeDocument(notes, { theme: "a" }, { ...place, revision: 5 });
    expect(
      await data.writeDocument(notes, { theme: "b" }, { ...place, revision: 4 }),
    ).toMatchObject({
      code: "stale-revision",
      params: { revision: 5 },
    });
    expect((await data.writeDocument(notes, { theme: "c" }, { ...place, revision: 5 })).ok).toBe(
      true,
    );
  });

  it("refuses a place that does not fit the dataset's scope", async () => {
    const { data, settings } = await withNotes();
    const refusals = await Promise.all([
      data.writeDocument(notes, { theme: "a" }, { id: "n1" }),
      data.readDocument(notes, { account: "u:1" }),
      data.readDocument(settings, { account: "u1" }),
      data.listDocuments(notes),
      data.removeDocument(notes, { account: "u1", id: "x".repeat(65) }),
    ]);
    expect(refusals.map((r) => !r.ok && r.code)).toEqual(Array(5).fill("invalid-key"));
  });
});

describe("calls on one store", () => {
  it("run in call order, so a slow read answers the value before the next write", async () => {
    const inner = memoryStore();
    const slow: Store = {
      ...inner,
      read: async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return inner.read(key);
      },
    };
    const { data, settings } = await opened({}, slow);
    await data.writeDocument(settings, { theme: "dark" });
    const [read] = await Promise.all([
      data.readDocument(settings),
      data.writeDocument(settings, { theme: "light" }),
    ]);
    expect(unwrap(read)?.value).toEqual({ theme: "dark" });
  });
});
