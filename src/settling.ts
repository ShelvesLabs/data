import type { Context } from "./context";
import type { Failure, Outcome } from "./errors";
import { commitChanges, recoverJournal, storeBefore, undoJournal } from "./journal";
import type { Change, Recovery, Store } from "./store";

/** A store and what an unsettled commit in it means to the next call. */
export interface Settling {
  /** The store to use now: as it was before a commit that cannot be settled yet. */
  store(): Store;
  /** How settling last ended. */
  outcome(): Outcome<Recovery>;
  /** Settles what is left; the failure only when the store does not read either. */
  ready(): Promise<Failure | undefined>;
  /** Undoes a commit that answered this failure; the backend undoes its own at the next call. */
  unsettle(failure: Failure): Promise<void>;
}

/** Opens a store, settling the commit a stop left in it. */
export async function settling(store: Store): Promise<Settling> {
  let settle = recoverJournal;
  let outcome: Outcome<Recovery>;
  let before: Store | undefined;
  const attempt = async () => {
    outcome = await settle(store);
    before = outcome.ok ? undefined : await storeBefore(store, outcome);
  };
  await attempt();
  return {
    store: () => before ?? store,
    outcome: () => outcome,
    ready: async () => {
      if (!outcome.ok) await attempt();
      return outcome.ok || before ? undefined : outcome;
    },
    unsettle: async (failure) => {
      // Refused over the earlier state: nothing of it reached the store.
      if (before) return;
      settle = undoJournal;
      outcome = failure;
      if (!store.recover) await attempt();
    },
  };
}

/** What the work answers; when it fails, what it left of a commit is undone first. */
export async function settledBy<T>(ctx: Context, work: Promise<Outcome<T>>): Promise<Outcome<T>> {
  const outcome = await work;
  if (!outcome.ok) await ctx.unsettle(outcome);
  return outcome;
}

/** Commits over a context's store. */
export const commitIn = (ctx: Context, changes: readonly Change[]): Promise<Outcome> =>
  settledBy(ctx, commitChanges(ctx.store, changes));
