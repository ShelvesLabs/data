import type { KeyValuePort, StoreKind } from "../ports";

export interface MemoryKeyValue extends KeyValuePort {
  keys(): string[];
}

export function memoryKeyValue(kind: StoreKind = "persistent"): MemoryKeyValue {
  const texts = new Map<string, string>();
  return {
    kind,
    read: (key) => {
      const text = texts.get(key);
      return text === undefined ? undefined : JSON.parse(text);
    },
    write: (key, value) => {
      texts.set(key, JSON.stringify(value));
    },
    remove: (key) => {
      texts.delete(key);
    },
    keys: () => [...texts.keys()].sort(),
  };
}
