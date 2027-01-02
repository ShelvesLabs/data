import { type CaptureOptions, capture } from "./capture";
import type { Context } from "./context";
import type { Capture } from "./envelope";
import { type Outcome, succeed } from "./errors";
import type { Answer, Ask } from "./remote";
import {
  readSnapshot,
  readSnapshotIndex,
  removeSnapshot,
  type SnapshotInfo,
  type SnapshotKind,
  type SnapshotTaken,
  takeSnapshot,
} from "./snapshots";
import { type RecoveryReport, recoverData } from "./startup";
import {
  importCapture,
  type Preview,
  previewCapture,
  type ResetOptions,
  resetData,
  restoreSnapshot,
  type TransferOptions,
  type TransferReport,
} from "./transfer";

type Counts = Readonly<Record<string, number>>;

export interface Operations {
  capture(ctx: Context, options?: CaptureOptions): Promise<Outcome<Capture>>;
  snapshot(
    ctx: Context,
    kind: SnapshotKind,
    counts?: Counts,
    partial?: boolean,
  ): Promise<Outcome<SnapshotTaken>>;
  snapshots(ctx: Context): Promise<Outcome<SnapshotInfo[]>>;
  removeSnapshot(ctx: Context, id: string): Promise<Outcome>;
  readSnapshot(ctx: Context, id: string): Promise<Outcome<Capture>>;
  preview(ctx: Context, capture: Capture, options?: TransferOptions): Promise<Outcome<Preview>>;
  import(
    ctx: Context,
    capture: Capture,
    options?: TransferOptions,
  ): Promise<Outcome<TransferReport>>;
  restore(ctx: Context, id: string, options?: TransferOptions): Promise<Outcome<TransferReport>>;
  reset(ctx: Context, options?: ResetOptions): Promise<Outcome<number>>;
  recover(ctx: Context, only?: readonly string[]): Promise<Outcome<RecoveryReport>>;
}

export const localOperations: Operations = {
  capture,
  snapshot: takeSnapshot,
  snapshots: readSnapshotIndex,
  removeSnapshot,
  readSnapshot,
  preview: previewCapture,
  import: importCapture,
  restore: restoreSnapshot,
  reset: resetData,
  recover: recoverData,
};

function buildContextArgs(ctx: Context): Answer {
  return {
    product: ctx.product,
    active: ctx.account(),
    now: ctx.clock.now(),
    watermark: ctx.watermark(),
    datasets: ctx.registry.list().map(({ id, version }) => ({ id, version })),
    ...ctx.snapshots,
  };
}

const hasRestored = (report: TransferReport) =>
  Object.values(report.restored).some((count) => count > 0);

export function remoteOperations(ask: Ask): Operations {
  async function read<T>(
    ctx: Context,
    method: string,
    args: Answer,
    name: string,
  ): Promise<Outcome<T>> {
    const answer = await ask(method, { ...buildContextArgs(ctx), ...args });
    return answer.ok ? succeed(answer.value[name] as T) : answer;
  }

  async function change<T>(
    ctx: Context,
    method: string,
    args: Answer,
    name: string,
    hasWritten: (value: T) => boolean = () => false,
  ): Promise<Outcome<T>> {
    const outcome = await read<T>(ctx, method, args, name);
    if (!outcome.ok) ctx.recoverAfter(outcome);
    else if (hasWritten(outcome.value)) ctx.countCommit();
    return outcome;
  }

  return {
    capture: (ctx, options = {}) => read(ctx, "data_capture", { options }, "capture"),
    snapshot: (ctx, kind, counts = {}, partial = false) =>
      change(ctx, "data_snapshot", { kind, counts, partial }, "snapshot"),
    snapshots: (ctx) => read(ctx, "data_snapshots", {}, "snapshots"),
    removeSnapshot: async (ctx, id) => {
      const removed = await change(ctx, "data_snapshot_remove", { id }, "id");
      return removed.ok ? succeed(undefined) : removed;
    },
    readSnapshot: (ctx, id) => read(ctx, "data_snapshot_read", { id }, "capture"),
    preview: (ctx, capture, options = {}) =>
      read(ctx, "data_import_plan", { capture, options }, "preview"),
    import: (ctx, capture, options = {}) =>
      change(ctx, "data_import", { capture, options }, "report", hasRestored),
    restore: (ctx, id, options = {}) =>
      change(ctx, "data_restore", { id, options }, "report", hasRestored),
    reset: (ctx, options = {}) =>
      change(ctx, "data_reset", { options }, "removed", (removed: number) => removed > 0),
    recover: (ctx, only) => change(ctx, "data_recover", only ? { only } : {}, "report"),
  };
}

export function createHistoryAsk(
  ctx: Context,
  ask: Ask,
  enqueue: <T>(task: () => Promise<Outcome<T>>) => Promise<Outcome<T>>,
): Ask {
  return (method, args = {}) =>
    enqueue(async () => {
      const answer = await ask(method, { ...buildContextArgs(ctx), ...args });
      if (method === "data_history_query") return answer;
      if (answer.ok) ctx.countCommit();
      else ctx.recoverAfter(answer);
      return answer;
    });
}
