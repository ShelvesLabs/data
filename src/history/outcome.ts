import type { ErrorCode, ErrorParams, Failure, Outcome } from "../index";

export const succeed = <T>(value: T): Outcome<T> => ({ ok: true, value });

export const fail = (code: ErrorCode, params: ErrorParams = {}): Failure => ({
  ok: false,
  code,
  params,
});
