// The cache over the backend package's files, run by python3.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, expect, it } from "vitest";
import { openCache } from "../src/cache/index";
import { type BackendCall, fileStore, openData } from "../src/index";
import { DAY, settings, unwrap } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "data-cache-"));
const SERVE = `
import json, sys
sys.path.insert(0, sys.argv[2])
from shelveslabs_data import DataMethods, Dataset
methods = DataMethods([sys.argv[1]], [Dataset("settings", 1, "device", "essential", bool)])
for line in sys.stdin:
    call = json.loads(line)
    print(json.dumps(getattr(methods, call["method"])(**call["args"])), flush=True)
`;
const backend = join(import.meta.dirname, "..", "backend");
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
  return JSON.parse((await lines.next()).value as string);
};

afterAll(() => {
  python.kill();
  rmSync(root, { recursive: true, force: true });
});

const store = fileStore(call, join(root, "app"));
const keys = Array.from({ length: 300 }, (_, i) => String(i));
const open = () => {
  const cache = openCache({ store });
  const space = cache.space({
    name: "tags",
    version: 1,
    freshFor: DAY,
    validate: (value): value is string => typeof value === "string",
  });
  return { cache, space };
};

it("keeps a space in the backend's files, out of its captures", async () => {
  const { data } = await openData({ store, product: "app" });
  data.registerDataset(settings);
  unwrap(await data.writeDocument(settings, { theme: "dark" }));
  const first = open();
  first.space.put(keys.map((key) => [key, `tag of ${key}`]));
  unwrap(await first.cache.end());
  expect((await open().space.read(keys)).size).toBe(300);
  const capture = unwrap(await data.capture({ all: true }));
  expect(Object.keys(capture.entries)).toHaveLength(1);
  expect(JSON.stringify(capture)).not.toContain("tag of");
});

it("takes files cut to nothing as an empty space, and keeps on", async () => {
  const folder = join(root, "app");
  for (const file of readdirSync(folder)) truncateSync(join(folder, file));
  const { cache, space } = open();
  expect((await space.read(keys)).size).toBe(0);
  space.put([["1", "again"]]);
  unwrap(await cache.end());
  expect((await open().space.read(keys)).get("1")?.value).toBe("again");
});

it("writes a page that holds a text cut in the middle of a character", async () => {
  const { cache, space } = open();
  space.put([["cut", "\u{1f4d5}".slice(0, 1)]]);
  unwrap(await cache.end());
  expect((await open().space.read(["cut"])).get("cut")?.value).toBe("\ufffd");
});
