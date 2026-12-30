// The packed package, installed in an empty folder, as a consumer gets it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");
const folder = mkdtempSync(join(tmpdir(), "data-packed-"));
const installed = join(folder, "node_modules", "@shelveslabs", "data");
const ENTRIES = {
  "@shelveslabs/data": "index",
  "@shelveslabs/data/art": "art",
  "@shelveslabs/data/backend": "backend",
  "@shelveslabs/data/cache": "cache",
  "@shelveslabs/data/history": "history",
  "@shelveslabs/data/sync": "sync",
  "@shelveslabs/data/testing": "testing",
};

const node = (args: string[]) =>
  execFileSync("node", args, { cwd: folder, encoding: "utf8", stdio: "pipe" });

function exported(declarations: string) {
  const program = ts.createProgram([declarations], { noEmit: true });
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(declarations);
  const module = file && checker.getSymbolAtLocation(file);
  if (!module) throw new Error(`no module in ${declarations}`);
  return checker.getExportsOfModule(module).map((symbol) => {
    const own = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    return {
      name: symbol.name,
      documented: ts.displayPartsToString(own.getDocumentationComment(checker)).length > 0,
      example: own.getJsDocTags(checker).some((tag) => tag.name === "example"),
    };
  });
}

const readmeExample = () => {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  return readme.match(/```ts\n([\s\S]*?)```/)?.[1] ?? "";
};

let packed: string[] = [];

beforeAll(() => {
  const out = execFileSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", folder],
    { cwd: root, encoding: "utf8" },
  );
  const [tarball] = JSON.parse(out) as { filename: string; files: { path: string }[] }[];
  if (!tarball) throw new Error("npm pack gave nothing");
  packed = tarball.files.map((f) => f.path).sort();
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", [
    "-xzf",
    join(folder, tarball.filename),
    "-C",
    installed,
    "--strip-components=1",
  ]);
  writeFileSync(join(folder, "package.json"), '{ "type": "module" }\n');
}, 60_000);

afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("the packed package", () => {
  it("holds the builds, the backend package, the readme and the license, and no source or test", () => {
    const rest = packed.filter((path) => !/^(dist|backend\/shelveslabs_data)\//.test(path));
    expect(rest).toEqual(["LICENSE", "README.md", "package.json"]);
    const backend = packed.filter((path) => path.startsWith("backend/"));
    expect(backend).toContain("backend/shelveslabs_data/__init__.py");
    expect(backend.filter((path) => !path.endsWith(".py"))).toEqual([]);
    for (const entry of Object.values(ENTRIES)) {
      for (const end of ["js", "cjs", "d.ts", "d.cts"])
        expect(packed).toContain(`dist/${entry}.${end}`);
    }
  });

  it("gives the same names to import and require, and no deep path", () => {
    const names = (load: string) =>
      `const all = []; for (const e of ${JSON.stringify(Object.keys(ENTRIES))}) all.push(Object.keys(${load}).sort()); console.log(JSON.stringify(all));`;
    const imported = JSON.parse(node(["--input-type=module", "-e", names("await import(e)")]));
    const required = JSON.parse(node(["--input-type=commonjs", "-e", names("require(e)")]));
    expect(required).toEqual(imported);
    expect(imported[0]).toContain("openData");
    expect(imported[1]).toEqual(["ART_LIMITS", "openArt", "systemArtPorts"]);
    expect(imported[2]).toContain("openBackend");
    expect(imported[3]).toEqual(["openCache"]);
    expect(imported[4]).toContain("queryRange");
    expect(imported[5]).toEqual([
      "mergeEntries",
      "mergeFields",
      "mergeTombstones",
      "sameValue",
      "sharedCopy",
      "syncPasses",
    ]);
    expect(imported[6]).toContain("memoryArtPorts");
    const deep = `require.resolve("@shelveslabs/data/dist/index.js")`;
    expect(() => node(["--input-type=commonjs", "-e", deep])).toThrow();
  });

  it("documents every export, with an example where a consumer starts", () => {
    for (const entry of Object.values(ENTRIES)) {
      const esm = exported(join(installed, "dist", `${entry}.d.ts`));
      const cjs = exported(join(installed, "dist", `${entry}.d.cts`));
      expect(cjs.map((e) => e.name)).toEqual(esm.map((e) => e.name));
      expect(esm.filter((e) => !e.documented).map((e) => e.name)).toEqual([]);
    }
    const main = exported(join(installed, "dist", "index.d.ts"));
    expect(main.filter((e) => e.example).map((e) => e.name)).toEqual([
      "capturedDatasets",
      "openData",
    ]);
    const art = exported(join(installed, "dist", "art.d.ts"));
    expect(art.filter((e) => e.example).map((e) => e.name)).toEqual(["openArt"]);
    const cache = exported(join(installed, "dist", "cache.d.ts"));
    expect(cache.filter((e) => e.example).map((e) => e.name)).toEqual(["openCache"]);
    const sync = exported(join(installed, "dist", "sync.d.ts"));
    expect(sync.filter((e) => e.example).map((e) => e.name)).toEqual([
      "sharedCopy",
      "mergeEntries",
      "syncPasses",
    ]);
  }, 30_000);

  it("runs the readme's example", () => {
    writeFileSync(join(folder, "readme.mts"), readmeExample());
    expect(node(["readme.mts"])).toBe("dark\n");
  });

  it("opens over the memory store with nothing else installed", () => {
    const run = `
      import { memoryStore, openData } from "@shelveslabs/data";
      import { manualClock } from "@shelveslabs/data/testing";
      const { data, recovery } = await openData({ product: "app", store: memoryStore(), clock: manualClock({ at: 5 }) });
      const notes = { id: "notes", version: 1, scope: "device", durability: "cache",
        validate: (v) => typeof v === "string", reconcile: { merge: (_, v) => v, replace: (_, v) => v } };
      data.registerDataset(notes);
      await data.writeDocument(notes, "hi", { id: "a" });
      console.log(JSON.stringify([recovery, await data.readDocument(notes, { id: "a" })]));`;
    expect(JSON.parse(node(["--input-type=module", "-e", run]))).toEqual([
      { ok: true, value: "none" },
      { ok: true, value: { value: "hi", revision: 1, updatedAt: 5, version: 1, newer: false } },
    ]);
  });

  it("keeps an image with the art entry and the testing ports alone", () => {
    const run = `
      import { openArt } from "@shelveslabs/data/art";
      import { memoryArtPorts } from "@shelveslabs/data/testing";
      const ports = memoryArtPorts();
      ports.serve("https://images.example.com/a.jpg", 10);
      const art = openArt({ origins: ["https://images.example.com"], ports });
      const shown = await art.ask("https://images.example.com/a.jpg");
      await new Promise((resolve) => setTimeout(resolve, 0));
      console.log(JSON.stringify([shown, ports.kept("data-art-1"), (await art.measure()).value]));`;
    expect(JSON.parse(node(["--input-type=module", "-e", run]))).toEqual([
      "blob:art/1",
      ["https://images.example.com/a.jpg"],
      { held: 1, heldBytes: 10, kept: 1, keptBytes: 10 },
    ]);
  });

  it("sends the history of data over the backend's files to the backend", () => {
    const run = `
      import { fileStore, openData } from "@shelveslabs/data";
      import { historyDataset, queryRange, recordWriter } from "@shelveslabs/data/history";
      import { memoryBackend } from "@shelveslabs/data/testing";
      const usage = historyDataset({ id: "usage" });
      const methods = [];
      const backend = memoryBackend({ datasets: [usage] });
      const call = (method, args) => (methods.push(method), backend.call(method, args));
      const { data } = await openData({ product: "app", store: fileStore(call, "/data") });
      data.registerDataset(usage);
      const writer = recordWriter(data, usage, { origin: { device: "tablet", epoch: 1 } });
      writer.record({ metric: "played", kind: "count", value: 1, period: "2026-03-01" });
      await writer.close();
      const range = { from: "2026-03-01", to: "2026-03-02" };
      const [played] = (await queryRange(data, usage, { range, metrics: ["played"] })).value;
      console.log(JSON.stringify([played.value, methods.filter((m) => m.startsWith("data_history"))]));`;
    expect(JSON.parse(node(["--input-type=module", "-e", run]))).toEqual([
      1,
      ["data_history_write", "data_history_query"],
    ]);
  });
});
