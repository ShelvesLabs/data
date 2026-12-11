import { describe, expect, it } from "vitest";
import { type Dataset, memoryStore, openData, type Store } from "../src/index";
import { manualClock } from "../src/testing/index";
import { contents, documentsOf, notes, opened, played, settings, unwrap } from "./helpers";

const home = "unassigned";

// A store that refuses snapshot writes while `refusing` is set.
function snapshotless(inner: Store) {
  const state = { refusing: true };
  const store: Store = {
    ...inner,
    write: (key, value) =>
      state.refusing && key.startsWith("_snapshot:")
        ? Promise.resolve({ ok: false, code: "no-space", params: {} })
        : inner.write(key, value),
  };
  return { store, state };
}

async function fileWithout(history: boolean) {
  const { data } = await openData({ product: "app", store: memoryStore(), clock: manualClock() });
  const known: Dataset[] = history ? [settings, notes, played] : [settings, notes];
  for (const dataset of known) data.registerDataset(dataset);
  await data.writeDocument(settings, { theme: "file" });
  await data.writeDocument(notes, { text: "from file" }, { account: home, id: "n1" });
  if (history) await data.writeDocument(played, { text: "file play" }, { account: home, id: "p" });
  return unwrap(await data.exportBackup({ container: "archive" })) as Uint8Array;
}

async function atHome(store?: Store) {
  const opening = await opened(store ? { store } : {});
  const { data } = opening;
  await data.writeDocument(settings, { theme: "home" });
  await data.writeDocument(notes, { text: "home one" }, { account: home, id: "n1" });
  await data.writeDocument(notes, { text: "home two" }, { account: home, id: "n2" });
  await data.writeDocument(played, { text: "home play" }, { account: home, id: "p" });
  return opening;
}

const valueAt = async (store: Store, key: string) =>
  (unwrap(await store.read(key)) as { value: unknown } | undefined)?.value;

describe("an import", () => {
  it("previews by dataset and leaves the current state as it is", async () => {
    const file = await fileWithout(false);
    const { data, store } = await atHome();
    const before = await contents(store);
    const preview = unwrap(await data.inspectBackup(file, { mode: "replace" }));
    expect(preview).toEqual({
      createdAt: "1970-01-01T00:00:00.000Z",
      product: "app",
      datasets: {
        settings: { adds: 0, replaces: 1, keeps: 0, removes: 0, unreadable: 0, conflicts: 1 },
        notes: { adds: 0, replaces: 1, keeps: 0, removes: 1, unreadable: 0, conflicts: 1 },
      },
      unknown: [],
    });
    expect(await contents(store)).toEqual(before);
  });

  it("merges after a safety snapshot, in one commit, with nothing left staged", async () => {
    const file = await fileWithout(false);
    const { data, store } = await atHome();
    const report = unwrap(await data.importBackup(file));
    expect(report).toEqual({
      restored: { settings: 1, notes: 1 },
      skipped: { settings: 0, notes: 0 },
      refused: { settings: 0, notes: 0 },
    });
    const [safety] = unwrap(await data.snapshots.list());
    expect(safety?.kind).toBe("pre-import");
    const keys = Object.keys(await contents(store));
    expect(keys.filter((key) => key.startsWith("_staged:") || key === "_journal")).toEqual([]);
    expect(await valueAt(store, "settings")).toEqual({ theme: "file" });
    expect(await valueAt(store, `notes:${home}:n2`)).toEqual({ text: "home two" });
    const merged = unwrap(await store.read(`notes:${home}:n1`)) as { revision: number };
    expect(merged.revision).toBe(2);
  });

  it("keeps the history a file does not carry, merging or replacing", async () => {
    const file = await fileWithout(false);
    const { data, store } = await atHome();
    unwrap(await data.importBackup(file));
    expect(await valueAt(store, `played:${home}:p`)).toEqual({ text: "home play" });
    unwrap(await data.importBackup(file, { mode: "replace" }));
    expect(await valueAt(store, `played:${home}:p`)).toEqual({ text: "home play" });
    expect(await valueAt(store, `notes:${home}:n2`)).toBeUndefined();
  });

  it("leaves out datasets not asked for and reports those it does not know", async () => {
    const file = await fileWithout(true);
    const { data, store } = await atHome();
    const only = unwrap(await data.importBackup(file, { datasets: ["settings"] }));
    expect(Object.keys(only.restored)).toEqual(["settings"]);
    expect(await valueAt(store, `played:${home}:p`)).toEqual({ text: "home play" });
    const { data: bare } = await openData({ product: "app", store: memoryStore() });
    bare.registerDataset(settings);
    const preview = unwrap(await bare.inspectBackup(file));
    expect(preview.unknown).toEqual(["notes", "played"]);
    expect(unwrap(await bare.importBackup(file)).refused).toEqual({
      settings: 0,
      notes: 1,
      played: 1,
    });
  });

  it("brings the state of the first import when run three times", async () => {
    const file = await fileWithout(true);
    const { data, store } = await atHome();
    unwrap(await data.importBackup(file));
    const first = await documentsOf(store);
    unwrap(await data.importBackup(file));
    const third = unwrap(await data.importBackup(file));
    expect(await documentsOf(store)).toEqual(first);
    expect(third.restored).toEqual({ settings: 0, notes: 0, played: 0 });
  });

  it("refuses a document whose joined value does not validate", async () => {
    const file = await fileWithout(false);
    const { data: strict } = await openData({ product: "app", store: memoryStore() });
    strict.registerDataset(settings);
    strict.registerDataset({ ...notes, reconcile: { merge: () => ({}), replace: () => ({}) } });
    expect(unwrap(await strict.importBackup(file)).refused).toEqual({ settings: 0, notes: 1 });
  });
});

describe("a destructive step", () => {
  it("stops with safety-failed when the snapshot cannot be taken, and goes on when told", async () => {
    const file = await fileWithout(false);
    const { store, state } = snapshotless(memoryStore());
    const { data } = await atHome(store);
    state.refusing = false;
    const point = unwrap(await data.snapshots.create("manual"));
    state.refusing = true;
    const before = await documentsOf(store);
    const steps = [
      () => data.importBackup(file),
      () => data.restore("taken" in point ? point.taken.id : ""),
      () => data.reset(),
    ];
    for (const step of steps) {
      expect(await step()).toMatchObject({
        ok: false,
        code: "safety-failed",
        params: { code: "no-space" },
      });
    }
    expect(await documentsOf(store)).toEqual(before);
    expect(unwrap(await data.reset({ withoutRestorePoint: true }))).toBe(4);
    expect(await documentsOf(store)).toEqual({});
  });
});

describe("a restore", () => {
  it("takes a pre-restore snapshot first and leaves history as it is", async () => {
    const { data, store } = await atHome();
    const point = unwrap(await data.snapshots.create("manual"));
    const id = "taken" in point ? point.taken.id : "";
    await data.writeDocument(settings, { theme: "later" });
    await data.writeDocument(notes, { text: "later" }, { account: home, id: "n3" });
    await data.writeDocument(played, { text: "later play" }, { account: home, id: "p" });
    const report = unwrap(await data.restore(id, { datasets: ["settings"] }));
    expect(report.restored).toEqual({ settings: 1 });
    expect(unwrap(await data.snapshots.list())[0]?.kind).toBe("pre-restore");
    expect(await valueAt(store, "settings")).toEqual({ theme: "home" });
    expect(await valueAt(store, `notes:${home}:n3`)).toEqual({ text: "later" });
    unwrap(await data.restore(id));
    expect(await valueAt(store, `notes:${home}:n3`)).toBeUndefined();
    expect(await valueAt(store, `played:${home}:p`)).toEqual({ text: "later play" });
  });
});

describe("a reset", () => {
  it("removes the datasets asked for after a pre-reset snapshot", async () => {
    const { data, store } = await atHome();
    expect(unwrap(await data.reset({ datasets: ["notes"] }))).toBe(2);
    expect(Object.keys(await documentsOf(store)).sort()).toEqual([
      "played:unassigned:p",
      "settings",
    ]);
    expect(unwrap(await data.snapshots.list())[0]?.kind).toBe("pre-reset");
  });
});
