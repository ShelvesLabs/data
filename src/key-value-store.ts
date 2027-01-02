import { DataError } from "./errors";
import { isNamespace } from "./keys";
import type { KeyValuePort } from "./ports";
import { createQueue } from "./queue";
import { createStore, type Store } from "./store";
import { byteLength } from "./text";

interface Listing {
  keys(): Promise<Set<string>>;
  /** Writes a list that could not be saved before. */
  saveAgain(): Promise<void>;
  add(key: string): Promise<void>;
  remove(key: string): Promise<void>;
}

function createPortListing(list: NonNullable<KeyValuePort["list"]>, prefix: string): Listing {
  const isOwn = (key: string) => key.startsWith(prefix) && key.length > prefix.length;
  return {
    keys: async () => new Set((await list()).filter(isOwn).map((key) => key.slice(prefix.length))),
    saveAgain: async () => undefined,
    add: async () => undefined,
    remove: async () => undefined,
  };
}

// For a port that cannot list: the keys are kept under `<namespace>/` itself.
function createStoredListing(port: KeyValuePort, index: string): Listing {
  const enqueue = createQueue();
  let reading: Promise<Set<string>> | undefined;
  let unsaved = false;
  const readKeys = async () => {
    const stored = await port.read(index);
    const list = Array.isArray(stored) ? stored : [];
    return new Set(list.filter((key) => typeof key === "string"));
  };
  const keys = () => {
    reading ??= readKeys().catch((error) => {
      reading = undefined;
      throw error;
    });
    return reading;
  };
  const save = () =>
    enqueue(async () => {
      unsaved = true;
      await port.write(index, [...(await keys())]);
      unsaved = false;
    });
  return {
    keys,
    saveAgain: async () => {
      if (unsaved) await save();
    },
    add: async (key) => {
      const listed = await keys();
      if (listed.has(key)) return;
      listed.add(key);
      await save();
    },
    remove: async (key) => {
      const listed = await keys();
      if (listed.delete(key) || unsaved) await save();
    },
  };
}

export function keyValueStore(port: KeyValuePort, namespace: string): Store {
  if (!isNamespace(namespace)) throw new DataError("invalid-key", { namespace });
  const prefix = `${namespace}/`;
  const listing = port.list
    ? createPortListing(port.list.bind(port), prefix)
    : createStoredListing(port, prefix);
  return createStore(port.kind, {
    read: (key) => port.read(`${prefix}${key}`),
    write: async (key, value) => {
      await listing.saveAgain();
      await port.write(`${prefix}${key}`, value);
      await listing.add(key);
    },
    remove: async (key) => {
      await port.remove(`${prefix}${key}`);
      await listing.remove(key);
    },
    list: async () => [...(await listing.keys())],
    measure: async () => {
      const measureKey = async (key: string): Promise<[string, number][]> => {
        const value = await port.read(`${prefix}${key}`);
        return value === undefined ? [] : [[key, byteLength(JSON.stringify(value))]];
      };
      const sizes = await Promise.all([...(await listing.keys())].map(measureKey));
      return Object.fromEntries(sizes.flat());
    },
  });
}
