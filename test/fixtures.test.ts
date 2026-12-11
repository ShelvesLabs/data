// The fixtures the backend package's tests read too: both sides give the same outcome on each.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBackup, writeBackup } from "../src/envelope";
import { type Capture, type CaptureScope, memoryStore } from "../src/index";
import { recoverJournal } from "../src/journal";
import { contents } from "./helpers";

const root = join(import.meta.dirname, "..", "fixtures");
const bytes = (...path: string[]) => new Uint8Array(readFileSync(join(root, ...path)));
const json = <T>(...path: string[]): T => JSON.parse(readFileSync(join(root, ...path), "utf8"));

interface Case {
  readonly file: string;
  readonly code: string;
  readonly accept?: { readonly maxBytes?: number; readonly scope?: CaptureScope };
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
});
