// How a space sits in the store: its entries spread over a fixed number of pages by a hash of the
// key, so a group is read in a few reads and a change rewrites a small part.

export const PAGES = 16;
export const PREFIX = "_cache:";

export const pageKey = (space: string, page: number) => `${PREFIX}${space}:${page}`;
export const spaceOf = (key: string) => key.split(":")[1] ?? "";

/** An entry as a page keeps it: its key, the time of its data and its value. */
export type Row = readonly [key: string, at: number, value: unknown];

// FNV-1a over the key's UTF-16 code units.
export function pageOf(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return (hash >>> 0) % PAGES;
}

// JSON writes half a surrogate pair as an escape, which UTF-8 has no bytes for and a file refuses.
// An escaped backslash is matched first, so the text `\\ud83d` a value spells out stays.
const HALF = /\\\\|\\ud[89a-f][0-9a-f]{2}/g;

/** A copy of the value as a page gives it back, with every half of a character replaced. */
export function storable(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  return JSON.parse(text.replace(HALF, (found) => (found === "\\\\" ? found : "\\ufffd")));
}

const isRow = (row: unknown): row is Row =>
  Array.isArray(row) &&
  typeof row[0] === "string" &&
  typeof row[1] === "number" &&
  row[2] !== undefined;

/** A stored page's entries; none when it is of another version or does not read as a page. */
export function rowsIn(raw: unknown, version: number): Row[] {
  const page = raw as { version?: unknown; entries?: unknown } | null | undefined;
  if (page?.version !== version || !Array.isArray(page.entries)) return [];
  return page.entries.filter(isRow);
}
