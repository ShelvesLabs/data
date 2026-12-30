import { DataError, type Outcome, succeed } from "../errors";
import type { Clock, Schedule } from "../ports";
import { serial } from "../queue";
import type { Store } from "../store";
import { systemClock, systemSchedule } from "../system";
import { PAGES, PREFIX, pageKey, spaceOf } from "./pages";
import {
  type CacheSpace,
  firstFailure,
  type Keeping,
  LONGEST,
  type Place,
  Space,
  type SpaceOptions,
} from "./space";

/**
 * Where a cache keeps its entries and when it writes them.
 *
 * @since 0.2.0
 */
export interface CacheOptions {
  /** The store, in a namespace or folder of its own. */
  readonly store: Store;
  /** Wall time, for the age of the entries; the system's when left out. */
  readonly clock?: Pick<Clock, "now">;
  /** Milliseconds from the first unwritten change to its write; 5 seconds when left out. */
  readonly delay?: number;
  /** Sets the delay; the system's timer when left out. */
  readonly schedule?: Schedule;
}

/**
 * The bytes a cache takes in its store.
 *
 * @since 0.2.0
 */
export interface CacheMeasure {
  /** Every space together. */
  readonly total: number;
  /** Bytes by space, those no longer declared included. */
  readonly spaces: Readonly<Record<string, number>>;
}

/**
 * Spaces of entries over one store. No call rejects: a store that fails leaves the entries in
 * memory, and the next write tries again.
 *
 * @since 0.2.0
 */
export interface DataCache {
  /**
   * Declares a space and gives its entries.
   *
   * @throws {DataError} `invalid-key` for a bad name, `duplicate-dataset` for a name already
   * declared, `bad-value` for a bad version, age or size.
   */
  space<T>(options: SpaceOptions<T>): CacheSpace<T>;
  /** Writes what waits, now. */
  save(): Promise<Outcome>;
  /** The bytes in the store, after what waits is written. */
  measure(): Promise<Outcome<CacheMeasure>>;
  /** Removes every entry of a space, declared or not, or of all of them; what is put after the call
   *  stays. */
  clear(name?: string): Promise<Outcome>;
  /**
   * Removes the entries too old or past their space's size, and every space not declared: call it
   * when idle, once all of them are.
   */
  expire(): Promise<Outcome>;
  /** Writes what waits and stops: from the call on, the spaces give and keep nothing, and
   *  every load still waiting settles. */
  end(): Promise<Outcome>;
}

const allPages = (space: string) =>
  Array.from({ length: PAGES }, (_, page) => pageKey(space, page));

function bySpace(sizes: Readonly<Record<string, number>>): CacheMeasure {
  const spaces = new Map<string, number>();
  let total = 0;
  for (const [key, bytes] of Object.entries(sizes)) {
    if (!key.startsWith(PREFIX)) continue;
    const name = spaceOf(key);
    spaces.set(name, (spaces.get(name) ?? 0) + bytes);
    total += bytes;
  }
  return { total, spaces: Object.fromEntries(spaces) };
}

class SpaceKeeper implements DataCache, Place {
  readonly store: Store;
  readonly queued = serial();
  readonly schedule: Schedule;
  private readonly declared = new Map<string, Keeping>();
  private readonly clock: Pick<Clock, "now">;
  private readonly delay: number;
  private cancel: (() => void) | undefined;
  private stopped = false;

  constructor({ store, clock, delay, schedule }: CacheOptions) {
    this.store = store;
    this.clock = clock ?? systemClock();
    this.schedule = schedule ?? systemSchedule;
    this.delay = delay ?? 5000;
    if (!(this.delay >= 0 && this.delay <= LONGEST))
      throw new DataError("bad-value", { limit: "delay" });
  }

  now(): number {
    return this.clock.now();
  }

  ended(): boolean {
    return this.stopped;
  }

  changed(): void {
    if (!this.stopped) this.cancel ??= this.schedule(() => void this.save(), this.delay);
  }

  space<T>(options: SpaceOptions<T>): CacheSpace<T> {
    const { name } = options;
    if (this.declared.has(name)) throw new DataError("duplicate-dataset", { space: name });
    const space = new Space(options, this);
    this.declared.set(name, space);
    return space;
  }

  save(): Promise<Outcome> {
    this.cancel?.();
    this.cancel = undefined;
    return this.queued(() => this.writeAll());
  }

  async measure(): Promise<Outcome<CacheMeasure>> {
    await this.save();
    const sizes = await this.store.measure();
    return sizes.ok ? succeed(bySpace(sizes.value)) : sizes;
  }

  clear(name?: string): Promise<Outcome> {
    const goes = (space: string) => name === undefined || space === name;
    const cleared = [...this.declared].filter(([space]) => goes(space));
    for (const [, keeping] of cleared) keeping.empty();
    // By name as well: a store that keeps its own list of keys may have lost track of a page.
    const known = cleared.flatMap(([space]) => allPages(space));
    return this.queued(async () => {
      const removed = await this.removePages(goes, known);
      // What was put since the call may have been written before its page went.
      for (const [, keeping] of cleared) keeping.rewrite();
      return removed;
    });
  }

  expire(): Promise<Outcome> {
    return this.queued(async () => {
      const written = await this.writeAll(true);
      const removed = await this.removePages((space) => !this.declared.has(space));
      return firstFailure([written, removed]);
    });
  }

  async end(): Promise<Outcome> {
    this.stopped = true;
    for (const keeping of this.declared.values()) keeping.release();
    const outcome = await this.save();
    for (const keeping of this.declared.values()) keeping.empty();
    return outcome;
  }

  private async writeAll(expire = false): Promise<Outcome> {
    const outcomes: Outcome[] = [];
    for (const keeping of this.declared.values()) outcomes.push(await keeping.write(expire));
    return firstFailure(outcomes);
  }

  private async removePages(
    goes: (space: string) => boolean,
    known: readonly string[] = [],
  ): Promise<Outcome> {
    const keys = await this.store.list();
    const listed = keys.ok ? keys.value : [];
    const pages = listed.filter((key) => key.startsWith(PREFIX) && goes(spaceOf(key)));
    const outcomes: Outcome[] = [];
    for (const page of new Set([...pages, ...known])) outcomes.push(await this.store.remove(page));
    return keys.ok ? firstFailure(outcomes) : keys;
  }
}

/**
 * Opens a cache for public data that is slow to ask for and can be asked for again: nothing about
 * an account or a person belongs in it. Its entries stay out of captures, backups and resets, even
 * in a store that also holds datasets.
 *
 * @throws {DataError} `bad-value` for a bad delay.
 *
 * @example
 * ```ts
 * import { openCache } from "@shelveslabs/data/cache";
 *
 * const DAY = 86_400_000;
 * const cache = openCache({ store: keyValueStore(port, "cache") });
 * const languages = cache.space<string[]>({
 *   name: "languages",
 *   version: 1,
 *   freshFor: 14 * DAY,
 *   validate: (value): value is string[] => Array.isArray(value),
 * });
 *
 * const { held, arriving } = await languages.load(ids, askLanguages);
 * show(held);
 * show(await arriving);
 * ```
 */
export const openCache = (options: CacheOptions): DataCache => new SpaceKeeper(options);
