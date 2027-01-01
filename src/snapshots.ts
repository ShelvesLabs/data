import { capture } from "./capture";
import type { Context } from "./context";
import { deflate, fromBase64, inflate, toBase64 } from "./deflate";
import { type Capture, digestCapture, verifyBackup } from "./envelope";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { SNAPSHOT } from "./keys";
import { commitInStore } from "./recovery";
import { byteLength, canonicalJson, parseJson, toHex, utf8 } from "./text";
import { decodeUtf8, LIMITS } from "./zip";

/** Only `manual` ones stay until the user removes them. */
export type SnapshotKind =
  | "manual"
  | "automatic"
  | "pre-import"
  | "pre-restore"
  | "pre-migration"
  | "pre-reset"
  | "pre-operation"
  | "checkpoint";

export interface SnapshotInfo {
  readonly id: string;
  readonly kind: SnapshotKind;
  readonly createdAt: number;
  readonly watermark: number;
  readonly size: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly digest: string;
}

export type SnapshotTaken =
  | { readonly taken: SnapshotInfo; readonly warning?: { readonly size: number } }
  | { readonly skipped: "too-soon" | "unchanged" };

const INDEX = `${SNAPSHOT}index`;
const AUTOMATIC_KEPT = 5;

const isInfo = (raw: unknown): raw is SnapshotInfo =>
  typeof (raw as Partial<SnapshotInfo> | null)?.id === "string";

export async function readSnapshotIndex(ctx: Context): Promise<Outcome<SnapshotInfo[]>> {
  const read = await ctx.store.read(INDEX);
  if (!read.ok) return read;
  return succeed(Array.isArray(read.value) ? read.value.filter(isInfo) : []);
}

const isCapture = (raw: unknown): raw is Capture =>
  typeof (raw as Partial<Capture> | null)?.manifest === "object" &&
  typeof (raw as Partial<Capture>).entries === "object";

interface Packed {
  readonly deflated: string;
}

async function packCapture(captured: Capture): Promise<Capture | Packed> {
  const bytes = await deflate(utf8(canonicalJson(captured)));
  const deflated = bytes && toBase64(bytes);
  return deflated === undefined ? captured : { deflated };
}

async function unpackCapture(raw: unknown): Promise<unknown> {
  const deflated = (raw as Partial<Packed> | null)?.deflated;
  if (typeof deflated !== "string") return raw;
  const bytes = fromBase64(deflated);
  const inflated = bytes && (await inflate(bytes, LIMITS.unpacked, "deflate"));
  return inflated?.ok ? parseJson(decodeUtf8(inflated.value)) : undefined;
}

export async function readSnapshot(ctx: Context, id: string): Promise<Outcome<Capture>> {
  const read = await ctx.store.read(`${SNAPSHOT}${id}`);
  if (!read.ok) return read;
  if (read.value === undefined) return fail("unknown-snapshot", { id });
  const captured = await unpackCapture(read.value);
  if (!isCapture(captured)) return fail("corrupt", { id });
  const verified = verifyBackup(captured, { products: [ctx.product] });
  return verified.ok ? verified : fail("corrupt", { id, code: verified.code });
}

function rotateSnapshots(index: readonly SnapshotInfo[]) {
  const kept: SnapshotInfo[] = [];
  const dropped: SnapshotInfo[] = [];
  let automatic = 0;
  for (const info of index) {
    if (info.kind === "manual" || automatic++ < AUTOMATIC_KEPT) kept.push(info);
    else dropped.push(info);
  }
  return { kept, dropped };
}

async function saveSnapshot(
  ctx: Context,
  kind: SnapshotKind,
  captured: Capture,
  index: readonly SnapshotInfo[],
  counts: Readonly<Record<string, number>>,
): Promise<Outcome<SnapshotTaken>> {
  const id = toHex(ctx.random(8));
  const saved = await ctx.store.write(`${SNAPSHOT}${id}`, await packCapture(captured));
  if (!saved.ok) return saved;
  const readBack = await readSnapshot(ctx, id);
  if (!readBack.ok) return readBack;
  const info = {
    id,
    kind,
    createdAt: ctx.clock.now(),
    watermark: captured.manifest.watermark,
    size: byteLength(canonicalJson(captured)),
    counts,
    digest: digestCapture(captured),
  };
  const { kept, dropped } = rotateSnapshots([info, ...index]);
  const committed = await commitInStore(ctx, [
    { key: INDEX, value: kept },
    ...dropped.map((old) => ({ key: `${SNAPSHOT}${old.id}` })),
  ]);
  if (!committed.ok) return committed;
  const size = kept.reduce((sum, item) => sum + item.size, 0);
  const isLarge = size > (ctx.snapshots.warnAt ?? Number.POSITIVE_INFINITY);
  return succeed({ taken: info, ...(isLarge && { warning: { size } }) });
}

export async function takeSnapshot(
  ctx: Context,
  kind: SnapshotKind,
  counts: Readonly<Record<string, number>> = {},
  partial = false,
): Promise<Outcome<SnapshotTaken>> {
  const index = await readSnapshotIndex(ctx);
  if (!index.ok) return index;
  const last = index.value.find((info) => info.kind === "automatic");
  const age = last ? ctx.clock.now() - last.createdAt : Number.POSITIVE_INFINITY;
  if (kind === "automatic" && age < (ctx.snapshots.minimumGap ?? 0))
    return succeed({ skipped: "too-soon" });
  const captured = await capture(ctx, { all: true, partial });
  if (!captured.ok) return captured;
  if (kind === "automatic" && index.value[0]?.digest === digestCapture(captured.value))
    return succeed({ skipped: "unchanged" });
  return saveSnapshot(ctx, kind, captured.value, index.value, counts);
}

export async function removeSnapshot(ctx: Context, id: string): Promise<Outcome> {
  const index = await readSnapshotIndex(ctx);
  if (!index.ok) return index;
  if (!index.value.some((info) => info.id === id)) return fail("unknown-snapshot", { id });
  const kept = index.value.filter((info) => info.id !== id);
  return commitInStore(ctx, [{ key: INDEX, value: kept }, { key: `${SNAPSHOT}${id}` }]);
}

export const checkSafetySnapshot = (taken: Outcome<SnapshotTaken>): Failure | undefined =>
  taken.ok ? undefined : fail("safety-failed", { code: taken.code });

export async function takeSafetySnapshot(
  ctx: Context,
  kind: SnapshotKind,
  skip = false,
): Promise<Failure | undefined> {
  if (skip) return undefined;
  // Partial: what does not read is named in the manifest instead of blocking the step.
  return checkSafetySnapshot(await takeSnapshot(ctx, kind, {}, true));
}
