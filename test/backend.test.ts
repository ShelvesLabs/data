import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openBackend, PROTOCOL } from "../src/backend/index";
import { openData } from "../src/index";
import { manualClock, memoryBackend } from "../src/testing/index";
import { notes, settings, unwrap } from "./helpers";

const file = { folder: "/data/notes", name: "notes.slvault" };

describe("the backend client", () => {
  it("gives the file store and the backup files once the protocol checks out", async () => {
    const backend = unwrap(await openBackend(memoryBackend({ datasets: [settings, notes] }).call));
    expect(backend.version).toBe("0.0.0");
    const { data } = await openData({
      store: backend.store("/data/notes"),
      product: "app",
      clock: manualClock(),
    });
    data.registerDataset(settings);
    await data.writeDocument(settings, { theme: "dark" });
    const capture = unwrap(await data.capture());
    expect(unwrap(await backend.exportBackup(capture, file, "archive"))).toBeGreaterThan(0);
    const read = unwrap(await backend.readBackup(file, { products: ["app"] }));
    expect(read).toEqual(capture);
    expect(await backend.readBackup(file, { products: ["other"] })).toMatchObject({
      code: "wrong-product",
    });
    expect(
      await backend.readBackup(file, { products: ["app"], scope: "all", maxBytes: 1 << 20 }),
    ).toMatchObject({ code: "wrong-scope" });

    const { data: other } = await openData({ store: backend.store("/data/other"), product: "app" });
    other.registerDataset(settings);
    other.registerDataset(notes);
    unwrap(await other.importBackup(read, { withoutRestorePoint: true }));
    expect(unwrap(await other.readDocument(settings))?.value).toEqual({ theme: "dark" });
  });

  it("refuses a backend of another major and one that does not answer", async () => {
    const answering = (raw: unknown) => async () => raw;
    expect(await openBackend(answering({ ok: true, protocol: 2 }))).toMatchObject({
      code: "protocol-mismatch",
      params: { protocol: "2" },
    });
    expect(await openBackend(answering("nothing"))).toMatchObject({ code: "unavailable" });
    expect(await openBackend(answering({ ok: false, code: "no-access" }))).toMatchObject({
      code: "no-access",
      params: {},
    });
    expect(await openBackend(answering({ ok: false, code: "made-up" }))).toMatchObject({
      code: "unavailable",
    });
    const failing = async () => {
      throw new Error("gone");
    };
    expect(await openBackend(failing)).toMatchObject({ code: "unavailable" });
  });

  it("holds in memory every method of the recorded protocol", async () => {
    const fixture = (...parts: string[]) =>
      JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", ...parts), "utf8"));
    const recorded = fixture("protocol.json");
    const capture = fixture("envelope", "capture.json");
    expect(recorded.protocol).toBe(PROTOCOL);
    const { call } = memoryBackend({ datasets: [settings, notes] });
    const args = { ...file, key: "a", value: 1, changes: [], capture, container: "text" };
    for (const method of Object.keys(recorded.methods)) {
      const answer = await call(method, { ...args, products: [capture.manifest.product] });
      expect(answer, method).not.toMatchObject({ params: { method } });
    }
  });

  it("never writes over a backup file that is there", async () => {
    const backend = unwrap(await openBackend(memoryBackend({ datasets: [settings, notes] }).call));
    const { data } = await openData({ store: backend.store("/data/notes"), product: "app" });
    data.registerDataset(settings);
    await data.writeDocument(settings, { theme: "dark" });
    const first = unwrap(await data.capture());
    unwrap(await backend.exportBackup(first, file, "text"));
    await data.writeDocument(settings, { theme: "light" });
    const second = unwrap(await data.capture());
    expect(await backend.exportBackup(second, file, "text")).toEqual({
      ok: false,
      code: "bad-path",
      params: { path: "notes.slvault", reason: "exists" },
    });
    expect(unwrap(await backend.readBackup(file, { products: ["app"] }))).toEqual(first);
    unwrap(await backend.exportBackup(second, { ...file, name: "later.slvault" }, "text"));
  });

  it("answers the backend's failure for an export and a missing file", async () => {
    const backend = unwrap(await openBackend(memoryBackend({ datasets: [settings, notes] }).call));
    const broken = { manifest: { product: "app" }, entries: {} } as never;
    expect(await backend.exportBackup(broken, file, "text")).toMatchObject({ ok: false });
    expect(await backend.readBackup(file, { products: ["app"] })).toMatchObject({
      code: "unavailable",
    });
  });
});
