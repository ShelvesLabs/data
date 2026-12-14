import type { ArtBlob, ArtBox, ArtBoxes, ArtPorts, ArtResponse } from "../art/ports";

/** A call of the art ports that a test can make fail. */
export type ArtFault = "fetch" | "open" | "match" | "put" | "delete" | "keys" | "remove";

/** Art ports held in memory: images served by address, boxes, addresses and a timer. */
export interface MemoryArtPorts extends ArtPorts {
  readonly boxes: ArtBoxes;
  readonly later: (run: () => void, milliseconds: number) => void;
  /** Serves an image of that many bytes at the address; `0` serves an empty body. */
  serve(address: string, bytes: number, type?: string): void;
  /** Stops serving the address: it answers a failed status. */
  unserve(address: string): void;
  /** Every address downloaded, in order. */
  readonly downloads: readonly string[];
  /** The addresses kept in a box, oldest first. */
  kept(name: string): string[];
  /** The names of the boxes that exist. */
  names(): string[];
  /** Object addresses not yet revoked. */
  live(): string[];
  /** Runs every function given to the timer so far. */
  flush(): void;
  /** Makes each later call of that kind fail, until `heal`. */
  break(fault: ArtFault): void;
  /** Lets every call succeed again. */
  heal(): void;
}

interface Stored {
  readonly blob: ArtBlob;
  readonly headers: ReadonlyMap<string, string>;
}

const response = (stored: Stored, ok = true): ArtResponse => ({
  ok,
  headers: { get: (name) => stored.headers.get(name.toLowerCase()) ?? null },
  blob: () => Promise.resolve(stored.blob),
});

const lower = (headers: Readonly<Record<string, string>>) =>
  new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));

/** A {@link MemoryArtPorts} with nothing served and no box. */
export function memoryArtPorts(): MemoryArtPorts {
  const served = new Map<string, ArtBlob>();
  const boxes = new Map<string, Map<string, Stored>>();
  const downloads: string[] = [];
  const live = new Set<string>();
  const queued: (() => void)[] = [];
  const broken = new Set<ArtFault>();
  let made = 0;

  const check = (fault: ArtFault) => {
    if (broken.has(fault)) return Promise.reject(new Error(fault));
    return Promise.resolve();
  };
  const kept = (stored: Stored | undefined) => (stored ? response(stored) : undefined);
  const put = async (entries: Map<string, Stored>, address: string, given: ArtResponse) => {
    const stored = given as ArtResponse & { stored?: Stored };
    entries.delete(address);
    entries.set(address, stored.stored ?? { blob: await given.blob(), headers: new Map() });
  };
  const boxOf = (entries: Map<string, Stored>): ArtBox => ({
    match: (address) => check("match").then(() => kept(entries.get(address))),
    put: (address, given) => check("put").then(() => put(entries, address, given)),
    delete: (address) => check("delete").then(() => entries.delete(address)),
    keys: () => check("keys").then(() => [...entries.keys()].map((url) => ({ url }))),
  });

  return {
    fetch: (address) =>
      check("fetch").then(() => {
        downloads.push(address);
        const blob = served.get(address);
        return response({ blob: blob ?? { size: 0, type: "" }, headers: new Map() }, !!blob);
      }),
    urls: {
      createObjectURL: () => {
        made += 1;
        live.add(`blob:art/${made}`);
        return `blob:art/${made}`;
      },
      revokeObjectURL: (url) => void live.delete(url),
    },
    respond: (blob, headers) => {
      const stored = { blob, headers: lower(headers) };
      return Object.assign(response(stored), { stored });
    },
    boxes: {
      open: (name) =>
        check("open").then(() => {
          const entries = boxes.get(name) ?? new Map<string, Stored>();
          boxes.set(name, entries);
          return boxOf(entries);
        }),
      delete: (name) => check("remove").then(() => boxes.delete(name)),
    },
    later: (run) => void queued.push(run),
    serve: (address, bytes, type = "image/jpeg") => void served.set(address, { size: bytes, type }),
    unserve: (address) => void served.delete(address),
    downloads,
    kept: (name) => [...(boxes.get(name)?.keys() ?? [])],
    names: () => [...boxes.keys()],
    live: () => [...live],
    flush: () => {
      for (const run of queued.splice(0)) run();
    },
    break: (fault) => void broken.add(fault),
    heal: () => broken.clear(),
  };
}
