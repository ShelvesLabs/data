import { canonical, copy } from "../text";

/**
 * One value with an id; its clock is `updatedAt`, a number that rises with each change of it. A
 * clock that is not a finite number counts as 0 in every merge.
 *
 * @since 0.2.0
 */
export interface Entry {
  /** The id, the same on every device. */
  readonly id: string;
  /** The time of the last change, or a count of its changes. */
  readonly updatedAt?: unknown;
}

/**
 * The clock of each removal, by the removed entry's id.
 *
 * @since 0.2.0
 */
export type Tombstones = Readonly<Record<string, number>>;

/**
 * Chooses between two values of equal clocks. One that answers by what the values hold, never by
 * which came first, gives every device the same result.
 *
 * @since 0.2.0
 */
export type Tie<T> = (a: T, b: T) => T;

/**
 * How {@link mergeEntries} reads and orders the entries.
 *
 * @since 0.2.0
 */
export interface EntriesOptions<T> {
  /** The removals of both sides, as {@link mergeTombstones} gives them. */
  readonly tombstones?: Tombstones;
  /** The ids in the order wanted; the entries it does not name come after, by id. */
  readonly order?: readonly string[];
  /** Chooses on equal clocks; the entry with the greater JSON, its keys sorted, when left out. */
  readonly tie?: Tie<T>;
  /** Reads an entry's clock; its `updatedAt` when left out. */
  readonly clockOf?: (entry: T) => number;
}

/**
 * Which tombstones {@link mergeTombstones} lets go.
 *
 * @since 0.2.0
 */
export interface TombstonesOptions {
  /**
   * Whether a tombstone has ended; none ends when left out. A device away for longer than that can
   * bring the removed entry back.
   */
  readonly ended?: (clock: number, id: string) => boolean;
}

/**
 * Values by key, each with its own clock.
 *
 * @since 0.2.0
 */
export interface Fields<V = unknown> {
  /** The value under each key. */
  readonly values: Readonly<Record<string, V>>;
  /** The clock of each value; a key without one counts as 0. */
  readonly clocks?: Readonly<Record<string, number>>;
}

interface Dated<V> {
  readonly value: V;
  readonly at: number;
}

// A clock may come from another device's copy, so it can hold anything.
const usable = (clock: unknown): number => (Number.isFinite(clock) ? (clock as number) : 0);

const updatedAt = (entry: Entry) => entry.updatedAt as number;

// Values that differ only in the order of their keys go by their own text, so both sides keep the
// same one.
function greater<V>(a: V, b: V): V {
  const [one, other] = [String(canonical(a)), String(canonical(b))];
  if (one === other) return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
  return one > other ? a : b;
}

function newer<V>(a: Dated<V>, b: Dated<V>, tie: Tie<V>): Dated<V> {
  if (a.at === b.at) return { value: tie(a.value, b.value), at: a.at };
  return a.at > b.at ? a : b;
}

// In the order of the keys, so the same content always gives the same text.
const byKey = <V>(entries: Iterable<readonly [string, V]>): Record<string, V> =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));

type ByKey<V> = ReadonlyMap<string, Dated<V>>;

function union<V>(a: ByKey<V>, b: ByKey<V>, tie: Tie<V>): Map<string, Dated<V>> {
  const merged = new Map(a);
  for (const [key, one] of b) {
    const other = merged.get(key);
    merged.set(key, other ? newer(other, one, tie) : one);
  }
  return merged;
}

const clocksOf = (clocks: Tombstones = {}): Map<string, number> =>
  new Map(Object.entries(clocks).map(([key, at]) => [key, usable(at)]));

function byOrder(order: readonly string[]) {
  const places = new Map(order.map((id, place) => [id, place]));
  const placeOf = (id: string) => places.get(id) ?? order.length;
  return (a: Entry, b: Entry) => placeOf(a.id) - placeOf(b.id) || (a.id < b.id ? -1 : 1);
}

/**
 * Two devices' lists as one: every id once, with the whole entry of the newer clock, and without
 * the entries removed since their last change. The result is the same whichever side comes first,
 * and neither list changes. The ids of one list are unique.
 *
 * @since 0.2.0
 *
 * @example
 * ```ts
 * import { mergeEntries, mergeTombstones } from "@shelveslabs/data/sync";
 *
 * const tombstones = mergeTombstones(own.removed, theirs.removed);
 * const notes = mergeEntries(own.notes, theirs.notes, { tombstones });
 * ```
 */
export function mergeEntries<T extends Entry>(
  a: readonly T[],
  b: readonly T[],
  options: EntriesOptions<T> = {},
): T[] {
  const { order = [], tie = greater, clockOf = updatedAt } = options;
  const removed = clocksOf(options.tombstones);
  const byId = (list: readonly T[]) =>
    new Map(list.map((value) => [value.id, { value, at: usable(clockOf(value)) }]));
  const stays = ({ value, at }: Dated<T>) =>
    at > (removed.get(value.id) ?? Number.NEGATIVE_INFINITY);
  return [...union(byId(a), byId(b), tie).values()]
    .filter(stays)
    .map(({ value }) => value)
    .sort(byOrder(order));
}

/**
 * Two devices' tombstones as one: every id, with its newer clock, but the ended ones. The ids
 * come sorted, so both devices write the same text.
 *
 * @since 0.2.0
 */
export function mergeTombstones(
  a: Tombstones,
  b: Tombstones,
  options: TombstonesOptions = {},
): Record<string, number> {
  const { ended = () => false } = options;
  const merged = clocksOf(a);
  for (const [id, at] of clocksOf(b)) merged.set(id, Math.max(merged.get(id) ?? at, at));
  return byKey([...merged].filter(([id, at]) => !ended(at, id)));
}

function dated<V>({ values, clocks }: Fields<V>): ByKey<V> {
  const at = clocksOf(clocks);
  return new Map(
    Object.entries(values).map(([key, value]) => [key, { value, at: at.get(key) ?? 0 }]),
  );
}

/**
 * Two devices' values by key as one: every key, with the value of the newer clock and that clock.
 * A key never leaves this way; to remove one, keep an empty value under a new clock. The
 * keys come sorted, so both devices write the same text.
 *
 * @param tie - Chooses on equal clocks; the value with the greater JSON when left out.
 *
 * @since 0.2.0
 */
export function mergeFields<V>(
  a: Fields<V>,
  b: Fields<V>,
  options: { readonly tie?: Tie<V> } = {},
): Required<Fields<V>> {
  const fields = [...union(dated(a), dated(b), options.tie ?? greater)];
  return {
    values: byKey(fields.map(([key, { value }]) => [key, value])),
    clocks: byKey(fields.map(([key, { at }]) => [key, at])),
  };
}

/**
 * Whether two values hold the same content as JSON, whatever the order of their keys. A device
 * whose merged value is the same as the copy's has nothing to write.
 *
 * @since 0.2.0
 */
export const sameValue = (a: unknown, b: unknown): boolean =>
  canonical(copy(a)) === canonical(copy(b));
