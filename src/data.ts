import { type CapturedDocuments, type CaptureOptions, readCapturedDocuments } from "./capture";
import type { Context, SnapshotSettings } from "./context";
import { createRegistry, type Dataset, type Registry } from "./datasets";
import { buildKey, type Document, decode, type Place } from "./documents";
import { type Capture, type Container, readBackup, writeBackup } from "./envelope";
import { done, type Outcome, succeed } from "./errors";
import { type Measurement, measureAreas } from "./measure";
import { clearPreserved, type MigrationReport, migrateStored } from "./migrate";
import { createHistoryAsk, localOperations, type Operations, remoteOperations } from "./operations";
import type { Clock, Random } from "./ports";
import { createQueue } from "./queue";
import { commitInStore, recoverIfFailed, recoverStore } from "./recovery";
import { connectData, findStoreBackend } from "./remote";
import {
  checkSafetySnapshot,
  type SnapshotInfo,
  type SnapshotKind,
  type SnapshotTaken,
} from "./snapshots";
import type { RecoveryReport } from "./startup";
import type { Change, Recovery, Store } from "./store";
import { systemClock, systemRandom } from "./system";
import {
  type BackupSource,
  type ImportOptions,
  openBackup,
  type Preview,
  type ResetOptions,
  type TransferOptions,
  type TransferReport,
} from "./transfer";
import { prepareWrite, type WritePlace } from "./writes";

export interface Written {
  readonly revision: number;
  readonly updatedAt: number;
}

export interface Transaction {
  write<T>(dataset: Dataset<T>, value: T, place?: WritePlace): void;
  remove(dataset: Dataset, place?: Place): void;
  /** Returning `undefined` removes the document. */
  update<T>(
    dataset: Dataset<T>,
    next: (current: T | undefined) => T | undefined,
    place?: Place,
  ): void;
}

export interface Snapshots {
  create(
    kind: SnapshotKind,
    counts?: Readonly<Record<string, number>>,
  ): Promise<Outcome<SnapshotTaken>>;
  list(): Promise<Outcome<SnapshotInfo[]>>;
  remove(id: string): Promise<Outcome>;
  documents<T>(id: string, dataset: Dataset<T>): Promise<Outcome<CapturedDocuments<T>>>;
}

export type BackupReadOptions = Pick<ImportOptions, "products" | "scope" | "maxBytes">;

export interface ExportOptions extends CaptureOptions {
  readonly container: Container;
}

export interface MigrationOptions {
  /** Only after the user confirmed it. */
  readonly withoutRestorePoint?: boolean;
}

export interface Data {
  readonly store: Store;
  registerDataset<T>(dataset: Dataset<T>): void;
  datasets(): Dataset[];
  readDocument<T>(dataset: Dataset<T>, place?: Place): Promise<Outcome<Document<T> | undefined>>;
  writeDocument<T>(dataset: Dataset<T>, value: T, place?: WritePlace): Promise<Outcome<Written>>;
  removeDocument(dataset: Dataset, place?: Place): Promise<Outcome>;
  listDocuments(dataset: Dataset, place?: Pick<Place, "account">): Promise<Outcome<string[]>>;
  transaction(gather: (transaction: Transaction) => void): Promise<Outcome>;
  migrateStored(dataset: Dataset, options?: MigrationOptions): Promise<Outcome<MigrationReport>>;
  /** Removes the originals `migrateStored` kept. */
  clearPreserved(dataset: Dataset): Promise<Outcome>;
  measure(): Promise<Outcome<Measurement>>;
  /** Runs `flush` before every capture, import, restore and reset. Returns the call that stops it. */
  beforeCapture(flush: () => unknown): () => void;
  capture(options?: CaptureOptions): Promise<Outcome<Capture>>;
  readonly snapshots: Snapshots;
  exportBackup(options: ExportOptions): Promise<Outcome<Uint8Array | string>>;
  previewImport(file: BackupSource, options?: ImportOptions): Promise<Outcome<Preview>>;
  backupDocuments<T>(
    file: BackupSource,
    dataset: Dataset<T>,
    options?: BackupReadOptions,
  ): Promise<Outcome<CapturedDocuments<T>>>;
  importBackup(file: BackupSource, options?: ImportOptions): Promise<Outcome<TransferReport>>;
  restore(snapshot: string, options?: TransferOptions): Promise<Outcome<TransferReport>>;
  reset(options?: ResetOptions): Promise<Outcome<number>>;
  /** Quarantines what does not read and offers a snapshot; applies nothing. */
  recover(datasets?: readonly string[]): Promise<Outcome<RecoveryReport>>;
}

export interface Opened {
  readonly data: Data;
  /** While it is a failure, reads answer the state before the commit and writes fail. */
  readonly recovery: Outcome<Recovery>;
}

export interface DataOptions {
  readonly store: Store;
  readonly product: string;
  readonly account?: () => string | undefined;
  readonly clock?: Clock;
  readonly random?: Random;
  readonly snapshots?: SnapshotSettings;
}

type Enqueue = <T>(task: () => Promise<Outcome<T>>) => Promise<Outcome<T>>;

interface TransactionItem {
  readonly dataset: Dataset;
  readonly place: WritePlace;
  readonly write?: { readonly value: unknown };
  readonly update?: (current: unknown) => unknown;
}

function countIfDone<T>(ctx: Context, outcome: Outcome<T>): Outcome<T> {
  if (outcome.ok) ctx.countCommit();
  return outcome;
}

async function readDocument<T>(ctx: Context, dataset: Dataset<T>, place?: Place) {
  const key = buildKey(dataset, place);
  if (!key.ok) return key;
  const stored = await ctx.store.read(key.value);
  if (!stored.ok) return stored;
  return stored.value === undefined ? succeed(undefined) : decode(dataset, stored.value);
}

async function writeDocument<T>(
  ctx: Context,
  dataset: Dataset<T>,
  value: T,
  place: WritePlace = {},
): Promise<Outcome<Written>> {
  const now = ctx.clock.now();
  const change = await prepareWrite(ctx.store, dataset, value, { ...place, now });
  if (!change.ok) return change;
  const written = countIfDone(ctx, await ctx.store.write(change.value.key, change.value.value));
  const { revision, updatedAt } = change.value.value as Written;
  return written.ok ? succeed({ revision, updatedAt }) : written;
}

async function listDocuments(ctx: Context, dataset: Dataset, place: Pick<Place, "account"> = {}) {
  const base = buildKey(dataset, place);
  if (!base.ok) return base;
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const prefix = `${base.value}:`;
  const ids = keys.value
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
  return succeed(ids.filter((id) => !id.includes(":")));
}

function collectItems(
  registry: Registry,
  gather: (transaction: Transaction) => void,
): TransactionItem[] {
  const items: TransactionItem[] = [];
  gather({
    write: (dataset, value, place = {}) => {
      items.push({ dataset: registry.get(dataset) as Dataset, place, write: { value } });
    },
    remove: (dataset, place = {}) => {
      items.push({ dataset: registry.get(dataset), place });
    },
    update: (dataset, next, place = {}) => {
      const update = next as (current: unknown) => unknown;
      items.push({ dataset: registry.get(dataset) as Dataset, place, update });
    },
  });
  return items;
}

async function prepareItem(ctx: Context, item: TransactionItem): Promise<Outcome<Change>> {
  const { dataset, place } = item;
  let { write } = item;
  if (item.update) {
    const current = await readDocument(ctx, dataset, place);
    if (!current.ok) return current;
    const value = item.update(current.value?.value);
    write = value === undefined ? undefined : { value };
  }
  if (write)
    return prepareWrite(ctx.store, dataset, write.value, { ...place, now: ctx.clock.now() });
  const key = buildKey(dataset, place);
  return key.ok ? succeed({ key: key.value }) : key;
}

async function commitItems(ctx: Context, items: readonly TransactionItem[]): Promise<Outcome> {
  const changes: Change[] = [];
  for (const item of items) {
    const change = await prepareItem(ctx, item);
    if (!change.ok) return change;
    changes.push(change.value);
  }
  return countIfDone(ctx, changes.length ? await commitInStore(ctx, changes) : done);
}

async function exportCapture(
  ctx: Context,
  ops: Operations,
  options: ExportOptions,
): Promise<Outcome<Uint8Array | string>> {
  const captured = await ops.capture(ctx, { ...options, partial: false });
  if (!captured.ok) return captured;
  const file = writeBackup(captured.value, options.container);
  const readBack = await readBackup(file, { products: [ctx.product] });
  return readBack.ok ? succeed(file) : readBack;
}

function createDocumentMethods(ctx: Context, ops: Operations, enqueue: Enqueue) {
  const { registry } = ctx;
  return {
    readDocument: async <T>(dataset: Dataset<T>, place?: Place) => {
      const registered = registry.get(dataset);
      return enqueue(() => readDocument(ctx, registered, place));
    },
    writeDocument: async <T>(dataset: Dataset<T>, value: T, place?: WritePlace) => {
      const registered = registry.get(dataset);
      return enqueue(() => writeDocument(ctx, registered, value, place));
    },
    removeDocument: async (dataset: Dataset, place?: Place) => {
      const key = buildKey(registry.get(dataset), place);
      return enqueue(async () =>
        key.ok ? countIfDone(ctx, await ctx.store.remove(key.value)) : key,
      );
    },
    listDocuments: async (dataset: Dataset, place?: Pick<Place, "account">) => {
      const registered = registry.get(dataset);
      return enqueue(() => listDocuments(ctx, registered, place));
    },
    transaction: async (gather: (transaction: Transaction) => void) => {
      const items = collectItems(registry, gather);
      return enqueue(() => commitItems(ctx, items));
    },
    migrateStored: async (dataset: Dataset, options: MigrationOptions = {}) => {
      const registered = registry.get(dataset);
      const takeSafety = async () =>
        options.withoutRestorePoint
          ? undefined
          : checkSafetySnapshot(await ops.snapshot(ctx, "pre-migration", {}, true));
      return enqueue(async () => {
        const migrated = migrateStored(ctx.store, registered, takeSafety);
        return countIfDone(ctx, await recoverIfFailed(ctx, migrated));
      });
    },
    clearPreserved: async (dataset: Dataset) => {
      const registered = registry.get(dataset);
      return enqueue(() => recoverIfFailed(ctx, clearPreserved(ctx.store, registered)));
    },
  };
}

function createBackupMethods(
  ctx: Context,
  ops: Operations,
  enqueue: Enqueue,
  enqueueFlushed: Enqueue,
) {
  return {
    capture: (options?: CaptureOptions) => enqueueFlushed(() => ops.capture(ctx, options)),
    snapshots: {
      create: (kind: SnapshotKind, counts?: Readonly<Record<string, number>>) =>
        enqueueFlushed(() => ops.snapshot(ctx, kind, counts)),
      list: () => enqueue(() => ops.snapshots(ctx)),
      remove: (id: string) => enqueue(() => ops.removeSnapshot(ctx, id)),
      documents: async <T>(id: string, dataset: Dataset<T>) => {
        const registered = ctx.registry.get(dataset);
        const read = await enqueue(() => ops.readSnapshot(ctx, id));
        return read.ok ? readCapturedDocuments(read.value, registered) : read;
      },
    },
    exportBackup: (options: ExportOptions) =>
      enqueueFlushed(() => exportCapture(ctx, ops, options)),
    previewImport: (file: BackupSource, options: ImportOptions = {}) =>
      enqueue(async () => {
        const read = await openBackup(ctx, file, options);
        return read.ok ? ops.preview(ctx, read.value, options) : read;
      }),
    backupDocuments: async <T>(file: BackupSource, dataset: Dataset<T>, options = {}) => {
      const registered = ctx.registry.get(dataset);
      const read = await openBackup(ctx, file, options);
      return read.ok ? readCapturedDocuments(read.value, registered) : read;
    },
    importBackup: (file: BackupSource, options: ImportOptions = {}) =>
      enqueueFlushed(async () => {
        const read = await openBackup(ctx, file, options);
        return read.ok ? ops.import(ctx, read.value, options) : read;
      }),
    restore: (snapshot: string, options?: TransferOptions) =>
      enqueueFlushed(() => ops.restore(ctx, snapshot, options)),
    reset: (options?: ResetOptions) => enqueueFlushed(() => ops.reset(ctx, options)),
    recover: (datasets?: readonly string[]) => enqueue(() => ops.recover(ctx, datasets)),
  };
}

export async function openData(options: DataOptions): Promise<Opened> {
  const recovered = await recoverStore(options.store);
  const recovery = recovered.outcome();
  const registry = createRegistry();
  let commits = 0;
  const ctx: Context = {
    get store() {
      return recovered.store();
    },
    clock: options.clock ?? systemClock(),
    random: options.random ?? systemRandom(),
    registry,
    product: options.product,
    account: () => options.account?.() ?? "unassigned",
    snapshots: options.snapshots ?? {},
    watermark: () => commits,
    countCommit: () => {
      commits += 1;
    },
    recoverAfter: recovered.recoverAfter,
  };
  const queue = createQueue();
  const enqueue: Enqueue = (task) => queue(async () => (await recovered.ready()) ?? task());
  const flushes = new Set<() => unknown>();
  // A flush queues its writes before it returns, so they land ahead of the task.
  const enqueueFlushed: Enqueue = (task) => {
    for (const flush of flushes) flush();
    return enqueue(task);
  };
  const backend = findStoreBackend(options.store);
  const ops = backend ? remoteOperations(backend) : localOperations;
  const data: Data = {
    get store() {
      return recovered.store();
    },
    registerDataset: (dataset) => registry.register(dataset as Dataset),
    datasets: () => registry.list(),
    ...createDocumentMethods(ctx, ops, enqueue),
    measure: () =>
      enqueue(async () => {
        const sizes = await ctx.store.measure();
        return sizes.ok ? succeed(measureAreas(sizes.value, registry.ids())) : sizes;
      }),
    beforeCapture: (flush) => {
      flushes.add(flush);
      return () => {
        flushes.delete(flush);
      };
    },
    ...createBackupMethods(ctx, ops, enqueue, enqueueFlushed),
  };
  if (backend) connectData(data, createHistoryAsk(ctx, backend, enqueue));
  return { data, recovery };
}
