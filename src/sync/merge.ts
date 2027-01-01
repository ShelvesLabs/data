import { canonicalJson, cloneJson } from "../text";

export interface Entry {
  readonly id: string;
  readonly updatedAt?: unknown;
}

export type Tombstones = Readonly<Record<string, number>>;

/** Decide by what the values hold, never by which came first, or the devices diverge. */
export type Tie<T> = (a: T, b: T) => T;

export interface EntriesOptions<T> {
  readonly tombstones?: Tombstones;
  readonly order?: readonly string[];
  readonly tie?: Tie<T>;
  readonly clockOf?: (entry: T) => number;
}

export interface TombstonesOptions {
  /** A device away for longer than an ended tombstone brings the removed entry back. */
  readonly ended?: (clock: number, id: string) => boolean;
}

export interface Fields<V = unknown> {
  readonly values: Readonly<Record<string, V>>;
  readonly clocks?: Readonly<Record<string, number>>;
}

interface Dated<V> {
  readonly value: V;
  readonly at: number;
}

// It may come from another device's copy, so it can hold anything.
const toClock = (clock: unknown): number => (Number.isFinite(clock) ? (clock as number) : 0);

const updatedAt = (entry: Entry) => entry.updatedAt as number;

// Equal but for the order of keys: their own text decides, so both sides keep the same one.
function pickGreater<V>(a: V, b: V): V {
  const [one, other] = [String(canonicalJson(a)), String(canonicalJson(b))];
  if (one === other) return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
  return one > other ? a : b;
}

function pickNewer<V>(a: Dated<V>, b: Dated<V>, tie: Tie<V>): Dated<V> {
  if (a.at === b.at) return { value: tie(a.value, b.value), at: a.at };
  return a.at > b.at ? a : b;
}

// Sorted, so the same content always gives the same text.
const sortByKey = <V>(entries: Iterable<readonly [string, V]>): Record<string, V> =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));

type ByKey<V> = ReadonlyMap<string, Dated<V>>;

function mergeDated<V>(a: ByKey<V>, b: ByKey<V>, tie: Tie<V>): Map<string, Dated<V>> {
  const merged = new Map(a);
  for (const [key, one] of b) {
    const other = merged.get(key);
    merged.set(key, other ? pickNewer(other, one, tie) : one);
  }
  return merged;
}

const parseClocks = (clocks: Tombstones = {}): Map<string, number> =>
  new Map(Object.entries(clocks).map(([key, at]) => [key, toClock(at)]));

function compareByOrder(order: readonly string[]) {
  const places = new Map(order.map((id, place) => [id, place]));
  const placeOf = (id: string) => places.get(id) ?? order.length;
  return (a: Entry, b: Entry) => placeOf(a.id) - placeOf(b.id) || (a.id < b.id ? -1 : 1);
}

export function mergeEntries<T extends Entry>(
  a: readonly T[],
  b: readonly T[],
  options: EntriesOptions<T> = {},
): T[] {
  const { order = [], tie = pickGreater, clockOf = updatedAt } = options;
  const removed = parseClocks(options.tombstones);
  const byId = (list: readonly T[]) =>
    new Map(list.map((value) => [value.id, { value, at: toClock(clockOf(value)) }]));
  const stays = ({ value, at }: Dated<T>) =>
    at > (removed.get(value.id) ?? Number.NEGATIVE_INFINITY);
  return [...mergeDated(byId(a), byId(b), tie).values()]
    .filter(stays)
    .map(({ value }) => value)
    .sort(compareByOrder(order));
}

export function mergeTombstones(
  a: Tombstones,
  b: Tombstones,
  options: TombstonesOptions = {},
): Record<string, number> {
  const { ended = () => false } = options;
  const merged = parseClocks(a);
  for (const [id, at] of parseClocks(b)) merged.set(id, Math.max(merged.get(id) ?? at, at));
  return sortByKey([...merged].filter(([id, at]) => !ended(at, id)));
}

function toDated<V>({ values, clocks }: Fields<V>): ByKey<V> {
  const at = parseClocks(clocks);
  return new Map(
    Object.entries(values).map(([key, value]) => [key, { value, at: at.get(key) ?? 0 }]),
  );
}

export function mergeFields<V>(
  a: Fields<V>,
  b: Fields<V>,
  options: { readonly tie?: Tie<V> } = {},
): Required<Fields<V>> {
  const fields = [...mergeDated(toDated(a), toDated(b), options.tie ?? pickGreater)];
  return {
    values: sortByKey(fields.map(([key, { value }]) => [key, value])),
    clocks: sortByKey(fields.map(([key, { at }]) => [key, at])),
  };
}

export const sameValue = (a: unknown, b: unknown): boolean =>
  canonicalJson(cloneJson(a)) === canonicalJson(cloneJson(b));
