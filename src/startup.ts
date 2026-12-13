// Recovery at start: set aside what does not read, then offer the newest snapshot that does.
import { keysOf } from "./capture";
import type { Context } from "./context";
import type { Dataset } from "./datasets";
import { decode } from "./documents";
import { done, type Outcome, succeed } from "./errors";
import { commitChanges } from "./journal";
import { datasetOf } from "./keys";
import { readSnapshot, type SnapshotInfo, snapshotIndex } from "./snapshots";
import { canonical } from "./text";

/** A snapshot that can bring back what did not read, and what may be lost since it was taken. */
export interface RecoveryOffer {
  /** The snapshot that carries the unreadable datasets. */
  readonly snapshot: SnapshotInfo;
  /** The unreadable datasets it carries. */
  readonly datasets: readonly string[];
  /** Documents of those datasets written after it was taken. */
  readonly changedSince: number;
}

/** What recovery at start found. Nothing is applied: the consumer restores the offer if it wants. */
export interface RecoveryReport {
  /** Datasets with a document that does not read. */
  readonly unreadable: readonly string[];
  /** Copies set aside in this run. */
  readonly quarantined: number;
  /** The newest snapshot that can bring back what did not read; none when no valid one carries
   *  it. */
  readonly offer?: RecoveryOffer;
  /** Unreadable datasets no valid point carries: the consumer goes on without them. */
  readonly degraded: readonly string[];
}

const QUARANTINE = "_quarantine:";
const KEPT_COPIES = 3;
const KEPT_FOR = 7 * 24 * 60 * 60 * 1000;

interface Scan {
  readonly bad: { readonly key: string; readonly raw: unknown }[];
  readonly written: Map<string, number[]>;
}

async function scanKey(ctx: Context, dataset: Dataset, key: string, scan: Scan): Promise<void> {
  const read = await ctx.store.read(key);
  const raw = read.ok ? read.value : undefined;
  const document = raw === undefined ? undefined : decode(dataset, raw);
  if (document?.ok) scan.written.get(dataset.id)?.push(document.value.updatedAt);
  else scan.bad.push({ key, raw: raw ?? null });
}

async function scanned(
  ctx: Context,
  datasets: readonly Dataset[],
  keys: readonly string[],
): Promise<Scan> {
  const scan: Scan = { bad: [], written: new Map(datasets.map((d) => [d.id, []])) };
  for (const dataset of datasets) {
    for (const key of keysOf(keys, dataset)) await scanKey(ctx, dataset, key, scan);
  }
  return scan;
}

interface Copy {
  readonly key: string;
  readonly at: number;
  readonly of: string;
}

function copiesIn(keys: readonly string[]): Copy[] {
  return keys
    .filter((key) => key.startsWith(QUARANTINE))
    .map((key) => {
      const [at = "0", ...rest] = key.slice(QUARANTINE.length).split(":");
      return { key, at: Number(at), of: rest.join(":") };
    })
    .sort((a, b) => b.at - a.at);
}

async function fresh(
  ctx: Context,
  copies: readonly Copy[],
  key: string,
  raw: unknown,
): Promise<boolean> {
  const newest = copies.find((copy) => copy.of === key);
  if (!newest) return true;
  const read = await ctx.store.read(newest.key);
  return !read.ok || canonical(read.value) !== canonical(raw);
}

// Per dataset, the newest copies inside the window stay; the rest go.
function pruned(copies: readonly Copy[], now: number): string[] {
  const seen = new Map<string, number>();
  return copies
    .filter((copy) => {
      const id = datasetOf(copy.of);
      const rank = (seen.get(id) ?? 0) + 1;
      seen.set(id, rank);
      return rank > KEPT_COPIES || now - copy.at > KEPT_FOR;
    })
    .map((copy) => copy.key);
}

async function quarantine(
  ctx: Context,
  scan: Scan,
  keys: readonly string[],
): Promise<Outcome<number>> {
  const now = ctx.clock.now();
  const before = copiesIn(keys);
  const added: Copy[] = [];
  for (const { key, raw } of scan.bad) {
    if (await fresh(ctx, before, key, raw))
      added.push({ key: `${QUARANTINE}${now}:${key}`, at: now, of: key });
  }
  const values = new Map(scan.bad.map(({ key, raw }) => [key, raw]));
  const all = [...added, ...before].sort((a, b) => b.at - a.at);
  const changes = [
    ...added.map((copy) => ({ key: copy.key, value: values.get(copy.of) })),
    ...pruned(all, now).map((key) => ({ key })),
  ];
  const committed = changes.length ? await commitChanges(ctx.store, changes) : done;
  return committed.ok ? succeed(added.length) : committed;
}

async function newestWhole(
  ctx: Context,
): Promise<{ info: SnapshotInfo; carried: Set<string> } | undefined> {
  const index = await snapshotIndex(ctx);
  for (const info of index.ok ? index.value : []) {
    const read = await readSnapshot(ctx, info.id);
    if (read.ok)
      return { info, carried: new Set(read.value.manifest.datasets.map((entry) => entry.id)) };
  }
  return undefined;
}

function offerOf(
  found: Awaited<ReturnType<typeof newestWhole>>,
  unreadable: readonly string[],
  scan: Scan,
) {
  const datasets = unreadable.filter((id) => found?.carried.has(id));
  if (!found || !datasets.length) return undefined;
  const after = (id: string) =>
    (scan.written.get(id) ?? []).filter((at) => at > found.info.createdAt).length;
  const changedSince = datasets.reduce((sum, id) => sum + after(id), 0);
  return { snapshot: found.info, datasets, changedSince };
}

/** Checks the datasets (every registered one when left out), quarantines what does not read and finds a way back. */
export async function recoverAtStart(
  ctx: Context,
  only?: readonly string[],
): Promise<Outcome<RecoveryReport>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const datasets = ctx.registry.list().filter((dataset) => !only || only.includes(dataset.id));
  const scan = await scanned(ctx, datasets, keys.value);
  const unreadable = [...new Set(scan.bad.map(({ key }) => datasetOf(key)))];
  const quarantined = await quarantine(ctx, scan, keys.value);
  if (!quarantined.ok) return quarantined;
  const offer = unreadable.length ? offerOf(await newestWhole(ctx), unreadable, scan) : undefined;
  const degraded = unreadable.filter((id) => !offer?.datasets.includes(id));
  return succeed({ unreadable, quarantined: quarantined.value, degraded, ...(offer && { offer }) });
}
