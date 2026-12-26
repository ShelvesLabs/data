/** Every code a failure carries. Each product words them in its own catalogs. */
export const ERROR_CODES = [
  "invalid-key",
  "invalid-value",
  "unavailable",
  "duplicate-dataset",
  "unknown-dataset",
  "unreadable",
  "newer-schema",
  "stale-revision",
  "missing-migration",
  "over-quota",
  "no-space",
  "no-access",
  "corrupt",
  "incomplete",
  "safety-failed",
  "unknown-snapshot",
  "too-large",
  "bad-path",
  "bad-entry",
  "checksum",
  "unknown-format",
  "newer-format",
  "wrong-product",
  "wrong-scope",
  "bad-value",
  "bad-period",
  "bad-range",
  "protocol-mismatch",
  "unconfirmed",
] as const;

/** One of {@link ERROR_CODES}. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Plain values that go with a code, for the product's text to fill in. */
export type ErrorParams = Readonly<Record<string, string | number | boolean>>;

/** What a call answers when it could not do its work. */
export interface Failure {
  /** Always false, so a check on `ok` tells a failure from a value. */
  readonly ok: false;
  /** Why the call failed. */
  readonly code: ErrorCode;
  /** Plain values for the product's text about the failure. */
  readonly params: ErrorParams;
}

/** What a call answers: its value, or a {@link Failure}. */
export type Outcome<T = undefined> = { readonly ok: true; readonly value: T } | Failure;

/** Thrown for a mistake in the calling code, such as a dataset registered twice. */
export class DataError extends Error {
  /** Why the call went wrong. */
  readonly code: ErrorCode;
  /** Plain values for the product's text about the mistake. */
  readonly params: ErrorParams;

  constructor(code: ErrorCode, params: ErrorParams = {}) {
    super(code);
    this.name = "DataError";
    this.code = code;
    this.params = params;
  }
}

const CODES: ReadonlySet<string> = new Set(ERROR_CODES);

export const isErrorCode = (value: unknown): value is ErrorCode =>
  typeof value === "string" && CODES.has(value);

export const succeed = <T>(value: T): Outcome<T> => ({ ok: true, value });

export const done: Outcome = { ok: true, value: undefined };

export const fail = (code: ErrorCode, params: ErrorParams = {}): Failure => ({
  ok: false,
  code,
  params,
});

/** The failure a thrown value stands for: its own code when it carries one, `unavailable` otherwise. */
export function failureOf(error: unknown): Failure {
  if (error instanceof DataError) return fail(error.code, error.params);
  const code = (error as { code?: unknown } | null)?.code;
  return fail(isErrorCode(code) ? code : "unavailable");
}
