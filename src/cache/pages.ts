export const PAGES = 16;
export const PREFIX = "_cache:";

export const pageKey = (space: string, page: number) => `${PREFIX}${space}:${page}`;
export const getSpaceName = (key: string) => key.split(":")[1] ?? "";

export type Row = readonly [key: string, at: number, value: unknown];

// FNV-1a. Another hash would look for stored entries in the wrong page.
export function findPage(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return (hash >>> 0) % PAGES;
}

// Half a surrogate pair has no UTF-8 bytes, so a file refuses it. An escaped backslash is matched
// first, so a value that spells out `\\ud83d` stays.
const HALF = /\\\\|\\ud[89a-f][0-9a-f]{2}/g;

export function toStorable(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) return undefined;
  return JSON.parse(text.replace(HALF, (found) => (found === "\\\\" ? found : "\\ufffd")));
}

const isRow = (row: unknown): row is Row =>
  Array.isArray(row) &&
  typeof row[0] === "string" &&
  typeof row[1] === "number" &&
  row[2] !== undefined;

export function parseRows(raw: unknown, version: number): Row[] {
  const page = raw as { version?: unknown; entries?: unknown } | null | undefined;
  if (page?.version !== version || !Array.isArray(page.entries)) return [];
  return page.entries.filter(isRow);
}
