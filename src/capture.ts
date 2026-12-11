import { sha256 } from "./checksum";
import type { Context } from "./context";
import { capturedDatasets, type Dataset } from "./datasets";
import { isRecord, type Place, type StoredRecord } from "./documents";
import type { Capture, CaptureScope, ManifestEntry } from "./envelope";
import { fail, type Outcome, succeed } from "./errors";
import { datasetOf } from "./keys";
import { byteLength, canonical } from "./text";

/** What a capture takes beyond the essential datasets of the active account. */
export interface CaptureOptions {
  /** The account to take; the active one when left out. */
  readonly account?: string;
  /** Every account instead of one. */
  readonly all?: boolean;
  /** Mark the capture partial instead of failing when an essential dataset does not read. */
  readonly partial?: boolean;
  /** Secret datasets to take, by id. */
  readonly secrets?: readonly string[];
}

/** One stored document in a backup entry: its record and where it sits. */
export type Row = StoredRecord & Place;

/** Where a store key sits in its dataset. */
export function placeOf(dataset: Dataset, key: string): Place {
  const [, first, second] = key.split(":");
  if (dataset.scope !== "account") return first === undefined ? {} : { id: first };
  return {
    ...(first !== undefined && { account: first }),
    ...(second !== undefined && { id: second }),
  };
}

/** The keys of a dataset's documents among a store's keys, in scope. */
export function keysOf(
  keys: readonly string[],
  dataset: Dataset,
  scope: CaptureScope = "all",
): string[] {
  const own = keys.filter((key) => !key.startsWith("_") && datasetOf(key) === dataset.id);
  if (scope === "all" || dataset.scope !== "account") return own;
  return own.filter((key) => placeOf(dataset, key).account === scope.account);
}

async function rowsOf(
  ctx: Context,
  dataset: Dataset,
  keys: readonly string[],
): Promise<Outcome<Row[]>> {
  const rows: Row[] = [];
  for (const key of keys) {
    const read = await ctx.store.read(key);
    if (!read.ok || !isRecord(read.value)) return fail("incomplete", { dataset: dataset.id });
    rows.push({ ...read.value, ...placeOf(dataset, key) });
  }
  return succeed(rows);
}

// A history entry's rows are its segments, named by month or year: the first and last are its period.
function periodOf(dataset: Dataset, rows: readonly Row[]) {
  const ids = rows.flatMap((row) => row.id ?? []).sort();
  const [from, to] = [ids[0], ids.at(-1)];
  return dataset.section === "history" && from && to ? { period: { from, to } } : {};
}

function entryOf(dataset: Dataset, rows: readonly Row[]): [ManifestEntry, string] {
  const text = canonical(rows);
  const path = `${dataset.section ?? "documents"}/${dataset.id}.json`;
  const size = byteLength(text);
  return [
    {
      id: dataset.id,
      version: dataset.version,
      path,
      size,
      sha256: sha256(text),
      records: rows.length,
      ...periodOf(dataset, rows),
    },
    text,
  ];
}

function scopeOf(ctx: Context, options: CaptureOptions): CaptureScope {
  return options.all ? "all" : { account: options.account ?? ctx.account() };
}

function assembled(
  ctx: Context,
  scope: CaptureScope,
  parts: [ManifestEntry, string][],
  missing: string[],
): Capture {
  const manifest = {
    format: "shelveslabs-backup",
    formatVersion: 1,
    product: ctx.product,
    createdAt: new Date(ctx.clock.now()).toISOString(),
    scope,
    complete: missing.length ? missing : true,
    watermark: ctx.watermark(),
    datasets: parts.map(([entry]) => entry),
  } as const;
  return {
    manifest,
    entries: Object.fromEntries(parts.map(([entry, text]) => [entry.path, text])),
  };
}

async function readAll(
  ctx: Context,
  keys: readonly string[],
  options: CaptureOptions,
  scope: CaptureScope,
) {
  const parts: [ManifestEntry, string][] = [];
  const missing: string[] = [];
  for (const dataset of capturedDatasets(ctx.registry.list(), options)) {
    const rows = await rowsOf(ctx, dataset, keysOf(keys, dataset, scope));
    if (rows.ok) parts.push(entryOf(dataset, rows.value));
    else missing.push(dataset.id);
  }
  return { parts, missing };
}

/** Reads the datasets a full capture takes, under one watermark: the caller runs it in the queue. */
export async function capture(
  ctx: Context,
  options: CaptureOptions = {},
): Promise<Outcome<Capture>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const scope = scopeOf(ctx, options);
  const { parts, missing } = await readAll(ctx, keys.value, options, scope);
  if (missing.length && !options.partial)
    return fail("incomplete", { datasets: missing.join(",") });
  return succeed(assembled(ctx, scope, parts, missing));
}
