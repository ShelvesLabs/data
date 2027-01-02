import type { Row } from "./capture";
import type { Context } from "./context";
import type { Dataset } from "./datasets";
import { buildKey, type Document, decode, filterKeys, isRecord } from "./documents";
import {
  type Accept,
  type Capture,
  type CaptureScope,
  type ManifestEntry,
  readBackup,
} from "./envelope";
import { done, fail, type Outcome, succeed } from "./errors";
import { commitInStore } from "./recovery";
import { readSnapshot, type SnapshotKind, takeSafetySnapshot } from "./snapshots";
import type { Change } from "./store";
import { canonicalJson, parseJson } from "./text";

export type ImportMode = "merge" | "replace";

export interface DatasetPreview {
  readonly adds: number;
  readonly replaces: number;
  readonly keeps: number;
  readonly removes: number;
  readonly unreadable: number;
  readonly conflicts: number;
}

export interface Preview {
  readonly createdAt: string;
  readonly product: string;
  readonly datasets: Readonly<Record<string, DatasetPreview>>;
  readonly unknown: readonly string[];
}

export interface TransferReport {
  readonly restored: Readonly<Record<string, number>>;
  readonly skipped: Readonly<Record<string, number>>;
  readonly refused: Readonly<Record<string, number>>;
}

export interface TransferOptions {
  readonly mode?: ImportMode;
  readonly datasets?: readonly string[];
  /** Only after the user confirmed it. */
  readonly withoutRestorePoint?: boolean;
}

export interface ImportOptions extends TransferOptions {
  readonly products?: readonly string[];
  readonly scope?: Accept["scope"];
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

type CurrentDocuments = ReadonlyMap<string, Document<unknown> | undefined>;

const isSame = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

const isRow = (raw: unknown): raw is Row => isRecord(raw);

async function readCurrent(
  ctx: Context,
  dataset: Dataset,
  scope: CaptureScope,
): Promise<Outcome<CurrentDocuments>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const current = new Map<string, Document<unknown> | undefined>();
  for (const key of filterKeys(keys.value, dataset, scope)) {
    const read = await ctx.store.read(key);
    const document = read.ok && read.value !== undefined ? decode(dataset, read.value) : undefined;
    // An unreadable document counts as absent: the file's value may take its place.
    current.set(key, document?.ok ? document.value : undefined);
  }
  return succeed(current);
}

function planRow(
  dataset: Dataset,
  mode: ImportMode,
  currentDocuments: CurrentDocuments,
  row: Row,
  now: number,
): { readonly key?: string; readonly step: Step } {
  const built = buildKey(dataset, row);
  const decoded = decode(dataset, row);
  if (!built.ok || !decoded.ok) return { step: { action: "unreadable" } };
  const key = built.value;
  const incoming = decoded.value;
  const current = currentDocuments.get(key);
  const value = dataset.reconcile[mode](current?.value, incoming.value);
  if (!dataset.validate(value)) return { key, step: { action: "unreadable" } };
  const conflict = current !== undefined && !isSame(current.value, incoming.value);
  if (current && isSame(value, current.value)) return { key, step: { action: "keep", conflict } };
  const revision = current ? Math.max(current.revision, incoming.revision) + 1 : incoming.revision;
  const record = { version: dataset.version, revision, updatedAt: now, value };
  const action = current ? "replace" : "add";
  return { key, step: { action, conflict, change: { key, value: record } } };
}

async function planDataset(
  ctx: Context,
  dataset: Dataset,
  rows: readonly Row[],
  mode: ImportMode,
  scope: CaptureScope,
): Promise<Outcome<Step[]>> {
  const current = await readCurrent(ctx, dataset, scope);
  if (!current.ok) return current;
  const planned = rows.map((row) => planRow(dataset, mode, current.value, row, ctx.clock.now()));
  const steps = planned.map(({ step }) => step);
  if (mode === "replace") {
    const incoming = new Set(planned.map(({ key }) => key));
    for (const key of current.value.keys()) {
      if (!incoming.has(key)) steps.push({ action: "remove", change: { key } });
    }
  }
  return succeed(steps);
}

async function planTransfer(
  ctx: Context,
  capture: Capture,
  options: TransferOptions,
  mode: ImportMode,
): Promise<Outcome<Plan>> {
  const only = options.datasets && new Set(options.datasets);
  const datasets = new Map(ctx.registry.list().map((dataset) => [dataset.id, dataset]));
  const steps: Record<string, Step[]> = {};
  const unknown: ManifestEntry[] = [];
  for (const entry of capture.manifest.datasets) {
    if (only && !only.has(entry.id)) continue;
    const dataset = datasets.get(entry.id);
    if (!dataset) {
      unknown.push(entry);
      continue;
    }
    const rows = parseJson(capture.entries[entry.path]);
    if (!Array.isArray(rows)) return fail("bad-entry", { path: entry.path });
    const { scope } = capture.manifest;
    const planned = await planDataset(ctx, dataset, rows.filter(isRow), mode, scope);
    if (!planned.ok) return planned;
    steps[entry.id] = planned.value;
  }
  return succeed({ steps, unknown });
}

const countSteps = (steps: readonly Step[], action: Action) =>
  steps.filter((step) => step.action === action).length;

function buildReport(plan: Plan): TransferReport {
  const restored: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const refused: Record<string, number> = {};
  for (const [id, steps] of Object.entries(plan.steps)) {
    restored[id] = steps.filter((step) => step.change).length;
    skipped[id] = countSteps(steps, "keep");
    refused[id] = countSteps(steps, "unreadable");
  }
  for (const entry of plan.unknown) refused[entry.id] = entry.records;
  return { restored, skipped, refused };
}

async function commitAndVerify(ctx: Context, changes: readonly Change[]): Promise<Outcome> {
  if (!changes.length) return done;
  const committed = await commitInStore(ctx, changes);
  if (!committed.ok) return committed;
  ctx.countCommit();
  for (const change of changes) {
    const read = await ctx.store.read(change.key);
    if (!read.ok) return read;
    if (!isSame(read.value, change.value)) return fail("corrupt", { key: change.key });
  }
  return done;
}

async function applyCapture(
  ctx: Context,
  capture: Capture,
  options: TransferOptions,
  mode: ImportMode,
  kind: SnapshotKind,
): Promise<Outcome<TransferReport>> {
  const plan = await planTransfer(ctx, capture, options, mode);
  if (!plan.ok) return plan;
  const refusal = await takeSafetySnapshot(ctx, kind, options.withoutRestorePoint);
  if (refusal) return refusal;
  const steps = Object.values(plan.value.steps).flat();
  const committed = await commitAndVerify(
    ctx,
    steps.flatMap((step) => step.change ?? []),
  );
  return committed.ok ? succeed(buildReport(plan.value)) : committed;
}

export type BackupSource = Uint8Array | string | Capture;

export async function openBackup(
  ctx: Context,
  file: BackupSource,
  options: ImportOptions,
): Promise<Outcome<Capture>> {
  if (typeof file !== "string" && !(file instanceof Uint8Array)) return succeed(file);
  const { products = [ctx.product], scope, maxBytes } = options;
  return readBackup(file, {
    products,
    ...(scope && { scope }),
    ...(maxBytes && { maxBytes }),
  });
}

export async function previewCapture(
  ctx: Context,
  capture: Capture,
  options: TransferOptions = {},
): Promise<Outcome<Preview>> {
  const plan = await planTransfer(ctx, capture, options, options.mode ?? "merge");
  if (!plan.ok) return plan;
  const datasets = Object.fromEntries(
    Object.entries(plan.value.steps).map(([id, steps]) => [
      id,
      {
        adds: countSteps(steps, "add"),
        replaces: countSteps(steps, "replace"),
        keeps: countSteps(steps, "keep"),
        removes: countSteps(steps, "remove"),
        unreadable: countSteps(steps, "unreadable"),
        conflicts: steps.filter((step) => step.conflict).length,
      },
    ]),
  );
  const { createdAt, product } = capture.manifest;
  const unknown = plan.value.unknown.map((entry) => entry.id);
  return succeed({ createdAt, product, datasets, unknown });
}

export const importCapture = (
  ctx: Context,
  capture: Capture,
  options: TransferOptions = {},
): Promise<Outcome<TransferReport>> =>
  applyCapture(ctx, capture, options, options.mode ?? "merge", "pre-import");

export async function restoreSnapshot(
  ctx: Context,
  id: string,
  options: TransferOptions = {},
): Promise<Outcome<TransferReport>> {
  const read = await readSnapshot(ctx, id);
  if (!read.ok) return read;
  const configuration = ctx.registry.list().filter((dataset) => dataset.section !== "history");
  const datasets = options.datasets ?? configuration.map((dataset) => dataset.id);
  return applyCapture(
    ctx,
    read.value,
    { ...options, datasets },
    options.mode ?? "replace",
    "pre-restore",
  );
}

export interface ResetOptions {
  readonly datasets?: readonly string[];
  /** Only after the user confirmed it. */
  readonly withoutRestorePoint?: boolean;
}

export async function resetData(
  ctx: Context,
  options: ResetOptions = {},
): Promise<Outcome<number>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const only = options.datasets && new Set(options.datasets);
  const datasets = ctx.registry.list().filter((dataset) => !only || only.has(dataset.id));
  const removed = datasets
    .flatMap((dataset) => filterKeys(keys.value, dataset))
    .map((key) => ({ key }));
  const refusal = await takeSafetySnapshot(ctx, "pre-reset", options.withoutRestorePoint);
  if (refusal) return refusal;
  const committed = await commitAndVerify(ctx, removed);
  return committed.ok ? succeed(removed.length) : committed;
}
