// The operations over a whole store: here, or in the backend when the store is its files. Both
// follow the same rules, and the shared fixtures hold them to the same answers.
import { type CaptureOptions, capture } from "./capture";
import type { Context } from "./context";
import type { Capture } from "./envelope";
import { type Outcome, succeed } from "./errors";
import type { Answer, Ask } from "./remote";
import {
  readSnapshot,
  removeSnapshot,
  type SnapshotInfo,
  type SnapshotKind,
  type SnapshotTaken,
  snapshotIndex,
  takeSnapshot,
} from "./snapshots";
import { type RecoveryReport, recoverAtStart } from "./startup";
import {
  importCapture,
  previewCapture,
  type Preview,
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
  snapshots: snapshotIndex,
  removeSnapshot,
  readSnapshot,
  preview: previewCapture,
  import: importCapture,
  restore: restoreSnapshot,
  reset: resetData,
  recover: recoverAtStart,
};

/** What the backend needs to run an operation as this handle would. */
export function contextArgs(ctx: Context): Answer {
  return {
    product: ctx.product,
    active: ctx.account(),
    now: ctx.clock.now(),
    watermark: ctx.watermark(),
    datasets: ctx.registry.list().map(({ id, version }) => ({ id, version })),
    ...ctx.snapshots,
  };
}

function answered<T>(ask: Ask, name: string) {
  return async (ctx: Context, method: string, args: Answer): Promise<Outcome<T>> => {
    const answer = await ask(method, { ...contextArgs(ctx), ...args });
    return answer.ok ? succeed(answer.value[name] as T) : answer;
  };
}

const never = () => false;

const anyRestored = (report: TransferReport) =>
  Object.values(report.restored).some((count) => count > 0);

// A step that may have changed the files settles them again before the next call when it fails,
// and counts as a commit when it wrote, as the same step here would.
function changing<T>(ask: Ask, name: string, wrote: (value: T) => boolean = never) {
  const run = answered<T>(ask, name);
  return async (ctx: Context, method: string, args: Answer): Promise<Outcome<T>> => {
    const outcome = await run(ctx, method, args);
    if (!outcome.ok) ctx.unsettle(outcome);
    else if (wrote(outcome.value)) ctx.committed();
    return outcome;
  };
}

/** The operations run by the backend behind a store. */
export function remoteOperations(ask: Ask): Operations {
  const report = changing<TransferReport>(ask, "report", anyRestored);
  return {
    capture: (ctx, options = {}) =>
      answered<Capture>(ask, "capture")(ctx, "data_capture", { options }),
    snapshot: (ctx, kind, counts = {}, partial = false) =>
      changing<SnapshotTaken>(ask, "snapshot")(ctx, "data_snapshot", { kind, counts, partial }),
    snapshots: (ctx) => answered<SnapshotInfo[]>(ask, "snapshots")(ctx, "data_snapshots", {}),
    removeSnapshot: async (ctx, id) => {
      const removed = await changing<unknown>(ask, "id")(ctx, "data_snapshot_remove", { id });
      return removed.ok ? succeed(undefined) : removed;
    },
    readSnapshot: (ctx, id) => answered<Capture>(ask, "capture")(ctx, "data_snapshot_read", { id }),
    preview: (ctx, capture, options = {}) =>
      answered<Preview>(ask, "preview")(ctx, "data_import_plan", { capture, options }),
    import: (ctx, capture, options = {}) => report(ctx, "data_import", { capture, options }),
    restore: (ctx, id, options = {}) => report(ctx, "data_restore", { id, options }),
    reset: (ctx, options = {}) =>
      changing<number>(ask, "removed", (removed) => removed > 0)(ctx, "data_reset", { options }),
    recover: (ctx, only) =>
      changing<RecoveryReport>(ask, "report")(ctx, "data_recover", only ? { only } : {}),
  };
}

function counted(ctx: Context, method: string, answer: Outcome<Answer>) {
  if (method === "data_history_query") return;
  if (answer.ok) ctx.committed();
  else ctx.unsettle(answer);
}

/** The history calls of a handle over the backend: queued, and counted as commits when they write. */
export function historyCalls(
  ctx: Context,
  ask: Ask,
  queued: <T>(task: () => Promise<Outcome<T>>) => Promise<Outcome<T>>,
): Ask {
  return (method, args = {}) =>
    queued(async () => {
      const answer = await ask(method, { ...contextArgs(ctx), ...args });
      counted(ctx, method, answer);
      return answer;
    });
}
