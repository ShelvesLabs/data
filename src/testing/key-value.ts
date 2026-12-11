import type { KeyValuePort, StoreKind } from "../ports";

/** A key-value port held in memory, as JSON text, with its keys open to the test. */
export interface MemoryKeyValue extends KeyValuePort {
  /** Every key the port holds, sorted. */
  keys(): string[];
}

/** A {@link MemoryKeyValue} that reports the given kind, `persistent` by default. */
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
