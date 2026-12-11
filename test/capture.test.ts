import { describe, expect, it } from "vitest";
import type { Capture } from "../src/index";
import { notes, opened, settings, unwrap } from "./helpers";

const rows = (capture: Capture, path: string) => JSON.parse(capture.entries[path] ?? "[]");

describe("a capture", () => {
  it("takes the writes asked before it and none asked after", async () => {
    const { data } = await opened({ account: () => "u1" });
    let gathered = "";
    data.beforeCapture(async () => {
      await data.writeDocument(notes, { text: gathered }, { account: "u1", id: "late" });
    });
    gathered = "flushed";
    void data.writeDocument(settings, { theme: "dark" });
    void data.writeDocument(notes, { text: "a" }, { account: "u1", id: "n1" });
    const taken = data.capture();
    const after = data.transaction((t) => {
      t.write(settings, { theme: "light" });
      t.write(notes, { text: "b" }, { account: "u1", id: "n2" });
    });
    const captured = unwrap(await taken);
    await after;
    expect(rows(captured, "documents/settings.json")[0].value).toEqual({ theme: "dark" });
    const ids = rows(captured, "documents/notes.json").map((row: { id: string }) => row.id);
    expect(ids.sort()).toEqual(["late", "n1"]);
    expect(captured.manifest.watermark).toBe(3);
  });

  it("fails on an essential dataset that does not read, unless asked for a partial one", async () => {
    const { data, store } = await opened();
    await data.writeDocument(settings, { theme: "dark" });
    await store.write("notes:unassigned:n1", "broken");
    expect(await data.capture()).toMatchObject({
      ok: false,
      code: "incomplete",
      params: { datasets: "notes" },
    });
    const partial = unwrap(await data.capture({ partial: true }));
    expect(partial.manifest.complete).toEqual(["notes"]);
    expect(partial.manifest.datasets.map((entry) => entry.id)).toEqual(["settings", "played"]);
  });

  it("takes the active account by default and every account when asked", async () => {
    const { data } = await opened({ account: () => "u1" });
    await data.writeDocument(notes, { text: "one" }, { account: "u1", id: "n" });
    await data.writeDocument(notes, { text: "two" }, { account: "u2", id: "n" });
    const own = unwrap(await data.capture());
    expect(own.manifest.scope).toEqual({ account: "u1" });
    expect(rows(own, "documents/notes.json")).toHaveLength(1);
    const all = unwrap(await data.capture({ all: true }));
    expect(all.manifest.scope).toBe("all");
    expect(rows(all, "documents/notes.json")).toHaveLength(2);
    const other = unwrap(await data.capture({ account: "u2" }));
    expect(rows(other, "documents/notes.json")[0].value).toEqual({ text: "two" });
  });

  it("names the product and the time, and puts history in its own folder", async () => {
    const { data } = await opened();
    const { manifest } = unwrap(await data.capture());
    expect(manifest).toMatchObject({
      format: "shelveslabs-backup",
      formatVersion: 1,
      product: "app",
      createdAt: "1970-01-02T00:00:00.000Z",
      scope: { account: "unassigned" },
      complete: true,
    });
    expect(manifest.datasets.map((entry) => entry.path)).toEqual([
      "documents/settings.json",
      "documents/notes.json",
      "history/played.json",
    ]);
  });
});
