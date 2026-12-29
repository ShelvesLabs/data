// Run after the build: what each entry loads, its own file and the chunks it imports, stays
// within its limit, gzipped.
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const KB = 1024;
const LIMITS = {
  index: 20 * KB,
  art: 5 * KB,
  backend: 20 * KB,
  cache: 6 * KB,
  history: 26 * KB,
  sync: 5 * KB,
};
const dist = new URL("../dist/", import.meta.url);

function loaded(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  const text = readFileSync(new URL(file, dist), "utf8");
  for (const [, chunk] of text.matchAll(/from "\.\/([^"]+\.js)"/g)) loaded(chunk, seen);
  return seen;
}

const problems = [];
for (const [entry, limit] of Object.entries(LIMITS)) {
  const files = [...loaded(`${entry}.js`)];
  const bytes = gzipSync(files.map((file) => readFileSync(new URL(file, dist))).join("")).length;
  console.log(`${entry}: ${(bytes / KB).toFixed(1)} KB of ${limit / KB} KB`);
  if (bytes > limit)
    problems.push(`${entry} loads ${(bytes / KB).toFixed(1)} KB, over ${limit / KB} KB`);
}

if (problems.length) {
  console.error(problems.map((problem) => `check-size: ${problem}`).join("\n"));
  process.exit(1);
}
