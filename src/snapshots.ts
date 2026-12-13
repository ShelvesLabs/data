import { capture } from "./capture";
import type { Context } from "./context";
import { deflate, fromBase64, inflate, toBase64 } from "./deflate";
import { type Capture, contentDigest, verified } from "./envelope";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { commitChanges } from "./journal";
import { byteLength, canonical, hex, utf8 } from "./text";
import { decodeUtf8, LIMITS } from "./zip";

/** Why a snapshot was taken. `manual` is the user's; every other kind is automatic. */
export type SnapshotKind =
  | "manual"
  | "automatic"
  | "pre-import"
  | "pre-restore"
  | "pre-migration"
  | "pre-reset"
  | "pre-operation"
  | "checkpoint";

/** A snapshot as the list shows it. */
export interface SnapshotInfo {
  /** The snapshot's id. */
  readonly id: string;
  /** Why it was taken. */
  readonly kind: SnapshotKind;
  /** When it was taken, in milliseconds since the epoch. */
  readonly createdAt: number;
  /** The commit count it was read at. */
  readonly watermark: number;
  /** Bytes of the capture it holds; the store keeps it deflated where the platform can. */
  readonly size: number;
  /** The figures the consumer asked to show with it. */
  readonly counts: Readonly<Record<string, number>>;
  /** Equal for two snapshots of the same data. */
  readonly digest: string;
}

/** What asking for a snapshot did: took it, with a warning past the size, or left it out. */
export type SnapshotTaken =
  | { readonly taken: SnapshotInfo; readonly warning?: { readonly size: number } }
  | { readonly skipped: "too-soon" | "unchanged" };

const INDEX = "_snapshot:index";
const AUTOMATIC_KEPT = 5;
const snapshotKey = (id: string) => `_snapshot:${id}`;

const isInfo = (raw: unknown): raw is SnapshotInfo =>
  typeof (raw as Partial<SnapshotInfo> | null)?.id === "string";

/** The snapshots, newest first. */
export async function snapshotIndex(ctx: Context): Promise<Outcome<SnapshotInfo[]>> {
  const read = await ctx.store.read(INDEX);
  if (!read.ok) return read;
  return succeed(Array.isArray(read.value) ? read.value.filter(isInfo) : []);
}

const isCapture = (raw: unknown): raw is Capture =>
  typeof (raw as Partial<Capture> | null)?.manifest === "object" &&
  typeof (raw as Partial<Capture>).entries === "object";

/** A capture kept deflated: the zlib stream of its canonical text, in base64. */
interface Packed {
  readonly deflated: string;
}

const isPacked = (raw: unknown): raw is Packed =>
  typeof (raw as Partial<Packed> | null)?.deflated === "string";

async function packed(captured: Capture): Promise<Capture | Packed> {
  const bytes = await deflate(utf8(canonical(captured)));
  const text = bytes && toBase64(bytes);
  return text === undefined ? captured : { deflated: text };
}

function parsed(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What a stored snapshot holds, deflated or not; `undefined` when it does not unpack. */
async function unpacked(raw: unknown): Promise<unknown> {
  if (!isPacked(raw)) return raw;
  const bytes = fromBase64(raw.deflated);
  const inflated = bytes && (await inflate(bytes, LIMITS.unpacked, "deflate"));
  return inflated?.ok ? parsed(decodeUtf8(inflated.value)) : undefined;
}

/** A snapshot's capture, when it reads whole. */
export async function readSnapshot(ctx: Context, id: string): Promise<Outcome<Capture>> {
  const read = await ctx.store.read(snapshotKey(id));
  if (!read.ok) return read;
  if (read.value === undefined) return fail("unknown-snapshot", { id });
  const stored = await unpacked(read.value);
  if (!isCapture(stored)) return fail("corrupt", { id });
  const whole = verified(stored, { products: [ctx.product] });
  return whole.ok ? whole : fail("corrupt", { id, code: whole.code });
}

function tooSoon(ctx: Context, index: readonly SnapshotInfo[]): boolean {
  const last = index.find((info) => info.kind === "automatic");
  const gap = ctx.snapshots.minimumGap ?? 0;
  return last !== undefined && ctx.clock.now() - last.createdAt < gap;
}

async function written(ctx: Context, id: string, captured: Capture): Promise<Outcome<number>> {
  const saved = await ctx.store.write(snapshotKey(id), await packed(captured));
  if (!saved.ok) return saved;
  const back = await readSnapshot(ctx, id);
  return back.ok ? succeed(byteLength(canonical(captured))) : back;
}

/** Keeps the newest automatic snapshots and every manual one; the newest is always first. */
function rotated(index: readonly SnapshotInfo[]) {
  let automatic = 0;
  const keep = (info: SnapshotInfo) => info.kind === "manual" || automatic++ < AUTOMATIC_KEPT;
  const marks = index.map(keep);
  return {
    kept: index.filter((_, at) => marks[at]),
    dropped: index.filter((_, at) => !marks[at]),
  };
}

async function keep(
  ctx: Context,
  kind: SnapshotKind,
  captured: Capture,
  index: readonly SnapshotInfo[],
  counts: Readonly<Record<string, number>>,
): Promise<Outcome<SnapshotTaken>> {
  const id = hex(ctx.random(8));
  const size = await written(ctx, id, captured);
  if (!size.ok) return size;
  const { watermark } = captured.manifest;
  const info = {
    id,
    kind,
    createdAt: ctx.clock.now(),
    watermark,
    size: size.value,
    counts,
    digest: contentDigest(captured),
  };
  const { kept, dropped } = rotated([info, ...index]);
  const changes = [
    { key: INDEX, value: kept },
    ...dropped.map((old) => ({ key: snapshotKey(old.id) })),
  ];
  const committed = await commitChanges(ctx.store, changes);
  if (!committed.ok) return committed;
  const total = kept.reduce((sum, item) => sum + item.size, 0);
  const warn = total > (ctx.snapshots.warnAt ?? Number.POSITIVE_INFINITY);
  return succeed({ taken: info, ...(warn && { warning: { size: total } }) });
}

const unchanged = (kind: SnapshotKind, index: readonly SnapshotInfo[], captured: Capture) =>
  kind === "automatic" && index[0]?.digest === contentDigest(captured);

/**
 * Takes a capture of every account as a snapshot (full, unless `partial` lets it name what does
 * not read), after the read-back verifies, then rotates.
 * An automatic one is left out when the last was taken within the minimum gap or nothing changed.
 */
export async function takeSnapshot(
  ctx: Context,
  kind: SnapshotKind,
  counts: Readonly<Record<string, number>> = {},
  partial = false,
): Promise<Outcome<SnapshotTaken>> {
  const index = await snapshotIndex(ctx);
  if (!index.ok) return index;
  if (kind === "automatic" && tooSoon(ctx, index.value)) return succeed({ skipped: "too-soon" });
  const captured = await capture(ctx, { all: true, partial });
  if (!captured.ok) return captured;
  if (unchanged(kind, index.value, captured.value)) return succeed({ skipped: "unchanged" });
  return keep(ctx, kind, captured.value, index.value, counts);
}

/** Removes a snapshot of any kind, as the user asks. */
export async function removeSnapshot(ctx: Context, id: string): Promise<Outcome> {
  const index = await snapshotIndex(ctx);
  if (!index.ok) return index;
  if (!index.value.some((info) => info.id === id)) return fail("unknown-snapshot", { id });
  const kept = index.value.filter((info) => info.id !== id);
  return commitChanges(ctx.store, [{ key: INDEX, value: kept }, { key: snapshotKey(id) }]);
}

/** What a safety snapshot's outcome means to the step it guards. */
export const safetyOf = (taken: Outcome<SnapshotTaken>): Failure | undefined =>
  taken.ok ? undefined : fail("safety-failed", { code: taken.code });

/** The safety snapshot before a destructive step; `skip` only after the user confirmed going on without one. */
export async function safety(
  ctx: Context,
  kind: SnapshotKind,
  skip = false,
): Promise<Failure | undefined> {
  if (skip) return undefined;
  // What does not read is left out and named in the manifest: the step still has a way back.
  return safetyOf(await takeSnapshot(ctx, kind, {}, true));
}
