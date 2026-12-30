/** Whether a store keeps its values after the process ends. */
export type StoreKind = "persistent" | "memory";

/**
 * A key-value place the consumer already has, holding JSON values. A call that fails throws or
 * rejects; an error with a `code` of `no-space` or `no-access` keeps that code, any other reads as
 * `unavailable`.
 */
export interface KeyValuePort {
  /** Whether the values outlive the process. */
  readonly kind: StoreKind;
  /** The value under the key, or `undefined` when there is none. */
  read(key: string): unknown;
  /** Stores a value under the key. */
  write(key: string, value: unknown): void | Promise<void>;
  /** Removes the key. */
  remove(key: string): void | Promise<void>;
  /**
   * Every key the port holds, when it can list them. A store over a port that lists keeps no list
   * of its own, so a write costs one port write.
   */
  list?(): readonly string[] | Promise<readonly string[]>;
}

/** The time as the consumer's place knows it. */
export interface Clock {
  /** Wall time, in milliseconds since the epoch. */
  now(): number;
  /** The IANA name of the time zone, when known. */
  readonly timeZone?: string;
  /** Minutes to add to UTC for the local time at an instant. */
  offsetMinutes(at: number): number;
}

/**
 * One call of a backend method by name with named arguments. It resolves to the method's answer,
 * `{ ok: true, ... }` or `{ ok: false, code, params }`, and rejects only when the call could not
 * be made.
 */
export type BackendCall = (
  method: string,
  args: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

/** Random bytes, for ids. */
export type Random = (size: number) => Uint8Array;

/** Calls `run` once after `delay` milliseconds; gives the call that cancels it. */
export type Schedule = (run: () => void, delay: number) => () => void;

/**
 * Where devices keep the text they share. A call that fails throws or rejects; an error whose
 * `code` is one of the library's keeps it, any other reads as `unavailable`.
 *
 * @since 0.2.0
 */
export interface CopyTransport {
  /** The text under the key, or `undefined` when there is none. */
  read(key: string): Promise<string | undefined>;
  /** Puts a text under the key, in place of any other. */
  write(key: string, text: string): Promise<void>;
  /** The longest text the place keeps whole, in UTF-16 code units, when it is known. */
  readonly ceiling?: number;
}
