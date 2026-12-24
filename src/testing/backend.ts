import { sha256 } from "../checksum";
import { type Accept, type Capture, type Container, readBackup, writeBackup } from "../envelope";
import { type Failure, fail } from "../errors";
import type { Change } from "../store";
import type { BackendCall } from "../ports";
import { byteLength } from "../text";
import { type MemoryOperations, memoryOperations } from "./operations";

/**
 * The methods of the backend package, held in memory: what the file store and `./backend` are
 * tested against. Backup files are kept by folder and name; captures, snapshots, imports, restores,
 * recovery and history run over the datasets it was given.
 */
export interface MemoryBackend {
  /** Calls a backend method, as the client of `./backend` does. */
  readonly call: BackendCall;
  /** Changes one character of a stored file, so its checksum no longer matches. */
  damage(folder: string, key: string): void;
}

interface File {
  readonly text: string;
  readonly sum: string;
}

type Args = Readonly<Record<string, unknown>>;
type Folder = Map<string, File>;

const answer = (more: Args = {}) => ({ ok: true, ...more });

const fileOf = (value: unknown): File => {
  const text = JSON.stringify(value);
  return { text, sum: sha256(text) };
};

function readFile(folder: Folder, args: Args) {
  const file = folder.get(args.key as string);
  if (!file) return answer();
  if (sha256(file.text) !== file.sum)
    return { ok: false, code: "corrupt", params: { key: args.key } };
  return answer({ value: JSON.parse(file.text) });
}

function commit(folder: Folder, args: Args) {
  for (const change of args.changes as Change[]) {
    if ("value" in change) folder.set(change.key, fileOf(change.value));
    else folder.delete(change.key);
  }
  return answer();
}

type Backups = Map<string, Uint8Array | string>;

const backupKey = (args: Args) => `${args.folder}/${args.name}`;

const refused = (failure: Failure): Args => ({
  ok: false,
  code: failure.code,
  params: failure.params,
});

async function exported(backups: Backups, args: Args): Promise<Args> {
  if (backups.has(backupKey(args)))
    return refused(fail("bad-path", { path: String(args.name), reason: "exists" }));
  const capture = args.capture as Capture;
  const file = writeBackup(capture, args.container as Container);
  const back = await readBackup(file, { products: [capture.manifest.product] });
  if (!back.ok) return refused(back);
  backups.set(backupKey(args), file);
  return answer({ size: typeof file === "string" ? byteLength(file) : file.length });
}

function acceptOf(args: Args): Accept {
  const scope = JSON.stringify(args.scope);
  return {
    products: (args.products as string[] | undefined) ?? [],
    ...(args.scope ? { scope: (found: unknown) => JSON.stringify(found) === scope } : {}),
    ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
  };
}

async function backupRead(backups: Backups, args: Args): Promise<Args> {
  const file = backups.get(backupKey(args));
  if (file === undefined) return { ok: false, code: "unavailable", params: {} };
  const read = await readBackup(file, acceptOf(args));
  return read.ok ? answer({ capture: read.value }) : refused(read);
}

type Method = (folder: Folder, args: Args, backups: Backups) => Args | Promise<Args>;

const METHODS: Record<string, Method> = {
  data_protocol: () => answer({ protocol: 1, version: "0.0.0" }),
  data_export: (_, args, backups) => exported(backups, args),
  data_backup_read: (_, args, backups) => backupRead(backups, args),
  data_read: readFile,
  data_write: (folder, args) => commit(folder, { changes: [{ key: args.key, value: args.value }] }),
  data_remove: (folder, args) => commit(folder, { changes: [{ key: args.key }] }),
  data_list: (folder) => answer({ keys: [...folder.keys()] }),
  data_measure: (folder) =>
    answer({
      sizes: Object.fromEntries([...folder].map(([key, file]) => [key, byteLength(file.text)])),
    }),
  data_commit: commit,
  data_open: () => answer({ outcome: "none" }),
};

/** A {@link MemoryBackend}: every folder starts empty, and a commit lands at once. */
export function memoryBackend(options: MemoryOperations = {}): MemoryBackend {
  const folders = new Map<string, Folder>();
  const backups: Backups = new Map();
  const folderOf = (name: string) => {
    const folder = folders.get(name) ?? new Map<string, File>();
    folders.set(name, folder);
    return folder;
  };
  const files: BackendCall = async (method, args) => {
    const run = METHODS[method];
    return run
      ? run(folderOf(args.folder as string), args, backups)
      : { ok: false, code: "unavailable", params: { method } };
  };
  const operations = memoryOperations(options);
  return {
    call: (method, args) => operations[method]?.(files, args) ?? files(method, args),
    damage: (folder, key) => {
      const file = folderOf(folder).get(key);
      if (file) folderOf(folder).set(key, { ...file, text: `${file.text} ` });
    },
  };
}
