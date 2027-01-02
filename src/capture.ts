import { sha256 } from "./checksum";
import type { Context } from "./context";
import { capturedDatasets, type Dataset } from "./datasets";
import {
  buildKey,
  type Document,
  decode,
  filterKeys,
  isRecord,
  type Place,
  parsePlace,
  type StoredRecord,
} from "./documents";
import type { Capture, CaptureScope, ManifestEntry } from "./envelope";
import { fail, type Outcome, succeed } from "./errors";
import { byteLength, canonicalJson, parseJson } from "./text";

export interface CaptureOptions {
  readonly account?: string;
  readonly all?: boolean;
  readonly partial?: boolean;
  readonly secrets?: readonly string[];
}

export type Row = StoredRecord & Place;

async function readRows(
  ctx: Context,
  dataset: Dataset,
  keys: readonly string[],
): Promise<Row[] | undefined> {
  const rows: Row[] = [];
  for (const key of keys) {
    const read = await ctx.store.read(key);
    if (!read.ok || !isRecord(read.value)) return undefined;
    rows.push({ ...read.value, ...parsePlace(dataset, key) });
  }
  return rows;
}

function buildEntry(dataset: Dataset, rows: readonly Row[], text: string): ManifestEntry {
  const ids = rows.flatMap((row) => row.id ?? []).sort();
  const [from, to] = [ids[0], ids.at(-1)];
  return {
    id: dataset.id,
    version: dataset.version,
    path: `${dataset.section ?? "documents"}/${dataset.id}.json`,
    size: byteLength(text),
    sha256: sha256(text),
    records: rows.length,
    ...(dataset.section === "history" && from && to && { period: { from, to } }),
  };
}

export async function capture(
  ctx: Context,
  options: CaptureOptions = {},
): Promise<Outcome<Capture>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const scope: CaptureScope = options.all ? "all" : { account: options.account ?? ctx.account() };
  const datasets: ManifestEntry[] = [];
  const entries: Record<string, string> = {};
  const missing: string[] = [];
  for (const dataset of capturedDatasets(ctx.registry.list(), options)) {
    const rows = await readRows(ctx, dataset, filterKeys(keys.value, dataset, scope));
    if (!rows) {
      missing.push(dataset.id);
      continue;
    }
    const text = canonicalJson(rows);
    const entry = buildEntry(dataset, rows, text);
    datasets.push(entry);
    entries[entry.path] = text;
  }
  if (missing.length && !options.partial)
    return fail("incomplete", { datasets: missing.join(",") });
  return succeed({
    manifest: {
      format: "shelveslabs-backup",
      formatVersion: 1,
      product: ctx.product,
      createdAt: new Date(ctx.clock.now()).toISOString(),
      scope,
      complete: missing.length ? missing : true,
      watermark: ctx.watermark(),
      datasets,
    },
    entries,
  });
}

export type CapturedDocument<T> = Document<T> & Place;

export interface CapturedDocuments<T> {
  readonly documents: readonly CapturedDocument<T>[];
  readonly unreadable: number;
}

function decodeRow<T>(dataset: Dataset<T>, row: unknown): CapturedDocument<T> | undefined {
  const { account, id } = (row ?? {}) as Place;
  const place = { ...(account !== undefined && { account }), ...(id !== undefined && { id }) };
  const document = decode(dataset, row);
  return buildKey(dataset, place).ok && document.ok ? { ...place, ...document.value } : undefined;
}

export function readCapturedDocuments<T>(
  capture: Capture,
  dataset: Dataset<T>,
): Outcome<CapturedDocuments<T>> {
  const entry = capture.manifest.datasets.find((item) => item.id === dataset.id);
  if (!entry) return succeed({ documents: [], unreadable: 0 });
  const rows = parseJson(capture.entries[entry.path]);
  if (!Array.isArray(rows)) return fail("bad-entry", { path: entry.path });
  const documents = rows.map((row) => decodeRow(dataset, row)).filter((item) => item !== undefined);
  return succeed({ documents, unreadable: rows.length - documents.length });
}
