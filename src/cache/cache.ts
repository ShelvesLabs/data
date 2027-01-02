import { DataError, type Outcome, succeed } from "../errors";
import type { Clock, Schedule } from "../ports";
import { createQueue } from "../queue";
import type { Store } from "../store";
import { MAX_TIMER_DELAY, systemClock, systemSchedule } from "../system";
import { getSpaceName, PAGES, PREFIX, pageKey } from "./pages";
import {
  type CacheSpace,
  joinOutcomes,
  type SavedSpace,
  Space,
  type SpaceHost,
  type SpaceOptions,
} from "./space";

export interface CacheOptions {
  readonly store: Store;
  readonly clock?: Pick<Clock, "now">;
  readonly delay?: number;
  readonly schedule?: Schedule;
}

export interface CacheMeasure {
  readonly total: number;
  readonly spaces: Readonly<Record<string, number>>;
}

export interface DataCache {
  space<T>(options: SpaceOptions<T>): CacheSpace<T>;
  save(): Promise<Outcome>;
  measure(): Promise<Outcome<CacheMeasure>>;
  clear(name?: string): Promise<Outcome>;
  expire(): Promise<Outcome>;
  end(): Promise<Outcome>;
}

const listPageKeys = (space: string) =>
  Array.from({ length: PAGES }, (_, page) => pageKey(space, page));

function sumBySpace(sizes: Readonly<Record<string, number>>): CacheMeasure {
  const spaces = new Map<string, number>();
  let total = 0;
  for (const [key, bytes] of Object.entries(sizes)) {
    if (!key.startsWith(PREFIX)) continue;
    const name = getSpaceName(key);
    spaces.set(name, (spaces.get(name) ?? 0) + bytes);
    total += bytes;
  }
  return { total, spaces: Object.fromEntries(spaces) };
}

class Cache implements DataCache, SpaceHost {
  readonly store: Store;
  readonly queued = createQueue();
  readonly schedule: Schedule;
  private readonly spaces = new Map<string, SavedSpace>();
  private readonly clock: Pick<Clock, "now">;
  private readonly delay: number;
  private cancel: (() => void) | undefined;
  private stopped = false;

  constructor({ store, clock, delay, schedule }: CacheOptions) {
    this.store = store;
    this.clock = clock ?? systemClock();
    this.schedule = schedule ?? systemSchedule;
    this.delay = delay ?? 5000;
    if (!(this.delay >= 0 && this.delay <= MAX_TIMER_DELAY))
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
    if (this.spaces.has(name)) throw new DataError("duplicate-dataset", { space: name });
    const space = new Space(options, this);
    this.spaces.set(name, space);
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
    return sizes.ok ? succeed(sumBySpace(sizes.value)) : sizes;
  }

  clear(name?: string): Promise<Outcome> {
    const goes = (space: string) => name === undefined || space === name;
    const cleared = [...this.spaces].filter(([space]) => goes(space));
    for (const [, keeping] of cleared) keeping.empty();
    // By name as well: a store that keeps its own list of keys may have lost track of a page.
    const known = cleared.flatMap(([space]) => listPageKeys(space));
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
      const removed = await this.removePages((space) => !this.spaces.has(space));
      return joinOutcomes([written, removed]);
    });
  }

  async end(): Promise<Outcome> {
    this.stopped = true;
    for (const keeping of this.spaces.values()) keeping.release();
    const outcome = await this.save();
    for (const keeping of this.spaces.values()) keeping.empty();
    return outcome;
  }

  private async writeAll(expire = false): Promise<Outcome> {
    const outcomes: Outcome[] = [];
    for (const keeping of this.spaces.values()) outcomes.push(await keeping.write(expire));
    return joinOutcomes(outcomes);
  }

  private async removePages(
    goes: (space: string) => boolean,
    known: readonly string[] = [],
  ): Promise<Outcome> {
    const keys = await this.store.list();
    const listed = keys.ok ? keys.value : [];
    const pages = listed.filter((key) => key.startsWith(PREFIX) && goes(getSpaceName(key)));
    const outcomes: Outcome[] = [];
    for (const page of new Set([...pages, ...known])) outcomes.push(await this.store.remove(page));
    return keys.ok ? joinOutcomes(outcomes) : keys;
  }
}

export const openCache = (options: CacheOptions): DataCache => new Cache(options);
