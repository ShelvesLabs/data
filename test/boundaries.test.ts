// What the package's text and imports keep out, checked over the tree as it is.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const SKIP = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  ".venv",
  "__pycache__",
  ".ruff_cache",
]);

function files(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true })
    .filter((entry) => !SKIP.has(entry.name))
    .flatMap((entry) =>
      entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)],
    );
}

const tracked = files(root).filter((path) => !path.endsWith("pnpm-lock.yaml"));
const sources = tracked.filter((path) => path.startsWith(join(root, "src")));
const text = (path: string) => readFileSync(path, "utf8");

// The names of products, places, loaders and plugin systems, kept as SHA-256 digests so that this
// file does not spell them either. Words are compared whole, with camelCase split.
const NAMES = new Set([
  "d830325906c3d540ae219e6aba0f243d52cd708feea68355a3f63f76aff8da33",
  "f1f24458e1a87d437ce86f66f1aa1f36f01ff5538cc53b06db1cbc1753edf9a3",
  "640d63048e52a9ad9afd4daac34bc7b78d59ad8146e0c12c2ccd4f4583bb18e1",
  "3f1f29444c093e2890d2163174cce5d5db40386b84168e015ec9da46cff1a6f9",
  "c5094971c359fff781fa2e0765dad772f5b9747bf40bb81befb136400dfecd7d",
  "c00e95f7c778ad25536e2bfd5a9a617bec9ee30f72fe076ac785ad220010d95c",
  "08d33503ee27d4c13055d0cefec5e730be4ef2e41cd6cfce434936ec1e7c9d4b",
  "27b6b575b476915f1581ce581f6b861c7bf86231272e68663241456a14eefc11",
  "18fb500ee505716914a3688d9c8e2b1d0b0cc985b4b837452f945cce808153d9",
  "4b1a741d678c3304cec0d943cac51ce75f878b43f844f5a0b5cbc7a4d5a13233",
  "bc143b5e573fcbf3de32a411dda00f1b5e846b0b866a628630fcd4e56d27f13c",
  "7ae11332a5213a4021e1944834b8a6bf04716219a5b93dec85afcefab0707842",
]);

const digest = (word: string) => createHash("sha256").update(word.toLowerCase()).digest("hex");

// The repository's address keeps the organization's capitals, or npm refuses the provenance.
const ownAddress = /github\.com\/shelveslabs\//gi;

const named = (path: string) =>
  (
    text(path)
      .replace(ownAddress, "")
      .match(/[A-Za-z]+/g) ?? []
  )
    .flatMap((word) => word.split(/(?<=[a-z])(?=[A-Z])/))
    .filter((word) => NAMES.has(digest(word)));

const imports = (path: string) =>
  [...text(path).matchAll(/from "([^"]+)"/g)].map((match) => match[1] ?? "");

describe("the package's text", () => {
  it("names no product, place, loader or plugin system", () => {
    const found = tracked.map((path) => [relative(root, path), named(path)] as const);
    expect(found.filter(([, words]) => words.length > 0)).toEqual([]);
  });

  it("reads the time and the time zone only in the system clock", () => {
    const reads = /Date\.now|new Date\(\)|Math\.random|performance\.|crypto|Intl\./;
    const reading = sources.filter((path) => reads.test(text(path)));
    expect(reading.map((path) => relative(root, path))).toEqual(["src/system.ts"]);
  });

  it("keeps the main entry off every other entry", () => {
    const main = sources.filter(
      (path) => !/\/(testing|history|backend|art|cache|sync)\//.test(path),
    );
    const reaching = (word: string) =>
      main.filter((path) => imports(path).some((from) => from.includes(word)));
    expect(reaching("testing")).toEqual([]);
    expect(reaching("history")).toEqual([]);
    expect(reaching("backend")).toEqual([]);
    expect(reaching("/art/")).toEqual([]);
    expect(reaching("/cache/")).toEqual([]);
    expect(reaching("/sync/")).toEqual([]);
  });

  it.each([
    ["art", ["../errors", "../ports", "../system"]],
    ["cache", ["../errors", "../keys", "../ports", "../queue", "../store", "../system", "../text"]],
    ["sync", ["../errors", "../ports", "../system", "../text"]],
  ])("lets %s reach only %j", (entry, allowed) => {
    const own = sources.filter((path) => path.includes(`/${entry}/`));
    const reached = new Set(allowed);
    // The usage example in the entry's documentation imports the package by name.
    const code = (path: string) => text(path).replace(/^\s*\*.*$/gm, "");
    const outside = own.flatMap((path) =>
      [...code(path).matchAll(/from "([^"]+)"/g)]
        .map((match) => match[1] ?? "")
        .filter((from) => !from.startsWith("./") && !reached.has(from)),
    );
    expect(own.length).toBeGreaterThan(0);
    expect(outside).toEqual([]);
  });

  it.each(["history", "backend"])(
    "lets %s reach the main entry, its system and its backend calls",
    (entry) => {
      const own = sources.filter((path) => path.includes(`/${entry}/`));
      const reached = new Set(["../index", "../remote", "../system"]);
      const outside = own.flatMap((path) =>
        imports(path).filter((from) => !from.startsWith("./") && !reached.has(from)),
      );
      expect(own.length).toBeGreaterThan(0);
      expect(outside).toEqual([]);
    },
  );
});

describe("the import rule", () => {
  // Tried on files the tree never holds, in a folder of its own with a copy of the configuration.
  const folder = mkdtempSync(join(tmpdir(), "data-imports-"));
  const config = JSON.parse(text(join(root, "biome.json")));
  writeFileSync(join(folder, "biome.json"), JSON.stringify({ ...config, vcs: { enabled: false } }));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  function refused(path: string, from: string): boolean {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), `import type { A } from "${from}";\nexport type B = A;\n`);
    try {
      execFileSync(join(root, "node_modules/.bin/biome"), ["lint", path], {
        cwd: folder,
        stdio: "pipe",
      });
      return false;
    } catch (error) {
      const { stdout, stderr } = error as { stdout: Buffer; stderr: Buffer };
      return `${stdout}${stderr}`.includes("lint/style/noRestrictedImports");
    }
  }

  it("keeps the source on its own files", () => {
    const outside = ["node:fs", "react", "@shelveslabs/ui", "typescript"];
    expect(outside.filter((from) => !refused("src/sample.ts", from))).toEqual([]);
    expect(
      ["./store", "../ports"].filter((from) => refused("src/testing/sample.ts", from)),
    ).toEqual([]);
  }, 30_000);

  it("leaves the tests alone", () => {
    expect(refused("test/sample.ts", "node:fs")).toBe(false);
  }, 30_000);
});
