import type { Context } from "../context";
import { openData } from "../data";
import { createRegistry, type Dataset } from "../datasets";
import { type Failure, fail, type Outcome } from "../errors";
import { folderStore } from "../file-store";
import { consolidateLocally, retainLocally } from "../history/compact";
import { checkRange } from "../history/periods";
import { queryRange } from "../history/query";
import { mergeHistory, removeLocally } from "../history/remove";
import type { HistoryDataset } from "../history/segments";
import { writeParts } from "../history/writer";
import { localOperations } from "../operations";
import type { BackendCall, Random } from "../ports";

type Args = Readonly<Record<string, unknown>>;
type Run = (ctx: Context, args: Args) => Promise<Outcome<unknown>>;
type Operation = (call: BackendCall, args: Args) => Promise<Args>;

export interface MemoryOperations {
  readonly datasets?: readonly Dataset[];
  readonly random?: Random;
}

const zeros: Random = (size) => new Uint8Array(size);

const toAnswer = (outcome: Outcome<unknown>, name: string): Args =>
  outcome.ok
    ? { ok: true, ...(outcome.value === undefined ? {} : { [name]: outcome.value }) }
    : { ok: false, code: outcome.code, params: outcome.params };

interface Declared {
  readonly id: string;
  readonly version: number;
}

function buildRegistry(
  known: readonly Dataset[],
  declared: unknown,
): Outcome<ReturnType<typeof createRegistry>> {
  const registry = createRegistry();
  for (const { id, version } of (declared as Declared[] | undefined) ?? []) {
    const dataset = known.find((item) => item.id === id);
    if (!dataset || dataset.version !== version)
      return fail("unknown-dataset", { dataset: id, version });
    registry.register(dataset);
  }
  return { ok: true, value: registry };
}

function buildContext(call: BackendCall, args: Args, known: MemoryOperations): Outcome<Context> {
  const registry = buildRegistry(known.datasets ?? [], args.datasets);
  if (!registry.ok) return registry;
  const { minimumGap, warnAt } = args as { minimumGap?: number; warnAt?: number };
  return {
    ok: true,
    value: {
      store: folderStore(call, args.folder as string),
      clock: { now: () => (args.now as number | undefined) ?? 0, offsetMinutes: () => 0 },
      random: known.random ?? zeros,
      registry: registry.value,
      product: args.product as string,
      account: () => args.active as string,
      snapshots: {
        ...(minimumGap !== undefined && { minimumGap }),
        ...(warnAt !== undefined && { warnAt }),
      },
      watermark: () => args.watermark as number,
      countCommit: () => undefined,
      recoverAfter: () => undefined,
    },
  };
}

function createOperation(name: string, run: Run, known: MemoryOperations): Operation {
  return async (call, args) => {
    const ctx = buildContext(call, args, known);
    return toAnswer(ctx.ok ? await run(ctx.value, args) : ctx, name);
  };
}

const options = (args: Args) => (args.options ?? {}) as never;
const ops = localOperations;

const RUNS: Record<string, [string, Run]> = {
  data_capture: ["capture", (ctx, args) => ops.capture(ctx, options(args))],
  data_snapshot: [
    "snapshot",
    (ctx, args) =>
      ops.snapshot(ctx, args.kind as never, args.counts as never, args.partial as boolean),
  ],
  data_snapshots: ["snapshots", (ctx) => ops.snapshots(ctx)],
  data_snapshot_remove: ["id", (ctx, args) => ops.removeSnapshot(ctx, args.id as string)],
  data_snapshot_read: ["capture", (ctx, args) => ops.readSnapshot(ctx, args.id as string)],
  data_import_plan: [
    "preview",
    (ctx, args) => ops.preview(ctx, args.capture as never, options(args)),
  ],
  data_import: ["report", (ctx, args) => ops.import(ctx, args.capture as never, options(args))],
  data_restore: ["report", (ctx, args) => ops.restore(ctx, args.id as string, options(args))],
  data_reset: ["removed", (ctx, args) => ops.reset(ctx, options(args))],
  data_recover: ["report", (ctx, args) => ops.recover(ctx, args.only as never)],
};

type HistoryRun = (
  data: Awaited<ReturnType<typeof openData>>["data"],
  dataset: HistoryDataset,
  args: Args,
) => Promise<Outcome<unknown>>;

const account = (args: Args) => args.account as string | undefined;

function removeRange(data: Parameters<HistoryRun>[0], dataset: HistoryDataset, args: Args) {
  const range = args.range ? checkRange(args.range as never) : undefined;
  if (range && !range.ok) return Promise.resolve(range);
  const everything = { from: "0000-01-01", to: "9999-12-31" };
  return removeLocally(data, dataset, range?.value ?? everything, args.at as number, account(args));
}

const HISTORY: Record<string, [string, HistoryRun]> = {
  data_history_write: [
    "written",
    (data, dataset, args) => writeParts(data, dataset, args.account as string, args.parts as never),
  ],
  data_history_query: [
    "results",
    (data, dataset, args) => queryRange(data, dataset, args.query as never),
  ],
  data_history_consolidate: [
    "changed",
    (data, dataset, args) => consolidateLocally(data, dataset, args.month as string, account(args)),
  ],
  data_history_retain: [
    "changed",
    (data, dataset, args) =>
      retainLocally(data, dataset, args as never, args.month as string, account(args)),
  ],
  data_history_remove: ["changed", removeRange],
  data_history_merge: [
    "merged",
    (data, dataset, args) =>
      mergeHistory(data, dataset, args.segments as never, { revive: args.revive as boolean }),
  ],
};

async function openHistory(
  call: BackendCall,
  args: Args,
  known: MemoryOperations,
): Promise<Outcome<[Parameters<HistoryRun>[0], HistoryDataset]>> {
  const dataset = known.datasets?.find((item) => item.id === args.dataset);
  if (!dataset) return fail("unknown-dataset", { dataset: String(args.dataset) });
  const { data } = await openData({
    store: folderStore(call, args.folder as string),
    product: args.product as string,
    clock: { now: () => (args.now as number | undefined) ?? 0, offsetMinutes: () => 0 },
  });
  data.registerDataset(dataset);
  return { ok: true, value: [data, dataset as HistoryDataset] };
}

function createHistoryOperation(name: string, run: HistoryRun, known: MemoryOperations): Operation {
  return async (call, args) => {
    const opened = await openHistory(call, args, known);
    return toAnswer(opened.ok ? await run(...opened.value, args) : (opened as Failure), name);
  };
}

export function memoryOperations(known: MemoryOperations): Record<string, Operation> {
  const plain = Object.entries(RUNS).map(([method, [name, run]]) => [
    method,
    createOperation(name, run, known),
  ]);
  const history = Object.entries(HISTORY).map(([method, [name, run]]) => [
    method,
    createHistoryOperation(name, run, known),
  ]);
  return Object.fromEntries([...plain, ...history]);
}
