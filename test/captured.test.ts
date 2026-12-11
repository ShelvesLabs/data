import { describe, expect, it } from "vitest";
import { type Capture, openData } from "../src/index";
import { contents, dataset, notes, opened, settings, unwrap } from "./helpers";

async function exported() {
  const { data, store } = await opened();
  await data.writeDocument(settings, { theme: "dark" });
  await data.writeDocument(notes, { text: "hello" }, { account: "unassigned", id: "n1" });
  const text = unwrap(await data.exportBackup({ container: "text" })) as string;
  return { data, store, text, capture: JSON.parse(text) as Capture };
}

const hello = {
  account: "unassigned",
  id: "n1",
  value: { text: "hello" },
  revision: 1,
  updatedAt: 86_400_000,
  version: 1,
  newer: false,
};

describe("a backup's documents", () => {
  it("read as a read gives them, with the store untouched", async () => {
    const { data, store, text } = await exported();
    const before = await contents(store);
    const read = unwrap(await data.backupDocuments(text, notes));
    expect(read).toEqual({ documents: [hello], unreadable: 0 });
    expect(unwrap(await data.backupDocuments(text, settings)).documents).toMatchObject([
      { value: { theme: "dark" } },
    ]);
    expect(await contents(store)).toEqual(before);
  });

  it("migrate to the dataset's version here, and none come of a dataset the file lacks", async () => {
    const { text } = await exported();
    const { data } = await openData({ store: (await opened()).store, product: "app" });
    const newer = dataset({
      version: 2,
      migrations: { 1: (value) => ({ ...(value as object), v: 2 }) },
    });
    const absent = dataset({ id: "absent" });
    data.registerDataset(newer);
    data.registerDataset(absent);
    const read = unwrap(await data.backupDocuments(text, newer));
    expect(read.documents).toMatchObject([{ value: { theme: "dark", v: 2 }, version: 1 }]);
    expect(unwrap(await data.backupDocuments(text, absent))).toEqual({
      documents: [],
      unreadable: 0,
    });
  });

  it("count what does not read, and refuse an entry that is not a list or a file that does not verify", async () => {
    const { data, capture } = await exported();
    const path = "documents/notes.json";
    const rows = [hello, { ...hello, id: "a:b" }, { ...hello, value: 1 }, "row"];
    const odd = { ...capture, entries: { ...capture.entries, [path]: JSON.stringify(rows) } };
    expect(unwrap(await data.backupDocuments(odd, notes)).unreadable).toBe(3);
    const broken = { ...capture, entries: { ...capture.entries, [path]: "{" } };
    expect(await data.backupDocuments(broken, notes)).toMatchObject({ code: "bad-entry" });
    const foreign = { ...capture, manifest: { ...capture.manifest, product: "other" } };
    expect(await data.backupDocuments(JSON.stringify(foreign), notes)).toMatchObject({
      code: "wrong-product",
    });
    await expect(data.backupDocuments(capture, dataset({ id: "other" }))).rejects.toThrow(
      "unknown-dataset",
    );
  });
});

describe("a snapshot's documents", () => {
  it("are the ones it was taken with, and an unknown snapshot is named", async () => {
    const { data } = await exported();
    const created = unwrap(await data.snapshots.create("manual"));
    const id = "taken" in created ? created.taken.id : "";
    await data.writeDocument(notes, { text: "later" }, { account: "unassigned", id: "n2" });
    const read = unwrap(await data.snapshots.documents(id, notes));
    expect(read).toEqual({ documents: [hello], unreadable: 0 });
    expect(await data.snapshots.documents("missing", notes)).toMatchObject({
      code: "unknown-snapshot",
      params: { id: "missing" },
    });
  });
});
