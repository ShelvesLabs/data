import type { Context } from "./context";
import type { Dataset } from "./datasets";
import { decode, filterKeys } from "./documents";
import { done, type Outcome, succeed } from "./errors";
import { getDatasetId, QUARANTINE } from "./keys";
import { commitInStore } from "./recovery";
import { readSnapshot, readSnapshotIndex, type SnapshotInfo } from "./snapshots";
import type { Change } from "./store";
import { canonicalJson } from "./text";

export interface RecoveryOffer {
  readonly snapshot: SnapshotInfo;
  readonly datasets: readonly string[];
  readonly changedSince: number;
}

export interface RecoveryReport {
  readonly unreadable: readonly string[];
  readonly quarantined: number;
  readonly offer?: RecoveryOffer;
  readonly degraded: readonly string[];
}

const KEPT_COPIES = 3;
const KEPT_FOR = 7 * 24 * 60 * 60 * 1000;

interface Scan {
  readonly unreadable: { readonly key: string; readonly raw: unknown }[];
  readonly updatedAt: Map<string, number[]>;
}

async function scanDatasets(
  ctx: Context,
  datasets: readonly Dataset[],
  keys: readonly string[],
): Promise<Scan> {
  const unreadable: Scan["unreadable"] = [];
  const updatedAt: Scan["updatedAt"] = new Map();
  for (const dataset of datasets) {
    const times: number[] = [];
    for (const key of filterKeys(keys, dataset)) {
      const read = await ctx.store.read(key);
      const raw = read.ok ? read.value : undefined;
      const document = raw === undefined ? undefined : decode(dataset, raw);
      if (document?.ok) times.push(document.value.updatedAt);
      else unreadable.push({ key, raw: raw ?? null });
    }
    updatedAt.set(dataset.id, times);
  }
  return { unreadable, updatedAt };
}

interface Copy {
  readonly key: string;
  readonly at: number;
  readonly original: string;
}

function parseCopy(key: string): Copy {
  const [at = "0", ...original] = key.slice(QUARANTINE.length).split(":");
  return { key, at: Number(at), original: original.join(":") };
}

const byNewest = (a: Copy, b: Copy) => b.at - a.at;

async function isCopied(
  ctx: Context,
  copies: readonly Copy[],
  key: string,
  raw: unknown,
): Promise<boolean> {
  const newest = copies.find((copy) => copy.original === key);
  if (!newest) return false;
  const read = await ctx.store.read(newest.key);
  return read.ok && canonicalJson(read.value) === canonicalJson(raw);
}

function findExpired(copies: readonly Copy[], now: number): Copy[] {
  const counts = new Map<string, number>();
  return copies.filter((copy) => {
    const id = getDatasetId(copy.original);
    const count = (counts.get(id) ?? 0) + 1;
    counts.set(id, count);
    return count > KEPT_COPIES || now - copy.at > KEPT_FOR;
  });
}

async function quarantine(
  ctx: Context,
  unreadable: Scan["unreadable"],
  keys: readonly string[],
): Promise<Outcome<number>> {
  const now = ctx.clock.now();
  const earlier = keys
    .filter((key) => key.startsWith(QUARANTINE))
    .map(parseCopy)
    .sort(byNewest);
  const added: Copy[] = [];
  const changes: Change[] = [];
  for (const { key, raw } of unreadable) {
    if (await isCopied(ctx, earlier, key, raw)) continue;
    const copy = { key: `${QUARANTINE}${now}:${key}`, at: now, original: key };
    added.push(copy);
    changes.push({ key: copy.key, value: raw });
  }
  const expired = findExpired([...added, ...earlier].sort(byNewest), now);
  changes.push(...expired.map(({ key }) => ({ key })));
  const committed = changes.length ? await commitInStore(ctx, changes) : done;
  return committed.ok ? succeed(added.length) : committed;
}

async function findOffer(
  ctx: Context,
  unreadable: readonly string[],
  updatedAt: Scan["updatedAt"],
): Promise<RecoveryOffer | undefined> {
  const index = await readSnapshotIndex(ctx);
  for (const snapshot of index.ok ? index.value : []) {
    const read = await readSnapshot(ctx, snapshot.id);
    if (!read.ok) continue;
    const captured = new Set(read.value.manifest.datasets.map((entry) => entry.id));
    const datasets = unreadable.filter((id) => captured.has(id));
    if (!datasets.length) return undefined;
    const times = datasets.flatMap((id) => updatedAt.get(id) ?? []);
    const changedSince = times.filter((at) => at > snapshot.createdAt).length;
    return { snapshot, datasets, changedSince };
  }
  return undefined;
}

export async function recoverData(
  ctx: Context,
  only?: readonly string[],
): Promise<Outcome<RecoveryReport>> {
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const datasets = ctx.registry.list().filter((dataset) => !only || only.includes(dataset.id));
  const scan = await scanDatasets(ctx, datasets, keys.value);
  const unreadable = [...new Set(scan.unreadable.map(({ key }) => getDatasetId(key)))];
  const quarantined = await quarantine(ctx, scan.unreadable, keys.value);
  if (!quarantined.ok) return quarantined;
  const offer = unreadable.length ? await findOffer(ctx, unreadable, scan.updatedAt) : undefined;
  const degraded = unreadable.filter((id) => !offer?.datasets.includes(id));
  return succeed({ unreadable, quarantined: quarantined.value, degraded, ...(offer && { offer }) });
}
