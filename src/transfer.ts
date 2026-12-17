// Import, restore and reset: plan in memory against the current state, take the safety snapshot,
// then commit every change at once and read it back.
import { keysOf, type Row } from "./capture";
import type { Context } from "./context";
import type { Dataset } from "./datasets";
import { decode, type Document, isRecord, keyOf } from "./documents";
import {
  type Accept,
  type Capture,
  type CaptureScope,
  type ManifestEntry,
  readBackup,
} from "./envelope";
import { done, fail, type Outcome, succeed } from "./errors";
import { commitChanges } from "./journal";
import { readSnapshot, safety, type SnapshotKind } from "./snapshots";
import type { Change } from "./store";
import { canonical } from "./text";

/** `merge` lets each dataset's rule join the two sides; `replace` puts the file's datasets in place of the current ones. */
export type ImportMode = "merge" | "replace";

/** What an import would do to one dataset, in documents. */
export interface DatasetPreview {
  /** Documents the file has and this side lacks. */
  readonly adds: number;
  /** Documents both sides hold, which the file's value replaces. */
  readonly replaces: number;
  /** Documents both sides hold, which stay as they are. */
  readonly keeps: number;
  /** Documents this side holds and the file lacks, which the import removes. */
  readonly removes: number;
  /** Documents of the file that do not read, or whose joined value does not validate. */
  readonly unreadable: number;
  /** Documents both sides hold with different values. */
  readonly conflicts: number;
}

/** What an import would do, by dataset, before anything changes. */
export interface Preview {
  /** When the file was made, as ISO 8601 text. */
  readonly createdAt: string;
  /** The id of the product that made the file. */
  readonly product: string;
  /** What the import would do, by dataset id. */
  readonly datasets: Readonly<Record<string, DatasetPreview>>;
  /** Datasets the file carries that are not registered here; they are left out. */
  readonly unknown: readonly string[];
}

/** What an import or a restore did, in documents per dataset. */
export interface TransferReport {
  /** Documents brought in, by dataset id. */
  readonly restored: Readonly<Record<string, number>>;
  /** Documents left out, by dataset id. */
  readonly skipped: Readonly<Record<string, number>>;
  /** Documents refused, by dataset id. */
  readonly refused: Readonly<Record<string, number>>;
}

/** How to bring a file or a snapshot in. */
export interface TransferOptions {
  /** `merge` for an import and `replace` for a restore when left out. */
  readonly mode?: ImportMode;
  /** Only these datasets of the file. */
  readonly datasets?: readonly string[];
  /** Go on when the safety snapshot cannot be taken: only after the user confirmed it. */
  readonly withoutRestorePoint?: boolean;
}

/** Which files an import takes, beyond {@link TransferOptions}. */
export interface ImportOptions extends TransferOptions {
  /** Products whose files are taken; this product's when left out. */
  readonly products?: readonly string[];
  /** Whether the scope of a file is taken; every scope when left out. */
  readonly scope?: Accept["scope"];
  /** The most bytes a file may have; 16 MiB when left out. */
  readonly maxBytes?: number;
}

type Action = "add" | "replace" | "keep" | "remove" | "unreadable";

interface Step {
  readonly action: Action;
  readonly conflict?: boolean;
  readonly change?: Change;
}

interface Plan {
  readonly steps: Readonly<Record<string, readonly Step[]>>;
  readonly unknown: readonly ManifestEntry[];
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

const isRow = (raw: unknown): raw is Row => isRecord(raw);

function rowsOf(text: string | undefined): Row[] | undefined {
  try {
    const raw: unknown = JSON.parse(text ?? "");
    return Array.isArray(raw) ? raw.filter(isRow) : undefined;
  } catch {
    return undefined;
  }
}

// A current document that does not read counts as absent: the file's value may take its place.
async function readable(ctx: Context, dataset: Dataset, key: string) {
  const read = await ctx.store.read(key);
  if (!read.ok || read.value === undefined) return undefined;
  const document = decode(dataset, read.value);
  return document.ok ? document.value : undefined;
}

async function currentOf(ctx: Context, dataset: Dataset, scope: CaptureScope) {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const found = new Map<string, Document<unknown> | undefined>();
  for (const key of keysOf(keys.value, dataset, scope))
    found.set(key, await readable(ctx, dataset, key));
  return succeed(found);
}

function written(
  dataset: Dataset,
  key: string,
  value: unknown,
  revision: number,
  now: number,
): Change {
  return { key, value: { version: dataset.version, revision, updatedAt: now, value } };
}

function stepFor(
  dataset: Dataset,
  mode: ImportMode,
  key: string,
  current: Document<unknown> | undefined,
  incoming: Document<unknown>,
  now: number,
): Step {
  const value = dataset.reconcile[mode](current?.value, incoming.value);
  if (!dataset.validate(value)) return { action: "unreadable" };
  if (!current)
    return { action: "add", change: written(dataset, key, value, incoming.revision, now) };
  const conflict = !same(current.value, incoming.value);
  if (same(value, current.value)) return { action: "keep", conflict };
  const revision = Math.max(current.revision, incoming.revision) + 1;
  return { action: "replace", conflict, change: written(dataset, key, value, revision, now) };
}

function incomingStep(
  ctx: Context,
  dataset: Dataset,
  mode: ImportMode,
  current: ReadonlyMap<string, Document<unknown> | undefined>,
  row: Row,
): [string | undefined, Step] {
  const key = keyOf(dataset, row);
  const incoming = decode(dataset, row);
  if (!key.ok || !incoming.ok) return [undefined, { action: "unreadable" }];
  const step = stepFor(
    dataset,
    mode,
    key.value,
    current.get(key.value),
    incoming.value,
    ctx.clock.now(),
  );
  return [key.value, step];
}

async function planDataset(
  ctx: Context,
  dataset: Dataset,
  rows: readonly Row[],
  mode: ImportMode,
  scope: CaptureScope,
): Promise<Outcome<Step[]>> {
  const current = await currentOf(ctx, dataset, scope);
  if (!current.ok) return current;
  const steps = rows.map((row) => incomingStep(ctx, dataset, mode, current.value, row));
  const carried = new Set(steps.map(([key]) => key));
  const removed =
    mode === "replace" ? [...current.value.keys()].filter((key) => !carried.has(key)) : [];
  return succeed([
    ...steps.map(([, step]) => step),
    ...removed.map((key): Step => ({ action: "remove", change: { key } })),
  ]);
}

function planEntry(
  ctx: Context,
  dataset: Dataset,
  capture: Capture,
  entry: ManifestEntry,
  mode: ImportMode,
) {
  const rows = rowsOf(capture.entries[entry.path]);
  if (!rows) return Promise.resolve(fail("bad-entry", { path: entry.path }));
  return planDataset(ctx, dataset, rows, mode, capture.manifest.scope);
}

function wanted(capture: Capture, options: TransferOptions) {
  const only = options.datasets && new Set(options.datasets);
  return capture.manifest.datasets.filter((entry) => !only || only.has(entry.id));
}

async function planFor(
  ctx: Context,
  capture: Capture,
  options: TransferOptions,
  mode: ImportMode,
): Promise<Outcome<Plan>> {
  const known = new Map(ctx.registry.list().map((dataset) => [dataset.id, dataset]));
  const steps: Record<string, Step[]> = {};
  const entries = wanted(capture, options);
  const unknown = entries.filter((entry) => !known.has(entry.id));
  const pairs = entries.flatMap((entry) => {
    const dataset = known.get(entry.id);
    return dataset ? [[entry, dataset] as const] : [];
  });
  for (const [entry, dataset] of pairs) {
    const planned = await planEntry(ctx, dataset, capture, entry, mode);
    if (!planned.ok) return planned;
    steps[entry.id] = planned.value;
  }
  return succeed({ steps, unknown });
}

const count = (steps: readonly Step[], action: Action) =>
  steps.filter((step) => step.action === action).length;

function previewOf(capture: Capture, plan: Plan): Preview {
  const datasets = Object.fromEntries(
    Object.entries(plan.steps).map(([id, steps]) => [
      id,
      {
        adds: count(steps, "add"),
        replaces: count(steps, "replace"),
        keeps: count(steps, "keep"),
        removes: count(steps, "remove"),
        unreadable: count(steps, "unreadable"),
        conflicts: steps.filter((step) => step.conflict).length,
      },
    ]),
  );
  const { createdAt, product } = capture.manifest;
  return { createdAt, product, datasets, unknown: plan.unknown.map((entry) => entry.id) };
}

function reportOf(plan: Plan): TransferReport {
  const by = (pick: (steps: readonly Step[]) => number) =>
    Object.fromEntries(Object.entries(plan.steps).map(([id, steps]) => [id, pick(steps)]));
  const refused = by((steps) => count(steps, "unreadable"));
  for (const entry of plan.unknown) refused[entry.id] = entry.records;
  return {
    restored: by((steps) => steps.filter((step) => step.change).length),
    skipped: by((steps) => count(steps, "keep")),
    refused,
  };
}

async function readBack(ctx: Context, changes: readonly Change[]): Promise<Outcome> {
  for (const change of changes) {
    const read = await ctx.store.read(change.key);
    if (!read.ok) return read;
    if (!same(read.value, change.value)) return fail("corrupt", { key: change.key });
  }
  return done;
}

async function commitAll(ctx: Context, changes: readonly Change[]): Promise<Outcome> {
  if (!changes.length) return done;
  const committed = await commitChanges(ctx.store, changes);
  if (!committed.ok) {
    ctx.unsettle(committed);
    return committed;
  }
  ctx.committed();
  return readBack(ctx, changes);
}

async function bringIn(
  ctx: Context,
  capture: Capture,
  options: TransferOptions,
  mode: ImportMode,
  kind: SnapshotKind,
): Promise<Outcome<TransferReport>> {
  const plan = await planFor(ctx, capture, options, mode);
  if (!plan.ok) return plan;
  const refusal = await safety(ctx, kind, options.withoutRestorePoint);
  if (refusal) return refusal;
  const changes = Object.values(plan.value.steps).flatMap((steps) =>
    steps.flatMap((step) => step.change ?? []),
  );
  const committed = await commitAll(ctx, changes);
  return committed.ok ? succeed(reportOf(plan.value)) : committed;
}

function acceptOf(ctx: Context, options: ImportOptions): Accept {
  const { scope, maxBytes } = options;
  return {
    products: options.products ?? [ctx.product],
    ...(scope && { scope }),
    ...(maxBytes && { maxBytes }),
  };
}

/** A backup file's bytes or text, or a capture the backend already read from a file and verified. */
export type BackupSource = Uint8Array | string | Capture;

/** A file read and verified here, or a capture the backend already read and verified. */
export const openedBackup = (
  ctx: Context,
  file: BackupSource,
  options: ImportOptions,
): Promise<Outcome<Capture>> =>
  typeof file === "string" || file instanceof Uint8Array
    ? readBackup(file, acceptOf(ctx, options))
    : Promise.resolve(succeed(file));

/** What importing a verified capture would do, with the current state untouched. */
export async function previewCapture(
  ctx: Context,
  capture: Capture,
  options: TransferOptions = {},
): Promise<Outcome<Preview>> {
  const plan = await planFor(ctx, capture, options, options.mode ?? "merge");
  return plan.ok ? succeed(previewOf(capture, plan.value)) : plan;
}

/** Imports a verified capture: planned, after a `pre-import` safety snapshot, in one commit. */
export const importCapture = (
  ctx: Context,
  capture: Capture,
  options: TransferOptions = {},
): Promise<Outcome<TransferReport>> =>
  bringIn(ctx, capture, options, options.mode ?? "merge", "pre-import");

/**
 * Restores a snapshot as an import does, after a `pre-restore` safety snapshot. History datasets
 * stay as they are unless named in `datasets`.
 */
export async function restoreSnapshot(
  ctx: Context,
  id: string,
  options: TransferOptions = {},
): Promise<Outcome<TransferReport>> {
  const read = await readSnapshot(ctx, id);
  if (!read.ok) return read;
  const configuration = ctx.registry.list().filter((dataset) => dataset.section !== "history");
  const datasets = options.datasets ?? configuration.map((dataset) => dataset.id);
  return bringIn(
    ctx,
    read.value,
    { ...options, datasets },
    options.mode ?? "replace",
    "pre-restore",
  );
}

/** What a reset removes and whether it may go on without a restore point. */
export interface ResetOptions {
  /** Only these datasets; every registered one when left out. */
  readonly datasets?: readonly string[];
  /** Go on when the safety snapshot cannot be taken: only after the user confirmed it. */
  readonly withoutRestorePoint?: boolean;
}

/** Removes every document of the datasets, every account's, after a `pre-reset` safety snapshot. */
export async function resetData(
  ctx: Context,
  options: ResetOptions = {},
): Promise<Outcome<number>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const only = options.datasets && new Set(options.datasets);
  const datasets = ctx.registry.list().filter((dataset) => !only || only.has(dataset.id));
  const removed = datasets
    .flatMap((dataset) => keysOf(keys.value, dataset))
    .map((key) => ({ key }));
  const refusal = await safety(ctx, "pre-reset", options.withoutRestorePoint);
  if (refusal) return refusal;
  const committed = await commitAll(ctx, removed);
  return committed.ok ? succeed(removed.length) : committed;
}
