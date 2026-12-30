import { DataError, done, fail, type Outcome } from "../errors";
import { isSegment } from "../keys";
import type { Schedule } from "../ports";
import type { Store } from "../store";
import { byteLength } from "../text";
import { PAGES, pageKey, pageOf, type Row, rowsIn, storable } from "./pages";

const MIB = 1_048_576;
const MINUTE = 60_000;
// The longest delay the platforms' timers take; a longer one fires at once.
export const LONGEST = 2 ** 31 - 1;

/**
 * What a space of the cache holds and for how long.
 *
 * @since 0.2.0
 */
export interface SpaceOptions<T> {
  /** 1 to 64 letters, digits, `.`, `-` and `_`. */
  readonly name: string;
  /** The version of the values' form, a whole number from 1; entries of another are discarded. */
  readonly version: number;
  /** Whether a stored value is of this form; one that is not counts as absent. */
  readonly validate: (value: unknown) => value is T;
  /** Age, in milliseconds, after which an entry is stale: still given, and asked again by a load. */
  readonly freshFor: number;
  /** Age, in milliseconds, after which an entry is no longer given; none when left out. */
  readonly keptFor?: number;
  /** The most the entries take, in bytes; the least recently used leave first. 1 MiB when left out. */
  readonly maxBytes?: number;
  /**
   * How long a load keeps its keys to itself, in milliseconds. After it they may be asked for
   * again; an answer that comes later is still kept, unless newer data came. 5 minutes when left out.
   */
  readonly answerWithin?: number;
}

/**
 * An entry as the cache gives it.
 *
 * @since 0.2.0
 */
export interface Cached<T> {
  /** The value, shared with the cache: not to be changed. */
  readonly value: T;
  /** The time of the data, in milliseconds since the epoch. */
  readonly at: number;
  /** Whether it is past its space's `freshFor`. */
  readonly stale: boolean;
}

/**
 * What a load found, and what is on its way.
 *
 * @since 0.2.0
 */
export interface CacheLoad<T> {
  /** What the cache held for the keys, stale entries included. */
  readonly held: ReadonlyMap<string, Cached<T>>;
  /** The missing and stale keys that got a new value, once every request ended or ran out of time;
   *  never rejects. */
  readonly arriving: Promise<ReadonlyMap<string, Cached<T>>>;
}

/**
 * Asks for the values of some keys. A key with no answer is left out, and the next load asks again.
 * Its own time limit is the caller's; past the space's `answerWithin`, the load stops waiting.
 *
 * @since 0.2.0
 */
export type CacheAsk<T> = (keys: readonly string[]) => Promise<Iterable<readonly [string, T]>>;

/**
 * The entries of one space. The first read takes the whole space from the store; from then on
 * every read is answered from memory. No call rejects.
 *
 * @since 0.2.0
 */
export interface CacheSpace<T> {
  /** Resolves once the space is read. */
  ready(): Promise<void>;
  /** An entry, at once; none before the space is read. */
  get(key: string): Cached<T> | undefined;
  /** The entries held among the keys, once the space is read; what the store failed to give is read
   *  again. */
  read(keys: Iterable<string>): Promise<ReadonlyMap<string, Cached<T>>>;
  /**
   * What is held for the keys, and one call of `ask` for those missing or stale. A key another load
   * is already asking for is not asked twice.
   */
  load(keys: Iterable<string>, ask: CacheAsk<T>): Promise<CacheLoad<T>>;
  /**
   * Keeps values in memory at once and in the store a while later. `at` is the time of the data,
   * now when left out or not a number; values older than those held are ignored.
   */
  put(entries: Iterable<readonly [string, T]>, at?: number): void;
}

/** What a space needs from the cache that holds it. */
export interface Place {
  readonly store: Store;
  now(): number;
  ended(): boolean;
  readonly schedule: Schedule;
  /** Tells a change to write later. */
  changed(): void;
  /** Runs a task after every other one over the store. */
  queued<R>(task: () => Promise<R>): Promise<R>;
}

/** The side of a space only the cache calls, from inside its queue. */
export interface Keeping {
  /** Writes the changed pages; with `expire`, looks for entries to remove even without a change. */
  write(expire?: boolean): Promise<Outcome>;
  /** Ends the wait for every request under way. */
  release(): void;
  /** Lets go of every entry in memory. */
  empty(): void;
  /** Marks every entry to be written again, after the store lost its pages. */
  rewrite(): void;
}

interface Held<T> {
  readonly page: number;
  readonly at: number;
  readonly value: T;
  /** The request it came from, when it came from a load. */
  readonly request?: number;
  bytes?: number;
}

const LIMITS = [
  ["version", Number.MAX_SAFE_INTEGER],
  ["freshFor", Number.POSITIVE_INFINITY],
  ["keptFor", Number.POSITIVE_INFINITY],
  ["maxBytes", Number.POSITIVE_INFINITY],
  ["answerWithin", LONGEST],
] as const;

const within = (value: number, most: number) => value > 0 && value <= most;

function checked<T>(options: SpaceOptions<T>): Required<SpaceOptions<T>> {
  const { keptFor = Number.POSITIVE_INFINITY, maxBytes = MIB, answerWithin = 5 * MINUTE } = options;
  const full = { ...options, keptFor, maxBytes, answerWithin };
  if (!isSegment(full.name)) throw new DataError("invalid-key", { space: full.name });
  if (!Number.isSafeInteger(full.version)) throw new DataError("bad-value", { limit: "version" });
  for (const [limit, most] of LIMITS) {
    if (!within(full[limit], most)) throw new DataError("bad-value", { limit });
  }
  return full;
}

export const firstFailure = (outcomes: readonly Outcome[]): Outcome =>
  outcomes.find((outcome) => !outcome.ok) ?? done;

export class Space<T> implements CacheSpace<T>, Keeping {
  private readonly options: Required<SpaceOptions<T>>;
  // In order of use, the least recent first.
  private entries = new Map<string, Held<T>>();
  private readonly unread = new Set(Array.from({ length: PAGES }, (_, page) => page));
  private readonly dirty = new Set<number>();
  private readonly asking = new Map<string, Promise<void>>();
  private reading: Promise<void> | undefined;
  private emptied = 0;
  private requests = 0;
  private readonly waiting = new Set<() => void>();

  constructor(
    options: SpaceOptions<T>,
    private readonly place: Place,
  ) {
    this.options = checked(options);
  }

  ready(): Promise<void> {
    this.reading ??= this.place
      .queued(() => this.readPages())
      .finally(() => {
        if (this.unread.size) this.reading = undefined;
      });
    return this.reading;
  }

  get(key: string): Cached<T> | undefined {
    const held = this.place.ended() ? undefined : this.entries.get(key);
    if (!held || this.tooOld(held)) return undefined;
    this.use(key, held);
    const age = this.place.now() - held.at;
    return { value: held.value, at: held.at, stale: age < 0 || age >= this.options.freshFor };
  }

  async read(keys: Iterable<string>): Promise<ReadonlyMap<string, Cached<T>>> {
    await this.ready();
    return this.among(keys);
  }

  async load(keys: Iterable<string>, ask: CacheAsk<T>): Promise<CacheLoad<T>> {
    const all = [...new Set(keys)];
    const held = await this.read(all);
    const wanted = all.filter((key) => held.get(key)?.stale !== false);
    return { held, arriving: this.arrivals(wanted, ask) };
  }

  put(entries: Iterable<readonly [string, T]>, at = this.place.now()): void {
    this.take(entries, at);
  }

  private take(entries: Iterable<readonly [string, T]>, at: number, request?: number): void {
    if (this.place.ended()) return;
    const now = this.place.now();
    const time = Number.isFinite(at) ? Math.min(at, now) : now;
    for (const [key, value] of entries) this.keep(key, value, time, request);
  }

  async write(expire = false): Promise<Outcome> {
    if (!this.dirty.size && !expire) return done;
    await this.readPages();
    this.trim();
    const outcomes: Outcome[] = [];
    for (const page of [...this.dirty]) outcomes.push(await this.writePage(page));
    return firstFailure(outcomes);
  }

  release(): void {
    for (const stop of this.waiting) stop();
  }

  empty(): void {
    this.emptied += 1;
    this.entries.clear();
    this.dirty.clear();
    this.unread.clear();
  }

  rewrite(): void {
    for (const { page } of this.entries.values()) this.dirty.add(page);
    if (this.dirty.size) this.place.changed();
  }

  private among(keys: Iterable<string>): Map<string, Cached<T>> {
    const found = new Map<string, Cached<T>>();
    for (const key of keys) {
      const cached = this.get(key);
      if (cached) found.set(key, cached);
    }
    return found;
  }

  private entryOf(key: string, at: number, give: () => unknown): Held<T> | undefined {
    try {
      const value = give();
      const fits = value !== undefined && this.options.validate(value);
      return fits ? { page: pageOf(key), at, value } : undefined;
    } catch {
      return undefined;
    }
  }

  private use(key: string, held: Held<T>): void {
    this.entries.delete(key);
    this.entries.set(key, held);
  }

  private drop(key: string, held: Held<T>): void {
    this.entries.delete(key);
    this.dirty.add(held.page);
  }

  private tooOld(held: Held<T>): boolean {
    return this.place.now() - held.at > this.options.keptFor;
  }

  // Whether what is held stays over other data: of two requests the later one's, whatever the clock
  // did between them, and otherwise the newer. A time still to come is a wrong clock's, and stands
  // in nobody's way.
  private outdates(key: string, at: number, request?: number): boolean {
    const held = this.entries.get(key);
    if (!held) return false;
    if (request && held.request) return held.request > request;
    return held.at > at && held.at <= this.place.now();
  }

  private keep(key: string, value: T, at: number, request?: number): void {
    if (this.outdates(key, at, request)) return;
    // The store's own form of it, so a read gives now what it will give after the next start.
    const held = this.entryOf(key, at, () => storable(value));
    if (!held || storable(key) !== key) return;
    this.use(key, { ...held, request });
    this.dirty.add(held.page);
    this.place.changed();
  }

  private async arrivals(wanted: readonly string[], ask: CacheAsk<T>) {
    const open = wanted.filter((key) => !this.asking.has(key));
    if (open.length && !this.place.ended()) this.request(open, ask);
    await Promise.all(new Set(wanted.map((key) => this.asking.get(key))));
    return new Map([...this.among(wanted)].filter(([, cached]) => !cached.stale));
  }

  private request(keys: readonly string[], ask: CacheAsk<T>): void {
    // Its data is of when it was asked for, so a late answer never covers a later one.
    const asked = this.place.now();
    this.requests += 1;
    const request = this.requests;
    const answer = Promise.resolve(keys)
      .then(ask)
      .then((given) => this.take(given, asked, request))
      .catch(() => undefined);
    const ended = this.inTime(answer).then(() => {
      for (const key of keys) this.asking.delete(key);
    });
    for (const key of keys) this.asking.set(key, ended);
  }

  private inTime(answer: Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const stop = () => {
        cancel();
        this.waiting.delete(stop);
        resolve();
      };
      const cancel = this.place.schedule(stop, this.options.answerWithin);
      this.waiting.add(stop);
      void answer.then(stop);
    });
  }

  private async readPages(): Promise<void> {
    if (!this.unread.size) return;
    const { emptied } = this;
    const rows = await Promise.all([...this.unread].map((page) => this.readPage(page)));
    // What was read before the space was emptied stays out of it.
    if (emptied === this.emptied) this.admit(rows.flat());
  }

  private async readPage(page: number): Promise<Row[]> {
    const read = await this.place.store.read(pageKey(this.options.name, page));
    // One the store failed to give is read again before it is written over.
    if (!read.ok && read.code !== "corrupt") return [];
    this.unread.delete(page);
    const raw = read.ok ? read.value : null;
    const rows = rowsIn(raw, this.options.version);
    // A page with nothing to use is replaced or removed by the next write.
    if (raw !== undefined && !rows.length) this.dirty.add(page);
    return rows;
  }

  // What the store held goes behind what came since, oldest data first.
  private admit(rows: readonly Row[]): void {
    const since = this.entries;
    const oldestFirst = [...rows].sort((a, b) => a[1] - b[1]);
    const read = oldestFirst.flatMap(([key, at, value]) => {
      const held = this.entryOf(key, at, () => value);
      return held ? [[key, held] as const] : [];
    });
    this.entries = new Map(read);
    for (const [key, held] of since) {
      if (!this.outdates(key, held.at)) this.use(key, held);
    }
  }

  private trim(): void {
    let total = 0;
    for (const [key, held] of this.entries) {
      held.bytes ??= byteLength(JSON.stringify([key, held.at, held.value]));
      if (this.fits(held, held.bytes)) total += held.bytes;
      else this.drop(key, held);
    }
    this.free(total - this.options.maxBytes);
  }

  private fits(held: Held<T>, bytes: number): boolean {
    return !this.tooOld(held) && bytes <= this.options.maxBytes;
  }

  private free(bytes: number): void {
    let left = bytes;
    for (const [key, held] of this.entries) {
      if (left <= 0) return;
      left -= held.bytes ?? 0;
      this.drop(key, held);
    }
  }

  // Marked clean before the write, so a change that comes during it is written by the next one.
  private async writePage(page: number): Promise<Outcome> {
    if (this.unread.has(page)) return fail("unavailable");
    this.dirty.delete(page);
    const outcome = await this.storePage(page);
    if (!outcome.ok) this.dirty.add(page);
    return outcome;
  }

  private storePage(page: number): Promise<Outcome> {
    const { store } = this.place;
    const { name, version } = this.options;
    const own = [...this.entries].filter(([, held]) => held.page === page);
    if (!own.length) return store.remove(pageKey(name, page));
    const rows: Row[] = own.map(([key, held]) => [key, held.at, held.value]);
    return store.write(pageKey(name, page), { version, entries: rows });
  }
}
