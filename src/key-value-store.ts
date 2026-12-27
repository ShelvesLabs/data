import { DataError } from "./errors";
import { isNamespace } from "./keys";
import type { KeyValuePort } from "./ports";
import { createStore, type Store } from "./store";
import { byteLength } from "./text";

interface Listing {
  keys(): Promise<Set<string>>;
  /** Saves a list an earlier change could not. */
  saved(): Promise<void>;
  added(key: string): Promise<void>;
  removed(key: string): Promise<void>;
}

const asKeys = (stored: unknown): string[] =>
  Array.isArray(stored) ? stored.filter((key) => typeof key === "string") : [];

function listed(
  list: () => readonly string[] | Promise<readonly string[]>,
  index: string,
): Listing {
  const under = (key: string) => key.startsWith(index) && key.length > index.length;
  return {
    keys: async () => new Set((await list()).filter(under).map((key) => key.slice(index.length))),
    saved: async () => undefined,
    added: async () => undefined,
    removed: async () => undefined,
  };
}

// A port that cannot list keeps the store's keys under `<namespace>/` itself.
function indexed(port: KeyValuePort, index: string): Listing {
  let known: Set<string> | undefined;
  const keys = async () => {
    known ??= new Set(asKeys(await port.read(index)));
    return known;
  };
  let unsaved = false;
  const save = async (next: Set<string>) => {
    unsaved = true;
    await port.write(index, [...next]);
    unsaved = false;
  };
  return {
    keys,
    saved: async () => {
      if (unsaved) await save(await keys());
    },
    added: async (key) => {
      const listed = await keys();
      if (!listed.has(key)) await save(listed.add(key));
    },
    removed: async (key) => {
      const listed = await keys();
      if (listed.delete(key) || unsaved) await save(listed);
    },
  };
}

/**
 * A store over the consumer's key-value port. Every key lives under `<namespace>/`. A port with
 * `list` is listed through it; one without keeps the list of keys under `<namespace>/` itself.
 *
 * @throws {DataError} `invalid-key` when the namespace is not 1 to 64 letters, digits, `.`, `-` or `_`.
 */
export function keyValueStore(port: KeyValuePort, namespace: string): Store {
  if (!isNamespace(namespace)) throw new DataError("invalid-key", { namespace });
  const index = `${namespace}/`;
  const full = (key: string) => `${index}${key}`;
  const listing = port.list ? listed(port.list.bind(port), index) : indexed(port, index);
  const sizeOf = async (key: string): Promise<[string, number][]> => {
    const value = await port.read(full(key));
    return value === undefined ? [] : [[key, byteLength(JSON.stringify(value))]];
  };
  return createStore(port.kind, {
    read: (key) => port.read(full(key)),
    write: async (key, value) => {
      await listing.saved();
      await port.write(full(key), value);
      await listing.added(key);
    },
    remove: async (key) => {
      await port.remove(full(key));
      await listing.removed(key);
    },
    list: async () => [...(await listing.keys())],
    measure: async () => {
      const sizes = await Promise.all([...(await listing.keys())].map(sizeOf));
      return Object.fromEntries(sizes.flat());
    },
  });
}
