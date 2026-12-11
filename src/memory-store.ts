import { createStore, type Store } from "./store";
import { byteLength } from "./text";

/** A store that lives as long as the process: for tests, previews and places with no storage. */
export function memoryStore(): Store {
  const texts = new Map<string, string>();
  return createStore("memory", {
    read: (key) => {
      const text = texts.get(key);
      return text === undefined ? undefined : JSON.parse(text);
    },
    write: (key, _value, text) => {
      texts.set(key, text);
    },
    remove: (key) => {
      texts.delete(key);
    },
    list: () => [...texts.keys()],
    measure: () => Object.fromEntries([...texts].map(([key, text]) => [key, byteLength(text)])),
  });
}
