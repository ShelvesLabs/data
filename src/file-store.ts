import { DataError, type ErrorParams, isErrorCode } from "./errors";
import type { BackendCall } from "./ports";
import { bindStore } from "./remote";
import { createStore, type Recovery, type Store } from "./store";

type Answer = Readonly<Record<string, unknown>>;

const isAnswer = (raw: unknown): raw is Answer & { ok: boolean } =>
  typeof raw === "object" && raw !== null && typeof (raw as Answer).ok === "boolean";

function failed(raw: Answer): never {
  const code = isErrorCode(raw.code) ? raw.code : "unavailable";
  throw new DataError(code, (raw.params ?? {}) as ErrorParams);
}

/** The backend's files in one folder, without its operations: what the backend itself runs on. */
export function folderStore(call: BackendCall, folder: string): Store {
  const ask = async (method: string, args: Answer = {}): Promise<Answer> => {
    const raw = await call(method, { folder, ...args });
    if (!isAnswer(raw)) throw new DataError("unavailable", { method });
    return raw.ok ? raw : failed(raw);
  };
  return createStore("persistent", {
    read: async (key) => (await ask("data_read", { key })).value,
    write: async (key, value) => {
      await ask("data_write", { key, value });
    },
    remove: async (key) => {
      await ask("data_remove", { key });
    },
    list: async () => (await ask("data_list")).keys as string[],
    measure: async () => (await ask("data_measure")).sizes as Record<string, number>,
    commit: async (changes) => {
      await ask("data_commit", { changes });
    },
    recover: async () => (await ask("data_open")).outcome as Recovery,
  });
}

/**
 * A store of files in a folder the consumer's host gives, one file per key, through the backend's
 * `data_*` methods. The backend writes each file through a synced temporary file and a rename,
 * keeps a checksum with it and runs commits with its own journal. Data opened over it runs its
 * captures, snapshots, imports, restores, recovery and history in the backend.
 */
export const fileStore = (call: BackendCall, folder: string): Store =>
  bindStore(folderStore(call, folder), call, folder);
