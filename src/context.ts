import type { Registry } from "./datasets";
import type { Failure } from "./errors";
import type { Clock, Random } from "./ports";
import type { Store } from "./store";

export interface SnapshotSettings {
  readonly minimumGap?: number;
  readonly warnAt?: number;
}

export interface Context {
  readonly store: Store;
  readonly clock: Clock;
  readonly random: Random;
  readonly registry: Registry;
  readonly product: string;
  readonly account: () => string;
  readonly snapshots: SnapshotSettings;
  watermark(): number;
  countCommit(): void;
  recoverAfter(failure: Failure): void | Promise<void>;
}
