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

export type ErrorCode = (typeof ERROR_CODES)[number];

export type ErrorParams = Readonly<Record<string, string | number | boolean>>;

export interface Failure {
  readonly ok: false;
  readonly code: ErrorCode;
  readonly params: ErrorParams;
}

export type Outcome<T = undefined> = { readonly ok: true; readonly value: T } | Failure;

export class DataError extends Error {
  readonly code: ErrorCode;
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

export function failureOf(error: unknown): Failure {
  if (error instanceof DataError) return fail(error.code, error.params);
  const code = (error as { code?: unknown } | null)?.code;
  return fail(isErrorCode(code) ? code : "unavailable");
}
