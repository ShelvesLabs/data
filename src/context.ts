import type { Registry } from "./datasets";
import type { Failure } from "./errors";
import type { Clock, Random } from "./ports";
import type { Store } from "./store";

/** How often automatic snapshots may be taken and when their size is worth a warning. */
export interface SnapshotSettings {
  /** Milliseconds between two automatic snapshots; none when left out. */
  readonly minimumGap?: number;
  /** Bytes of every snapshot together past which taking one reports a warning. */
  readonly warnAt?: number;
}

export interface Context {
  readonly store: Store;
  readonly clock: Clock;
  readonly random: Random;
  readonly registry: Registry;
  readonly product: string;
  /** The account a capture takes by default. */
  readonly account: () => string;
  readonly snapshots: SnapshotSettings;
  /** How many commits this handle has made. */
  watermark(): number;
  committed(): void;
  /** Undoes a commit that failed part way, now or before the next call. */
  unsettle(failure: Failure): void | Promise<void>;
}
