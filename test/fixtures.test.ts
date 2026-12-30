// The fixtures the backend package's tests read too: both sides give the same outcome on each.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBackup, writeBackup } from "../src/envelope";
import { type Capture, type CaptureScope, memoryStore } from "../src/index";
import { sha256 } from "../src/checksum";
import { recoverJournal } from "../src/journal";
import { contents, notes, opened } from "./helpers";

const root = join(import.meta.dirname, "..", "fixtures");
const bytes = (...path: string[]) => new Uint8Array(readFileSync(join(root, ...path)));
const json = <T>(...path: string[]): T => JSON.parse(readFileSync(join(root, ...path), "utf8"));

interface Case {
  readonly file: string;
  readonly code: string;
  readonly accept?: { readonly maxBytes?: number; readonly scope?: CaptureScope };
}

interface RecordFile {
  readonly key: string;
  readonly value: unknown;
  readonly name: string;
  readonly file: string;
}

interface StoredSnapshot {
  readonly name: string;
  readonly stored: unknown;
  readonly read: { readonly capture?: true; readonly code?: string; readonly params?: object };
}

interface Cut {
  readonly cut: number | string;
  readonly stored: Record<string, unknown>;
  readonly recovery: string;
  readonly after: Record<string, unknown>;
}

const sameScope = (wanted: CaptureScope) => (scope: CaptureScope) =>
  JSON.stringify(scope) === JSON.stringify(wanted);

describe("the shared fixtures", () => {
  const capture = json<Capture>("envelope", "capture.json");

  it("write the same bytes in both containers and read back the same capture", async () => {
    const archive = bytes("envelope", "archive.slvault");
    const text = bytes("envelope", "text.slvault");
    expect(writeBackup(capture, "archive")).toEqual(archive);
    expect(new TextEncoder().encode(writeBackup(capture, "text"))).toEqual(text);
    for (const file of [archive, text])
      expect(await readBackup(file, { products: ["app"] })).toEqual({ ok: true, value: capture });
  });

  it.each(json<Case[]>("hostile", "cases.json"))("refuse $file with $code", async (item) => {
    const { maxBytes, scope } = item.accept ?? {};
    const accept = {
      products: ["app"],
      ...(maxBytes && { maxBytes }),
      ...(scope && { scope: sameScope(scope) }),
    };
    const read = await readBackup(bytes("hostile", item.file), accept);
    expect(read).toMatchObject({ ok: false, code: item.code });
  });

  it.each(json<{ cuts: Cut[] }>("journal", "cuts.json").cuts)(
    "recover a commit cut at $cut",
    async (item) => {
      const store = memoryStore();
      for (const [key, value] of Object.entries(item.stored)) await store.write(key, value);
      expect(await recoverJournal(store)).toEqual({ ok: true, value: item.recovery });
      expect(await contents(store)).toEqual(item.after);
    },
  );

  // The files themselves are the backend's; this side reads the same values from their text.
  it.each(json<RecordFile[]>("records", "cases.json"))("read the record of $key", (item) => {
    const [key, sum, text] = item.file.split("\n", 3) as [string, string, string];
    const rest = item.file.slice(key.length + sum.length + 2);
    expect([key, sum, rest]).toEqual([item.key, sha256(text), text]);
    expect(item.name).toBe(`${sha256(item.key).slice(0, 40)}.record`);
    expect(JSON.parse(text)).toEqual(item.value);
  });

  it.each(json<StoredSnapshot[]>("snapshots", "stored.json"))(
    "read the $name snapshot",
    async (item) => {
      const { data, store } = await opened();
      await store.write("_snapshot:s1", item.stored);
      const read = await data.snapshots.documents("s1", notes);
      if (item.read.capture) expect(read).toMatchObject({ ok: true, value: { unreadable: 0 } });
      else expect(read).toEqual({ ok: false, code: item.read.code, params: item.read.params });
    },
  );
});
