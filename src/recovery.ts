import type { Context } from "./context";
import type { Failure, Outcome } from "./errors";
import { commitChanges, openStoreBefore, recoverJournal, undoJournal } from "./journal";
import type { Change, Recovery, Store } from "./store";

interface RecoveredStore {
  store(): Store;
  outcome(): Outcome<Recovery>;
  ready(): Promise<Failure | undefined>;
  recoverAfter(failure: Failure): Promise<void>;
}

export async function recoverStore(store: Store): Promise<RecoveredStore> {
  let settle = recoverJournal;
  let outcome: Outcome<Recovery>;
  let before: Store | undefined;
  const attempt = async () => {
    outcome = await settle(store);
    before = outcome.ok ? undefined : await openStoreBefore(store, outcome);
  };
  await attempt();
  return {
    store: () => before ?? store,
    outcome: () => outcome,
    ready: async () => {
      if (!outcome.ok) await attempt();
      return outcome.ok || before ? undefined : outcome;
    },
    recoverAfter: async (failure) => {
      // Refused over the earlier state: nothing of it reached the store.
      if (before) return;
      settle = undoJournal;
      outcome = failure;
      if (!store.recover) await attempt();
    },
  };
}

export async function recoverIfFailed<T>(
  ctx: Context,
  work: Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  const outcome = await work;
  if (!outcome.ok) await ctx.recoverAfter(outcome);
  return outcome;
}

export const commitInStore = (ctx: Context, changes: readonly Change[]): Promise<Outcome> =>
  recoverIfFailed(ctx, commitChanges(ctx.store, changes));
