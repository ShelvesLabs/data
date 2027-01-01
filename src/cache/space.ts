import { DataError, done, fail, type Outcome } from "../errors";
import { isSegment } from "../keys";
import type { Schedule } from "../ports";
import type { Store } from "../store";
import { MAX_TIMER_DELAY } from "../system";
import { byteLength } from "../text";
import { findPage, PAGES, pageKey, parseRows, type Row, toStorable } from "./pages";

const MIB = 1_048_576;
const MINUTE = 60_000;

/** Past `freshFor` an entry is stale but still given; past `keptFor` it is gone. Milliseconds. */
export interface SpaceOptions<T> {
  readonly name: string;
  readonly version: number;
  readonly validate: (value: unknown) => value is T;
  readonly freshFor: number;
  readonly keptFor?: number;
  readonly maxBytes?: number;
  readonly answerWithin?: number;
}

export interface Cached<T> {
  readonly value: T;
  readonly at: number;
  readonly stale: boolean;
}

export interface CacheLoad<T> {
  readonly held: ReadonlyMap<string, Cached<T>>;
  readonly arriving: Promise<ReadonlyMap<string, Cached<T>>>;
}

export type CacheAsk<T> = (keys: readonly string[]) => Promise<Iterable<readonly [string, T]>>;

export interface CacheSpace<T> {
  ready(): Promise<void>;
  /** Gives nothing before the space is read. */
  get(key: string): Cached<T> | undefined;
  read(keys: Iterable<string>): Promise<ReadonlyMap<string, Cached<T>>>;
  load(keys: Iterable<string>, ask: CacheAsk<T>): Promise<CacheLoad<T>>;
  put(entries: Iterable<readonly [string, T]>, at?: number): void;
}

export interface SpaceHost {
  readonly store: Store;
  now(): number;
  ended(): boolean;
  readonly schedule: Schedule;
  changed(): void;
  queued<R>(task: () => Promise<R>): Promise<R>;
}

export interface SavedSpace {
  write(expire?: boolean): Promise<Outcome>;
  release(): void;
  empty(): void;
  rewrite(): void;
}

interface Held<T> {
  readonly page: number;
  readonly at: number;
  readonly value: T;
  readonly request?: number;
  bytes?: number;
}

const LIMITS = [
  ["version", Number.MAX_SAFE_INTEGER],
  ["freshFor", Number.POSITIVE_INFINITY],
  ["keptFor", Number.POSITIVE_INFINITY],
  ["maxBytes", Number.POSITIVE_INFINITY],
  ["answerWithin", MAX_TIMER_DELAY],
] as const;

function checkOptions<T>(options: SpaceOptions<T>): Required<SpaceOptions<T>> {
  const { keptFor = Number.POSITIVE_INFINITY, maxBytes = MIB, answerWithin = 5 * MINUTE } = options;
  const full = { ...options, keptFor, maxBytes, answerWithin };
  if (!isSegment(full.name)) throw new DataError("invalid-key", { space: full.name });
  if (!Number.isSafeInteger(full.version)) throw new DataError("bad-value", { limit: "version" });
  for (const [limit, most] of LIMITS) {
    if (!(full[limit] > 0 && full[limit] <= most)) throw new DataError("bad-value", { limit });
  }
  return full;
}

export const joinOutcomes = (outcomes: readonly Outcome[]): Outcome =>
  outcomes.find((outcome) => !outcome.ok) ?? done;

export class Space<T> implements CacheSpace<T>, SavedSpace {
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
    private readonly host: SpaceHost,
  ) {
    this.options = checkOptions(options);
  }

  ready(): Promise<void> {
    this.reading ??= this.host
      .queued(() => this.readPages())
      .finally(() => {
        if (this.unread.size) this.reading = undefined;
      });
    return this.reading;
  }

  get(key: string): Cached<T> | undefined {
    const held = this.host.ended() ? undefined : this.entries.get(key);
    if (!held || this.isTooOld(held)) return undefined;
    this.markUsed(key, held);
    const age = this.host.now() - held.at;
    return { value: held.value, at: held.at, stale: age < 0 || age >= this.options.freshFor };
  }

  async read(keys: Iterable<string>): Promise<ReadonlyMap<string, Cached<T>>> {
    await this.ready();
    return this.getMany(keys);
  }

  async load(keys: Iterable<string>, ask: CacheAsk<T>): Promise<CacheLoad<T>> {
    const all = [...new Set(keys)];
    const held = await this.read(all);
    const wanted = all.filter((key) => held.get(key)?.stale !== false);
    return { held, arriving: this.fetchMissing(wanted, ask) };
  }

  put(entries: Iterable<readonly [string, T]>, at = this.host.now()): void {
    this.putAll(entries, at);
  }

  private putAll(entries: Iterable<readonly [string, T]>, at: number, request?: number): void {
    if (this.host.ended()) return;
    const now = this.host.now();
    const time = Number.isFinite(at) ? Math.min(at, now) : now;
    for (const [key, value] of entries) this.putOne(key, value, time, request);
  }

  async write(expire = false): Promise<Outcome> {
    if (!this.dirty.size && !expire) return done;
    await this.readPages();
    this.trim();
    const outcomes: Outcome[] = [];
    for (const page of [...this.dirty]) outcomes.push(await this.writePage(page));
    return joinOutcomes(outcomes);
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
    if (this.dirty.size) this.host.changed();
  }

  private getMany(keys: Iterable<string>): Map<string, Cached<T>> {
    const found = new Map<string, Cached<T>>();
    for (const key of keys) {
      const cached = this.get(key);
      if (cached) found.set(key, cached);
    }
    return found;
  }

  private buildHeld(key: string, at: number, give: () => unknown): Held<T> | undefined {
    try {
      const value = give();
      const fits = value !== undefined && this.options.validate(value);
      return fits ? { page: findPage(key), at, value } : undefined;
    } catch {
      return undefined;
    }
  }

  private markUsed(key: string, held: Held<T>): void {
    this.entries.delete(key);
    this.entries.set(key, held);
  }

  private drop(key: string, held: Held<T>): void {
    this.entries.delete(key);
    this.dirty.add(held.page);
  }

  private isTooOld(held: Held<T>): boolean {
    return this.host.now() - held.at > this.options.keptFor;
  }

  // A time still to come is a wrong clock's, so it never wins.
  private hasNewer(key: string, at: number, request?: number): boolean {
    const held = this.entries.get(key);
    if (!held) return false;
    if (request && held.request) return held.request > request;
    return held.at > at && held.at <= this.host.now();
  }

  private putOne(key: string, value: T, at: number, request?: number): void {
    if (this.hasNewer(key, at, request)) return;
    const held = this.buildHeld(key, at, () => toStorable(value));
    if (!held || toStorable(key) !== key) return;
    this.markUsed(key, { ...held, request });
    this.dirty.add(held.page);
    this.host.changed();
  }

  private async fetchMissing(wanted: readonly string[], ask: CacheAsk<T>) {
    const open = wanted.filter((key) => !this.asking.has(key));
    if (open.length && !this.host.ended()) this.request(open, ask);
    await Promise.all(new Set(wanted.map((key) => this.asking.get(key))));
    return new Map([...this.getMany(wanted)].filter(([, cached]) => !cached.stale));
  }

  private request(keys: readonly string[], ask: CacheAsk<T>): void {
    // Dated when it was asked for, so a late answer never covers a later one.
    const asked = this.host.now();
    this.requests += 1;
    const request = this.requests;
    const answer = Promise.resolve(keys)
      .then(ask)
      .then((given) => this.putAll(given, asked, request))
      .catch(() => undefined);
    const ended = this.waitForAnswer(answer).then(() => {
      for (const key of keys) this.asking.delete(key);
    });
    for (const key of keys) this.asking.set(key, ended);
  }

  private waitForAnswer(answer: Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const stop = () => {
        cancel();
        this.waiting.delete(stop);
        resolve();
      };
      const cancel = this.host.schedule(stop, this.options.answerWithin);
      this.waiting.add(stop);
      void answer.then(stop);
    });
  }

  private async readPages(): Promise<void> {
    if (!this.unread.size) return;
    const { emptied } = this;
    const rows = await Promise.all([...this.unread].map((page) => this.readPage(page)));
    if (emptied === this.emptied) this.addRows(rows.flat());
  }

  private async readPage(page: number): Promise<Row[]> {
    const read = await this.host.store.read(pageKey(this.options.name, page));
    // A page the store failed to give is read again before it is written over.
    if (!read.ok && read.code !== "corrupt") return [];
    this.unread.delete(page);
    const raw = read.ok ? read.value : null;
    const rows = parseRows(raw, this.options.version);
    if (raw !== undefined && !rows.length) this.dirty.add(page);
    return rows;
  }

  private addRows(rows: readonly Row[]): void {
    const since = this.entries;
    const oldestFirst = [...rows].sort((a, b) => a[1] - b[1]);
    const read = oldestFirst.flatMap(([key, at, value]) => {
      const held = this.buildHeld(key, at, () => value);
      return held ? [[key, held] as const] : [];
    });
    this.entries = new Map(read);
    for (const [key, held] of since) {
      if (!this.hasNewer(key, held.at)) this.markUsed(key, held);
    }
  }

  private trim(): void {
    const { maxBytes } = this.options;
    let total = 0;
    for (const [key, held] of this.entries) {
      held.bytes ??= byteLength(JSON.stringify([key, held.at, held.value]));
      if (this.isTooOld(held) || held.bytes > maxBytes) this.drop(key, held);
      else total += held.bytes;
    }
    for (const [key, held] of this.entries) {
      if (total <= maxBytes) return;
      total -= held.bytes ?? 0;
      this.drop(key, held);
    }
  }

  // Marked clean before the write, so a change that comes during it is written by the next one.
  private async writePage(page: number): Promise<Outcome> {
    if (this.unread.has(page)) return fail("unavailable");
    this.dirty.delete(page);
    const { name, version } = this.options;
    const rows: Row[] = [];
    for (const [key, held] of this.entries) {
      if (held.page === page) rows.push([key, held.at, held.value]);
    }
    const { store } = this.host;
    const outcome = await (rows.length
      ? store.write(pageKey(name, page), { version, entries: rows })
      : store.remove(pageKey(name, page)));
    if (!outcome.ok) this.dirty.add(page);
    return outcome;
  }
}
