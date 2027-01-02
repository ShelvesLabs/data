import { type ErrorParams, type Failure, fail, isErrorCode, type Outcome, succeed } from "./errors";
import type { BackendCall } from "./ports";
import type { Store } from "./store";

export type Answer = Readonly<Record<string, unknown>>;

export type Ask = (method: string, args?: Answer) => Promise<Outcome<Answer>>;

export const isAnswer = (raw: unknown): raw is Answer & { readonly ok: boolean } =>
  typeof raw === "object" && raw !== null && typeof (raw as Answer).ok === "boolean";

function toFailure(raw: Answer): Failure {
  const params = typeof raw.params === "object" && raw.params !== null ? raw.params : {};
  return fail(isErrorCode(raw.code) ? raw.code : "unavailable", params as ErrorParams);
}

export async function callBackend(
  call: BackendCall,
  method: string,
  args: Answer,
): Promise<Outcome<Answer>> {
  try {
    const raw = await call(method, args);
    if (!isAnswer(raw)) return fail("unavailable", { method });
    return raw.ok ? succeed(raw) : toFailure(raw);
  } catch {
    return fail("unavailable", { method });
  }
}

const stores = new WeakMap<Store, Ask>();
const opened = new WeakMap<object, Ask>();

export function connectStore(store: Store, call: BackendCall, folder: string): Store {
  stores.set(store, (method, args = {}) => callBackend(call, method, { folder, ...args }));
  return store;
}

export const findStoreBackend = (store: Store): Ask | undefined => stores.get(store);

export function connectData(data: object, ask: Ask): void {
  opened.set(data, ask);
}

export const findDataBackend = (data: object): Ask | undefined => opened.get(data);
