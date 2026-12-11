// A store of the backend's files carries the call that reaches the backend, so the data over it
// sends every operation there instead of running it here.
import { type ErrorParams, fail, type Failure, isErrorCode, type Outcome, succeed } from "./errors";
import type { BackendCall } from "./ports";
import type { Store } from "./store";

/** A backend method's answer, without its `ok`. */
export type Answer = Readonly<Record<string, unknown>>;

/** One backend method by name, answered as an outcome. */
export type Ask = (method: string, args?: Answer) => Promise<Outcome<Answer>>;

const isAnswer = (raw: unknown): raw is Answer & { readonly ok: boolean } =>
  typeof raw === "object" && raw !== null && typeof (raw as Answer).ok === "boolean";

function failureOf(raw: Answer): Failure {
  const params = typeof raw.params === "object" && raw.params !== null ? raw.params : {};
  return fail(isErrorCode(raw.code) ? raw.code : "unavailable", params as ErrorParams);
}

/** One call: a throw or an answer out of shape is `unavailable`, an unknown code too. */
export async function asked(
  call: BackendCall,
  method: string,
  args: Answer,
): Promise<Outcome<Answer>> {
  try {
    const raw = await call(method, args);
    if (!isAnswer(raw)) return fail("unavailable", { method });
    return raw.ok ? succeed(raw) : failureOf(raw);
  } catch {
    return fail("unavailable", { method });
  }
}

const stores = new WeakMap<Store, Ask>();
const opened = new WeakMap<object, Ask>();

/** Marks a store as the backend's files in one folder. */
export function bindStore(store: Store, call: BackendCall, folder: string): Store {
  stores.set(store, (method, args = {}) => asked(call, method, { folder, ...args }));
  return store;
}

/** The backend behind a store, if it is the backend's. */
export const storeBackend = (store: Store): Ask | undefined => stores.get(store);

/** Marks an opened data handle with the backend calls it queues. */
export function bindData(data: object, ask: Ask): void {
  opened.set(data, ask);
}

/** The backend calls of an opened data handle, in its queue, when it has a backend. */
export const backendOf = (data: object): Ask | undefined => opened.get(data);
