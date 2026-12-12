import { describe, expect, it } from "vitest";
import type { Capture } from "../src/index";
import { notes, opened, settings, unwrap } from "./helpers";
import { type Member, zipOf } from "./zips";

async function exported() {
  const { data } = await opened();
  await data.writeDocument(settings, { theme: "dark" });
  await data.writeDocument(notes, { text: "hello" }, { account: "unassigned", id: "n1" });
  const text = unwrap(await data.exportBackup({ container: "text" })) as string;
  return { data, text, capture: JSON.parse(text) as Capture };
}

const archived = (capture: Capture, more: readonly Member[] = []) =>
  zipOf([
    { path: "manifest.json", data: JSON.stringify(capture.manifest) },
    ...Object.entries(capture.entries).map(([path, data]) => ({ path, data })),
    ...more,
  ]);

const refusal = async (file: Uint8Array | string) => {
  const { data } = await opened();
  const outcome = await data.importBackup(file);
  return outcome.ok ? "ok" : outcome.code;
};

describe("a backup file", () => {
  it("holds the same capture in both containers, told apart by the first byte", async () => {
    const { data, text } = await exported();
    const archive = unwrap(await data.exportBackup({ container: "archive" })) as Uint8Array;
    expect(text[0]).toBe("{");
    expect(archive[0]).toBe(0x50);
    const fromText = unwrap(await data.previewImport(text));
    expect(unwrap(await data.previewImport(archive))).toEqual(fromText);
    expect(fromText.datasets.settings).toMatchObject({ keeps: 1, adds: 0 });
  });

  it("is written whole every time, with each entry as canonical text", async () => {
    const { data, text, capture } = await exported();
    expect(unwrap(await data.exportBackup({ container: "text" }))).toBe(text);
    const notesEntry = capture.entries["documents/notes.json"] ?? "";
    expect(notesEntry).toBe(
      '[{"account":"unassigned","id":"n1","revision":1,"updatedAt":86400000,"value":{"text":"hello"},"version":1}]',
    );
  });

  it("is not written when an essential dataset does not read", async () => {
    const { data, store } = await opened();
    await store.write("settings", { version: 1 });
    expect(await data.exportBackup({ container: "archive" })).toMatchObject({
      ok: false,
      code: "incomplete",
    });
  });

  it("reads entries other tools compressed", async () => {
    const { capture } = await exported();
    const files = Object.entries(capture.entries).map(([path, data]) => ({
      path,
      data,
      deflate: true,
    }));
    const manifest = {
      path: "manifest.json",
      data: JSON.stringify(capture.manifest),
      deflate: true,
    };
    const { data } = await opened();
    expect((await data.importBackup(zipOf([manifest, ...files]))).ok).toBe(true);
  });

  it("still reads after the snapshots rotate", async () => {
    const { data, text } = await exported();
    for (let step = 0; step < 7; step++) {
      await data.writeDocument(settings, { theme: `t${step}` });
      await data.snapshots.create("automatic");
    }
    expect((await data.previewImport(text)).ok).toBe(true);
  });
});

describe("an import", () => {
  it("refuses a file over the size and a ZIP bomb, honest or lying", async () => {
    const { capture } = await exported();
    const { data } = await opened();
    expect(await data.importBackup(archived(capture), { maxBytes: 100 })).toMatchObject({
      code: "too-large",
    });
    const zeros = new Uint8Array(4 << 20);
    const bomb = { path: "documents/bomb.json", data: zeros, deflate: true };
    expect(await refusal(archived(capture, [bomb]))).toBe("too-large");
    expect(await refusal(archived(capture, [{ ...bomb, claimed: 1000 }]))).toBe("too-large");
    const wide = { path: "a.json", data: "x", claimed: 40 << 20 };
    expect(await refusal(archived(capture, [wide, { ...wide, path: "b.json" }]))).toBe("too-large");
  });

  it("refuses a broken stream and too many entries", async () => {
    const { capture } = await exported();
    const replaced = (path: string, member: Partial<Member>) =>
      zipOf([
        { path: "manifest.json", data: JSON.stringify(capture.manifest) },
        ...Object.entries(capture.entries).map(([at, data]) =>
          at === path ? { path, data, ...member } : { path: at, data },
        ),
      ]);
    const notesPath = "documents/notes.json";
    expect(await refusal(replaced(notesPath, { packed: new Uint8Array([0xff, 0xff]) }))).toBe(
      "bad-entry",
    );
    expect(await refusal(replaced(notesPath, { data: new Uint8Array([0xff, 0xfe]) }))).toBe(
      "bad-entry",
    );
    const many = Array.from({ length: 1001 }, (_, at) => ({ path: `e${at}.json`, data: "" }));
    expect(await refusal(archived(capture, many))).toBe("too-large");
  });

  it("refuses paths outside the file, links and duplicates", async () => {
    const { capture } = await exported();
    const entry = (path: string, more: Partial<Member> = {}) =>
      archived(capture, [{ path, data: "[]", ...more }]);
    expect(await refusal(entry("../escape.json"))).toBe("bad-path");
    expect(await refusal(entry("/etc/passwd"))).toBe("bad-path");
    expect(await refusal(entry("C:/autoexec.bat"))).toBe("bad-path");
    expect(await refusal(entry("documents\\x.json"))).toBe("bad-path");
    expect(await refusal(entry("link.json", { unixMode: 0o120777 }))).toBe("bad-path");
    expect(await refusal(entry("documents/settings.json"))).toBe("bad-entry");
    expect(await refusal(entry("locked.json", { flags: 1 }))).toBe("bad-entry");
  });

  it("refuses entries the manifest does not list, misses or does not match", async () => {
    const { capture } = await exported();
    const text = (entries: Record<string, string>) => JSON.stringify({ ...capture, entries });
    const { "documents/notes.json": _, ...missing } = capture.entries;
    expect(await refusal(text({ ...capture.entries, "extra.json": "[]" }))).toBe("bad-entry");
    expect(await refusal(text(missing))).toBe("bad-entry");
    expect(await refusal(text({ ...capture.entries, "documents/notes.json": "[]" }))).toBe(
      "checksum",
    );
    expect(await refusal(archived(capture, [{ path: "extra.json", data: "[]" }]))).toBe(
      "bad-entry",
    );
    const manifestLast = zipOf([
      { path: "documents/notes.json", data: "[]" },
      { path: "manifest.json", data: JSON.stringify(capture.manifest) },
    ]);
    expect(await refusal(manifestLast)).toBe("bad-entry");
  });

  it("refuses an unknown format, a newer version, another product and another scope", async () => {
    const { capture, data } = await exported();
    const as = (manifest: object) => JSON.stringify({ ...capture, manifest });
    expect(await refusal("not a backup")).toBe("bad-entry");
    expect(await refusal(new Uint8Array([1, 2, 3]))).toBe("unknown-format");
    expect(await refusal(new Uint8Array([0x50, 0x4b]))).toBe("unknown-format");
    expect(await refusal(as({ ...capture.manifest, format: "other" }))).toBe("unknown-format");
    expect(await refusal(as({ ...capture.manifest, formatVersion: 2 }))).toBe("newer-format");
    expect(await refusal(as({ ...capture.manifest, formatVersion: "1" }))).toBe("unknown-format");
    expect(await refusal(as({ ...capture.manifest, product: "other" }))).toBe("wrong-product");
    const text = as(capture.manifest);
    expect((await data.importBackup(text, { products: ["app", "other"] })).ok).toBe(true);
    expect(await data.importBackup(text, { scope: (scope) => scope === "all" })).toMatchObject({
      code: "wrong-scope",
    });
  });

  it("writes nothing when it refuses a file", async () => {
    const { capture } = await exported();
    const { data, store } = await opened();
    const before = unwrap(await store.list());
    await data.importBackup(archived(capture, [{ path: "../x.json", data: "[]" }]));
    expect(unwrap(await store.list())).toEqual(before);
  });
});
