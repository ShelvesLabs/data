import { sha256 } from "../checksum";
import { type Accept, type Capture, type Container, readBackup, writeBackup } from "../envelope";
import { type Failure, fail } from "../errors";
import type { BackendCall } from "../ports";
import type { Change } from "../store";
import { byteLength } from "../text";
import { type MemoryOperations, memoryOperations } from "./operations";

export interface MemoryBackend {
  readonly call: BackendCall;
  damage(folder: string, key: string): void;
}

interface File {
  readonly text: string;
  readonly sum: string;
}

type Args = Readonly<Record<string, unknown>>;
type Folder = Map<string, File>;

const answer = (more: Args = {}) => ({ ok: true, ...more });

const toFile = (value: unknown): File => {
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
    if ("value" in change) folder.set(change.key, toFile(change.value));
    else folder.delete(change.key);
  }
  return answer();
}

type Backups = Map<string, Uint8Array | string>;

const backupKey = (args: Args) => `${args.folder}/${args.name}`;

const toAnswer = (failure: Failure): Args => ({
  ok: false,
  code: failure.code,
  params: failure.params,
});

async function exportBackup(backups: Backups, args: Args): Promise<Args> {
  if (backups.has(backupKey(args)))
    return toAnswer(fail("bad-path", { path: String(args.name), reason: "exists" }));
  const capture = args.capture as Capture;
  const file = writeBackup(capture, args.container as Container);
  const back = await readBackup(file, { products: [capture.manifest.product] });
  if (!back.ok) return toAnswer(back);
  backups.set(backupKey(args), file);
  return answer({ size: typeof file === "string" ? byteLength(file) : file.length });
}

function buildAccept(args: Args): Accept {
  const scope = JSON.stringify(args.scope);
  return {
    products: (args.products as string[] | undefined) ?? [],
    ...(args.scope ? { scope: (found: unknown) => JSON.stringify(found) === scope } : {}),
    ...(typeof args.maxBytes === "number" ? { maxBytes: args.maxBytes } : {}),
  };
}

async function readBackupFile(backups: Backups, args: Args): Promise<Args> {
  const file = backups.get(backupKey(args));
  if (file === undefined) return { ok: false, code: "unavailable", params: {} };
  const read = await readBackup(file, buildAccept(args));
  return read.ok ? answer({ capture: read.value }) : toAnswer(read);
}

type Method = (folder: Folder, args: Args, backups: Backups) => Args | Promise<Args>;

const METHODS: Record<string, Method> = {
  data_protocol: () => answer({ protocol: 1, version: "0.0.0" }),
  data_export: (_, args, backups) => exportBackup(backups, args),
  data_backup_read: (_, args, backups) => readBackupFile(backups, args),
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

export function memoryBackend(options: MemoryOperations = {}): MemoryBackend {
  const folders = new Map<string, Folder>();
  const backups: Backups = new Map();
  const openFolder = (name: string) => {
    const folder = folders.get(name) ?? new Map<string, File>();
    folders.set(name, folder);
    return folder;
  };
  const files: BackendCall = async (method, args) => {
    const run = METHODS[method];
    return run
      ? run(openFolder(args.folder as string), args, backups)
      : { ok: false, code: "unavailable", params: { method } };
  };
  const operations = memoryOperations(options);
  return {
    call: (method, args) => operations[method]?.(files, args) ?? files(method, args),
    damage: (folder, key) => {
      const file = openFolder(folder).get(key);
      if (file) openFolder(folder).set(key, { ...file, text: `${file.text} ` });
    },
  };
}
