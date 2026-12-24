// The file store and the backend client over the backend package itself, run by python3.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import { openBackend } from "../src/backend/index";
import { historyDataset, queryRange, recordWriter } from "../src/history/index";
import { type BackendCall, openData } from "../src/index";
import { manualClock } from "../src/testing/index";
import { notes, settings, unwrap } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "data-backend-"));
const backend = join(import.meta.dirname, "..", "backend");
const SERVE = `
import json, sys
sys.path.insert(0, sys.argv[2])
from shelveslabs_data import DataMethods, Dataset, history_dataset
def has(name):
    return lambda value: isinstance(value, dict) and isinstance(value.get(name), str)
methods = DataMethods([sys.argv[1]], [
    Dataset("settings", 1, "device", "essential", has("theme")),
    Dataset("notes", 1, "account", "essential", has("text")),
    history_dataset("usage"),
])
for line in sys.stdin:
    call = json.loads(line)
    print(json.dumps(getattr(methods, call["method"])(**call["args"])), flush=True)
`;
const python = spawn(process.env.DATA_PYTHON || "python3", [
  "-I",
  "-B",
  "-c",
  SERVE,
  root,
  backend,
]);
const lines = createInterface({ input: python.stdout })[Symbol.asyncIterator]();

const call: BackendCall = async (method, args) => {
  python.stdin.write(`${JSON.stringify({ method, args })}\n`);
  const next = await lines.next();
  return JSON.parse(next.value as string);
};

afterAll(() => {
  python.kill();
  rmSync(root, { recursive: true, force: true });
});

describe("the backend package", () => {
  it("keeps a consumer's data and its backup files", async () => {
    const backend = unwrap(await openBackend(call));
    const folder = join(root, "notes");
    const opened = await openData({
      store: backend.store(folder),
      product: "app",
      clock: manualClock(),
    });
    expect(opened.recovery).toEqual({ ok: true, value: "none" });
    const { data } = opened;
    data.registerDataset(settings);
    data.registerDataset(notes);
    await data.writeDocument(settings, { theme: "dark é" });
    unwrap(
      await data.transaction((t) => {
        t.write(notes, { text: "one" }, { account: "u1", id: "a" });
        t.write(notes, { text: "two" }, { account: "u1", id: "b" });
      }),
    );
    expect(unwrap(await data.listDocuments(notes, { account: "u1" }))).toEqual(["a", "b"]);
    unwrap(await data.snapshots.create("manual"));
    const capture = unwrap(await data.capture({ all: true }));
    for (const container of ["archive", "text"] as const) {
      const file = { folder, name: `notes-${container}.slvault` };
      unwrap(await backend.exportBackup(capture, file, container));
      expect(unwrap(await backend.readBackup(file, { products: ["app"] }))).toEqual(capture);
      expect(
        await data.previewImport(unwrap(await backend.readBackup(file, { products: ["app"] }))),
      ).toMatchObject({ ok: true });
      expect(await backend.exportBackup(capture, file, container)).toMatchObject({
        code: "bad-path",
        params: { path: file.name, reason: "exists" },
      });
    }
    expect(await data.exportBackup({ container: "text" })).toMatchObject({ ok: true });

    const usage = historyDataset({ id: "usage" });
    data.registerDataset(usage);
    const writer = recordWriter(data, usage, { origin: { device: "tablet", epoch: 1 } });
    writer.record({ metric: "played", kind: "count", value: 2, period: "1970-01-01" });
    writer.record({ metric: "played", kind: "count", value: 3, period: "1970-01-01" });
    unwrap(await writer.close());
    const range = { from: "1970-01-01", to: "1970-01-02" };
    const [played] = unwrap(await queryRange(data, usage, { range, metrics: ["played"] }));
    expect(played?.value).toBe(5);
    const report = unwrap(await data.importBackup(capture, { withoutRestorePoint: true }));
    expect(report.skipped).toMatchObject({ settings: 1, notes: 2 });
    expect(unwrap(await data.snapshots.list()).map((info) => info.kind)).toEqual(["manual"]);
    expect(unwrap(await data.recover())).toMatchObject({ unreadable: [], quarantined: 0 });
    const again = await openData({ store: backend.store(folder), product: "app" });
    again.data.registerDataset(settings);
    expect(unwrap(await again.data.readDocument(settings))?.value).toEqual({ theme: "dark é" });
  });
});
