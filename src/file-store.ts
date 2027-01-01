import { DataError, type ErrorParams, isErrorCode } from "./errors";
import type { BackendCall } from "./ports";
import { type Answer, connectStore, isAnswer } from "./remote";
import { createStore, type Recovery, type Store } from "./store";

export function folderStore(call: BackendCall, folder: string): Store {
  const ask = async (method: string, args: Answer = {}): Promise<Answer> => {
    const raw = await call(method, { folder, ...args });
    if (!isAnswer(raw)) throw new DataError("unavailable", { method });
    if (raw.ok) return raw;
    const code = isErrorCode(raw.code) ? raw.code : "unavailable";
    throw new DataError(code, (raw.params ?? {}) as ErrorParams);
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

export const fileStore = (call: BackendCall, folder: string): Store =>
  connectStore(folderStore(call, folder), call, folder);
