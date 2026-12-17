import type { CaptureOptions } from "./capture";
import { type CapturedDocuments, capturedDocuments } from "./captured";
import type { Context, SnapshotSettings } from "./context";
import { createRegistry, type Dataset, type Registry } from "./datasets";
import { decode, type Document, keyOf, type Place } from "./documents";
import { type Capture, type Container, readBackup, writeBackup } from "./envelope";
import { done, type Failure, type Outcome, succeed } from "./errors";
import { commitChanges, recoverJournal } from "./journal";
import { type Measurement, measurement } from "./measure";
import { clearPreserved, type MigrationReport, migrateStored } from "./migrate";
import type { Clock, Random } from "./ports";
import { historyCalls, localOperations, type Operations, remoteOperations } from "./operations";
import { serial } from "./queue";
import { bindData, storeBackend } from "./remote";
import { type SnapshotInfo, type SnapshotKind, type SnapshotTaken, safetyOf } from "./snapshots";
import type { RecoveryReport } from "./startup";
import type { Change, Recovery, Store } from "./store";
import { systemClock, systemRandom } from "./system";
import {
  type BackupSource,
  type ImportOptions,
  openedBackup,
  type Preview,
  type ResetOptions,
  type TransferOptions,
  type TransferReport,
} from "./transfer";
import { prepareWrite, type WritePlace } from "./writes";

/** The revision and time a write stored. */
export interface Written {
  /** The revision the document now has. */
  readonly revision: number;
  /** When it was written, by the consumer's clock. */
  readonly updatedAt: number;
}

/** The writes and removals of one {@link Data.transaction}, gathered before any is checked. */
export interface Transaction {
  /** Gathers a write; checked when the transaction runs. */
  write<T>(dataset: Dataset<T>, value: T, place?: WritePlace): void;
  /** Gathers a removal. */
  remove(dataset: Dataset, place?: Place): void;
  /**
   * Writes what `next` makes of the stored value when the transaction runs, or removes the
   * document when it gives `undefined`. A stored value that does not read fails the transaction.
   */
  update<T>(
    dataset: Dataset<T>,
    next: (current: T | undefined) => T | undefined,
    place?: Place,
  ): void;
}

/** A consumer's restore points in its store. */
export interface Snapshots {
  /** Takes a snapshot of every account, rotating the automatic ones. */
  create(
    kind: SnapshotKind,
    counts?: Readonly<Record<string, number>>,
  ): Promise<Outcome<SnapshotTaken>>;
  /** The snapshots, newest first. */
  list(): Promise<Outcome<SnapshotInfo[]>>;
  /** Removes a snapshot. */
  remove(id: string): Promise<Outcome>;
  /** A snapshot's documents of a dataset, as a read gives them, with the store untouched. */
  documents<T>(id: string, dataset: Dataset<T>): Promise<Outcome<CapturedDocuments<T>>>;
}

/** Which backup files a read of their documents takes. */
export type BackupReadOptions = Pick<ImportOptions, "products" | "scope" | "maxBytes">;

/** How to write a backup file. */
export interface ExportOptions extends CaptureOptions {
  /** Where the file goes and how it is written. */
  readonly container: Container;
}

/** A migration that may go on without its safety snapshot, after the user confirmed it. */
export interface MigrationOptions {
  /** Go on when the safety snapshot cannot be taken: only after the user confirmed it. */
  readonly withoutRestorePoint?: boolean;
}

/**
 * A consumer's datasets over one store. Calls run one at a time, in call order. Every call that
 * names a dataset throws a `DataError` with `unknown-dataset` when it was never registered.
 */
export interface Data {
  /** The store the datasets live in. */
  readonly store: Store;
  /**
   * Adds a dataset. One registered later joins capture, export and measurement with no other change.
   *
   * @throws {DataError} `duplicate-dataset` for an id already registered, `invalid-key` for a bad id.
   */
  registerDataset<T>(dataset: Dataset<T>): void;
  /** The registered datasets, in registration order. */
  datasets(): Dataset[];
  /**
   * A document, validated and migrated; `undefined` when there is none. A stored value that does
   * not read answers `unreadable`, `missing-migration` or `corrupt`, and stays as it is.
   */
  readDocument<T>(dataset: Dataset<T>, place?: Place): Promise<Outcome<Document<T> | undefined>>;
  /** Writes a document after checking the value, the revision and the dataset's quota; answers
   *  the revision and time it stored. */
  writeDocument<T>(dataset: Dataset<T>, value: T, place?: WritePlace): Promise<Outcome<Written>>;
  /** Removes a document; succeeds when there is none. */
  removeDocument(dataset: Dataset, place?: Place): Promise<Outcome>;
  /** The ids of a collection's documents, sorted. */
  listDocuments(dataset: Dataset, place?: Pick<Place, "account">): Promise<Outcome<string[]>>;
  /** Applies every write and removal the callback gathers, whole or not at all. */
  transaction(gather: (transaction: Transaction) => void): Promise<Outcome>;
  /** Rewrites a dataset's stored documents to its version after a `pre-migration` safety snapshot, keeping the originals. */
  migrateStored(dataset: Dataset, options?: MigrationOptions): Promise<Outcome<MigrationReport>>;
  /** Removes the originals {@link Data.migrateStored} kept for a dataset. */
  clearPreserved(dataset: Dataset): Promise<Outcome>;
  /** The bytes the store holds, by dataset and by what the library keeps beside them. */
  measure(): Promise<Outcome<Measurement>>;
  /**
   * Runs before every capture, snapshot, export, import, restore and reset, so writes still
   * gathered in memory land first: `flush` asks for them before it returns. Gives the call that
   * stops it.
   */
  beforeCapture(flush: () => unknown): () => void;
  /** A consistent read of the essential datasets, after every pending write lands. */
  capture(options?: CaptureOptions): Promise<Outcome<Capture>>;
  /** The restore points of this store. */
  readonly snapshots: Snapshots;
  /** A full capture as a backup file, answered only after it reads back and verifies. */
  exportBackup(options: ExportOptions): Promise<Outcome<Uint8Array | string>>;
  /** What importing a file would do, with the current state untouched. */
  previewImport(file: BackupSource, options?: ImportOptions): Promise<Outcome<Preview>>;
  /** A file's documents of a dataset, as a read gives them, with the store untouched. */
  backupDocuments<T>(
    file: BackupSource,
    dataset: Dataset<T>,
    options?: BackupReadOptions,
  ): Promise<Outcome<CapturedDocuments<T>>>;
  /** Imports a file after a `pre-import` safety snapshot, in one commit. */
  importBackup(file: BackupSource, options?: ImportOptions): Promise<Outcome<TransferReport>>;
  /** Restores a snapshot after a `pre-restore` safety snapshot; history stays unless named. */
  restore(snapshot: string, options?: TransferOptions): Promise<Outcome<TransferReport>>;
  /** Removes every document of the datasets after a `pre-reset` safety snapshot. */
  reset(options?: ResetOptions): Promise<Outcome<number>>;
  /** Sets aside what does not read and offers the newest snapshot that does, applying nothing. */
  recover(datasets?: readonly string[]): Promise<Outcome<RecoveryReport>>;
}

/** What {@link openData} gives: the datasets' access and how an interrupted commit ended. */
export interface Opened {
  /** The data to work with. */
  readonly data: Data;
  /** Reported once. When it failed, every call tries again first, and answers its failure. */
  readonly recovery: Outcome<Recovery>;
}

/** What {@link openData} works over. */
export interface DataOptions {
  /** The store the datasets live in. */
  readonly store: Store;
  /** The product's id, written in every backup file and checked on import. */
  readonly product: string;
  /** The account a capture takes by default; `unassigned` when left out or when it gives none. */
  readonly account?: () => string | undefined;
  /** The clock for update times; the system's when left out. */
  readonly clock?: Clock;
  /** The random source for ids; the system's when left out. */
  readonly random?: Random;
  /** When snapshots are taken and how many are kept. */
  readonly snapshots?: SnapshotSettings;
}

type Queued = <T>(task: () => Promise<Outcome<T>>) => Promise<Outcome<T>>;

interface Gathered {
  readonly dataset: Dataset;
  readonly place: WritePlace;
  readonly write?: { readonly value: unknown };
  readonly update?: (current: unknown) => unknown;
}

function counted<T>(ctx: Context, outcome: Outcome<T>): Outcome<T> {
  if (outcome.ok) ctx.committed();
  return outcome;
}

async function read<T>(ctx: Context, dataset: Dataset<T>, place?: Place) {
  const key = keyOf(dataset, place);
  if (!key.ok) return key;
  const stored = await ctx.store.read(key.value);
  if (!stored.ok) return stored;
  return stored.value === undefined ? succeed(undefined) : decode(dataset, stored.value);
}

async function write<T>(ctx: Context, dataset: Dataset<T>, value: T, place: WritePlace = {}) {
  const now = ctx.clock.now();
  const change = await prepareWrite(ctx.store, dataset, value, { ...place, now });
  if (!change.ok) return change;
  const written = counted(ctx, await ctx.store.write(change.value.key, change.value.value));
  const { revision, updatedAt } = change.value.value as Written;
  return written.ok ? succeed({ revision, updatedAt }) : written;
}

async function list(ctx: Context, dataset: Dataset, place: Pick<Place, "account"> = {}) {
  const base = keyOf(dataset, place);
  if (!base.ok) return base;
  const keys = await ctx.store.list();
  if (!keys.ok) return keys;
  const prefix = `${base.value}:`;
  const ids = keys.value
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
  return succeed(ids.filter((id) => !id.includes(":")));
}

function gather(registry: Registry, collect: (transaction: Transaction) => void): Gathered[] {
  const items: Gathered[] = [];
  collect({
    write: (dataset, value, place = {}) => {
      items.push({ dataset: registry.get(dataset) as Dataset, place, write: { value } });
    },
    remove: (dataset, place = {}) => {
      items.push({ dataset: registry.get(dataset), place });
    },
    update: (dataset, next, place = {}) => {
      const known = registry.get(dataset) as Dataset;
      items.push({ dataset: known, place, update: next as (current: unknown) => unknown });
    },
  });
  return items;
}

async function updated(ctx: Context, item: Gathered, next: (current: unknown) => unknown) {
  const current = await read(ctx, item.dataset, item.place);
  if (!current.ok) return current;
  const value = next(current.value?.value);
  return value === undefined ? undefined : { value };
}

async function prepare(ctx: Context, item: Gathered): Promise<Outcome<Change>> {
  const write = item.update ? await updated(ctx, item, item.update) : item.write;
  if (write && "ok" in write) return write;
  if (write) {
    const now = ctx.clock.now();
    return prepareWrite(ctx.store, item.dataset, write.value, { ...item.place, now });
  }
  const key = keyOf(item.dataset, item.place);
  return key.ok ? succeed({ key: key.value }) : key;
}

async function commit(ctx: Context, items: readonly Gathered[]): Promise<Outcome> {
  const changes: Change[] = [];
  for (const item of items) {
    const change = await prepare(ctx, item);
    if (!change.ok) return change;
    changes.push(change.value);
  }
  const committed = changes.length ? await commitChanges(ctx.store, changes) : done;
  if (!committed.ok) ctx.unsettle(committed);
  return counted(ctx, committed);
}

async function measured(ctx: Context): Promise<Outcome<Measurement>> {
  const sizes = await ctx.store.measure();
  return sizes.ok ? succeed(measurement(sizes.value, ctx.registry.ids())) : sizes;
}

async function exported(
  ctx: Context,
  ops: Operations,
  options: ExportOptions,
): Promise<Outcome<Uint8Array | string>> {
  const captured = await ops.capture(ctx, { ...options, partial: false });
  if (!captured.ok) return captured;
  const file = writeBackup(captured.value, options.container);
  const back = await readBackup(file, { products: [ctx.product] });
  return back.ok ? succeed(file) : back;
}

async function guard(ctx: Context, ops: Operations, skip = false) {
  // What does not read is left out and named in the manifest: the step still has a way back.
  return skip ? undefined : safetyOf(await ops.snapshot(ctx, "pre-migration", {}, true));
}

function migrated(ctx: Context, ops: Operations, dataset: Dataset, options: MigrationOptions = {}) {
  const guarded = () => guard(ctx, ops, options.withoutRestorePoint);
  return migrateStored(ctx.store, dataset, guarded).then((outcome) => counted(ctx, outcome));
}

function documents(ctx: Context, ops: Operations, queued: Queued) {
  const { registry } = ctx;
  return {
    readDocument: async <T>(dataset: Dataset<T>, place?: Place) => {
      const known = registry.get(dataset);
      return queued(() => read(ctx, known, place));
    },
    writeDocument: async <T>(dataset: Dataset<T>, value: T, place?: WritePlace) => {
      const known = registry.get(dataset);
      return queued(() => write(ctx, known, value, place));
    },
    removeDocument: async (dataset: Dataset, place?: Place) => {
      const key = keyOf(registry.get(dataset), place);
      return queued(async () => (key.ok ? counted(ctx, await ctx.store.remove(key.value)) : key));
    },
    listDocuments: async (dataset: Dataset, place?: Pick<Place, "account">) => {
      const known = registry.get(dataset);
      return queued(() => list(ctx, known, place));
    },
    transaction: async (collect: (transaction: Transaction) => void) => {
      const items = gather(registry, collect);
      return queued(() => commit(ctx, items));
    },
    migrateStored: async (dataset: Dataset, options?: MigrationOptions) => {
      const known = registry.get(dataset);
      return queued(() => migrated(ctx, ops, known, options));
    },
    clearPreserved: async (dataset: Dataset) => {
      const known = registry.get(dataset);
      return queued(() => clearPreserved(ctx.store, known));
    },
  };
}

function opened<T>(
  ctx: Context,
  file: BackupSource,
  options: ImportOptions,
  then: (capture: Capture) => Promise<Outcome<T>>,
): Promise<Outcome<T>> {
  return openedBackup(ctx, file, options).then((read) => (read.ok ? then(read.value) : read));
}

function recovery(
  ctx: Context,
  ops: Operations,
  queued: Queued,
  flushed: <T>(task: () => Promise<T>) => Promise<T>,
) {
  return {
    capture: (options?: CaptureOptions) => flushed(() => queued(() => ops.capture(ctx, options))),
    snapshots: {
      create: (kind: SnapshotKind, counts?: Readonly<Record<string, number>>) =>
        flushed(() => queued(() => ops.snapshot(ctx, kind, counts))),
      list: () => queued(() => ops.snapshots(ctx)),
      remove: (id: string) => queued(() => ops.removeSnapshot(ctx, id)),
      documents: async <T>(id: string, dataset: Dataset<T>) => {
        const known = ctx.registry.get(dataset);
        const read = await queued(() => ops.readSnapshot(ctx, id));
        return read.ok ? capturedDocuments(read.value, known) : read;
      },
    },
    exportBackup: (options: ExportOptions) =>
      flushed(() => queued(() => exported(ctx, ops, options))),
    previewImport: (file: BackupSource, options: ImportOptions = {}) =>
      queued(() => opened(ctx, file, options, (read) => ops.preview(ctx, read, options))),
    backupDocuments: async <T>(file: BackupSource, dataset: Dataset<T>, options = {}) => {
      const known = ctx.registry.get(dataset);
      const read = await openedBackup(ctx, file, options);
      return read.ok ? capturedDocuments(read.value, known) : read;
    },
    importBackup: (file: BackupSource, options: ImportOptions = {}) =>
      flushed(() =>
        queued(() => opened(ctx, file, options, (read) => ops.import(ctx, read, options))),
      ),
    restore: (snapshot: string, options?: TransferOptions) =>
      flushed(() => queued(() => ops.restore(ctx, snapshot, options))),
    reset: (options?: ResetOptions) => flushed(() => queued(() => ops.reset(ctx, options))),
    recover: (datasets?: readonly string[]) => queued(() => ops.recover(ctx, datasets)),
  };
}

// A flush queues its writes before it returns, so they land ahead of the capture that called it.
function flushing() {
  const flushes = new Set<() => unknown>();
  const add = (flush: () => unknown) => {
    flushes.add(flush);
    return () => {
      flushes.delete(flush);
    };
  };
  const flushed = <T>(task: () => Promise<T>): Promise<T> => {
    for (const flush of flushes) flush();
    return task();
  };
  return { add, flushed };
}

/**
 * Opens a consumer's data over a store: an interrupted commit is finished or rolled back before
 * any call sees a value.
 *
 * @example
 * const { data } = await openData({ store: memoryStore(), product: "notes" });
 * const settings: Dataset<{ theme: string }> = {
 *   id: "settings",
 *   version: 1,
 *   scope: "device",
 *   durability: "essential",
 *   validate: (value): value is { theme: string } =>
 *     typeof (value as { theme?: unknown })?.theme === "string",
 *   reconcile: { merge: (_, incoming) => incoming, replace: (_, incoming) => incoming },
 * };
 * data.registerDataset(settings);
 * await data.writeDocument(settings, { theme: "dark" });
 * const read = await data.readDocument(settings);
 * if (read.ok) read.value?.value.theme; // "dark"
 */
export async function openData(options: DataOptions): Promise<Opened> {
  const { store } = options;
  let settled = await recoverJournal(store);
  let commits = 0;
  const registry = createRegistry();
  const ctx: Context = {
    store,
    clock: options.clock ?? systemClock(),
    random: options.random ?? systemRandom(),
    registry,
    product: options.product,
    account: () => options.account?.() ?? "unassigned",
    snapshots: options.snapshots ?? {},
    watermark: () => commits,
    committed: () => {
      commits += 1;
    },
    unsettle: (failure) => {
      settled = failure;
    },
  };
  const ready = async (): Promise<Failure | undefined> => {
    if (!settled.ok) settled = await recoverJournal(store);
    return settled.ok ? undefined : settled;
  };
  const run = serial();
  const queued: Queued = (task) => run(async () => (await ready()) ?? task());
  const flushes = flushing();
  const backend = storeBackend(store);
  const ops = backend ? remoteOperations(backend) : localOperations;
  const data: Data = {
    store,
    registerDataset: (dataset) => registry.register(dataset as Dataset),
    datasets: () => registry.list(),
    ...documents(ctx, ops, queued),
    measure: () => queued(() => measured(ctx)),
    beforeCapture: flushes.add,
    ...recovery(ctx, ops, queued, flushes.flushed),
  };
  if (backend) bindData(data, historyCalls(ctx, backend, queued));
  return { data, recovery: settled };
}
