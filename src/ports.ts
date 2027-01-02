export type StoreKind = "persistent" | "memory";

/** An error thrown with the `code` `no-space` or `no-access` keeps it; others are `unavailable`. */
export interface KeyValuePort {
  readonly kind: StoreKind;
  read(key: string): unknown;
  write(key: string, value: unknown): void | Promise<void>;
  remove(key: string): void | Promise<void>;
  list?(): readonly string[] | Promise<readonly string[]>;
}

export interface Clock {
  now(): number;
  readonly timeZone?: string;
  /** Minutes to add to UTC: the opposite sign of `Date.getTimezoneOffset`. */
  offsetMinutes(at: number): number;
}

/** Resolves to `{ ok: true, ... }` or `{ ok: false, code, params }`. */
export type BackendCall = (
  method: string,
  args: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

export type Random = (size: number) => Uint8Array;

export type Schedule = (run: () => void, delay: number) => () => void;

export interface CopyTransport {
  read(key: string): Promise<string | undefined>;
  write(key: string, text: string): Promise<void>;
  /** In UTF-16 code units, as `text.length`. */
  readonly ceiling?: number;
}
