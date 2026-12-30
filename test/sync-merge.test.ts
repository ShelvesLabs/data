import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  type Entry,
  type Fields,
  mergeEntries,
  mergeFields,
  mergeTombstones,
  sameValue,
  type Tombstones,
} from "../src/sync/index";
import { draws } from "./helpers";

interface Sides<T> {
  readonly name: string;
  readonly a: T;
  readonly b: T;
  readonly merged: T;
}

interface Cases {
  readonly entries: (Sides<Entry[]> & { tombstones?: Tombstones; order?: string[] })[];
  readonly tombstones: (Sides<Tombstones> & { endedBefore?: number })[];
  readonly fields: Sides<Fields>[];
}

const file = join(import.meta.dirname, "..", "fixtures", "sync", "merges.json");
const cases: Cases = JSON.parse(readFileSync(file, "utf8"));

describe("the shared merges", () => {
  it.each(cases.entries)("of entries: $name", ({ a, b, merged, tombstones, order }) => {
    expect(mergeEntries(a, b, { tombstones, order })).toEqual(merged);
    expect(mergeEntries(b, a, { tombstones, order })).toEqual(merged);
  });

  it.each(cases.tombstones)("of tombstones: $name", ({ a, b, merged, endedBefore = 0 }) => {
    const ended = (at: number) => at < endedBefore;
    expect(mergeTombstones(a, b, { ended })).toEqual(merged);
    expect(mergeTombstones(b, a, { ended })).toEqual(merged);
  });

  it.each(cases.fields)("of values by key: $name", ({ a, b, merged }) => {
    expect(mergeFields(a, b)).toEqual(merged);
    expect(mergeFields(b, a)).toEqual(merged);
  });
});

describe("the consumer's rules", () => {
  it("read the clock from another field", () => {
    const older = { id: "a", revision: 1, updatedAt: 9 };
    const newer = { id: "a", revision: 2, updatedAt: 1 };
    const clockOf = (entry: typeof older) => entry.revision;
    expect(mergeEntries([older], [newer], { clockOf })).toEqual([newer]);
    expect(mergeEntries([older], [newer])).toEqual([older]);
  });

  it("choose between entries of equal clocks and no others", () => {
    const own = [{ id: "a", updatedAt: 1, title: "long" }, { id: "b", updatedAt: 1 }, { id: "c" }];
    const theirs = [
      { id: "a", updatedAt: 1, title: "x" },
      { id: "b", updatedAt: 2 },
    ];
    const tie = vi.fn((x: Entry, y: Entry) =>
      JSON.stringify(x).length < JSON.stringify(y).length ? x : y,
    );
    expect(mergeEntries<Entry>(own, theirs, { tie })[0]).toBe(theirs[0]);
    expect(tie.mock.calls).toEqual([[own[0], theirs[0]]]);
  });

  it("choose between values of equal clocks and no others", () => {
    const tie = vi.fn(Math.min);
    const own = { values: { small: 1, wide: 5, own: 3 }, clocks: { wide: 1 } };
    const theirs = { values: { small: 2, wide: 6 }, clocks: { wide: 2 } };
    expect(mergeFields(own, theirs, { tie }).values).toEqual({ small: 1, wide: 6, own: 3 });
    expect(tie.mock.calls).toEqual([[1, 2]]);
  });

  it("end a tombstone by its id too", () => {
    const ended = (_: number, id: string) => id.startsWith("draft-");
    expect(mergeTombstones({ "draft-1": 5 }, { "note-1": 5 }, { ended })).toEqual({ "note-1": 5 });
  });

  it("keep every tombstone when none is given", () => {
    expect(mergeTombstones({ a: 0 }, { b: -1 })).toEqual({ a: 0, b: -1 });
  });
});

it("takes an id that names a member of every object", () => {
  const ids = ["constructor", "__proto__", "toString"];
  const list = ids.map((id) => ({ id, updatedAt: 1 }));
  expect(mergeEntries(list, [])).toHaveLength(3);
  const tombstones: Tombstones = JSON.parse('{"__proto__":2,"toString":2}');
  const merged = mergeTombstones(tombstones, {});
  expect(mergeEntries(list, [], { tombstones: merged })).toEqual([
    { id: "constructor", updatedAt: 1 },
  ]);
});

describe("a clock that is no finite number", () => {
  // `updatedAt`, a tombstone or a field's clock, as another device's copy may hold it.
  const BROKEN = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "9", null];
  const as = (clock: unknown) => clock as number;

  it.each(BROKEN)("%s counts as 0 for an entry", (clock) => {
    const broken = { id: "a", title: "broken", at: as(clock) };
    const dated = { id: "a", title: "dated", at: 1 };
    const clockOf = (entry: typeof dated) => entry.at;
    expect(mergeEntries([broken], [], { clockOf })).toEqual([broken]);
    expect(mergeEntries([broken], [dated], { clockOf })).toEqual([dated]);
    expect(mergeEntries([dated], [broken], { clockOf })).toEqual([dated]);
    expect(mergeEntries([broken], [], { clockOf, tombstones: { a: 0 } })).toEqual([]);
    const own = [{ id: "a", updatedAt: clock }];
    expect(mergeEntries<Entry>(own, [{ id: "a", updatedAt: 1 }])).toEqual([
      { id: "a", updatedAt: 1 },
    ]);
  });

  it.each(BROKEN)("%s counts as 0 for a tombstone", (clock) => {
    const tombstones = { a: as(clock) };
    expect(mergeTombstones(tombstones, {})).toEqual({ a: 0 });
    expect(mergeTombstones(tombstones, { a: 2 })).toEqual({ a: 2 });
    expect(mergeTombstones({ a: 2 }, tombstones)).toEqual({ a: 2 });
    expect(mergeEntries([{ id: "a", updatedAt: 1 }], [], { tombstones })).toHaveLength(1);
  });

  it.each(BROKEN)("%s counts as 0 for a value by key", (clock) => {
    const broken = { values: { size: 1 }, clocks: { size: as(clock) } };
    const dated = { values: { size: 2 }, clocks: { size: 1 } };
    expect(mergeFields(broken, dated)).toEqual(dated);
    expect(mergeFields(dated, broken)).toEqual(dated);
    expect(mergeFields(broken, { values: {} })).toEqual({ ...broken, clocks: { size: 0 } });
  });
});

describe("the order of the keys", () => {
  it("is the same whichever side comes first", () => {
    const text = (value: unknown) => JSON.stringify(value);
    expect(text(mergeTombstones({ b: 1 }, { a: 2 }))).toBe('{"a":2,"b":1}');
    expect(text(mergeTombstones({ a: 2 }, { b: 1 }))).toBe('{"a":2,"b":1}');
    const [own, theirs] = [{ values: { b: 1 } }, { values: { a: 2 } }];
    expect(text(mergeFields(own, theirs))).toBe('{"values":{"a":2,"b":1},"clocks":{"a":0,"b":0}}');
    expect(text(mergeFields(theirs, own))).toBe(text(mergeFields(own, theirs)));
    const [one, other]: Entry[][] = [
      [{ id: "a", updatedAt: 1 }],
      JSON.parse('[{"updatedAt":1,"id":"a"}]'),
    ];
    expect(text(mergeEntries(one ?? [], other ?? []))).toBe(
      text(mergeEntries(other ?? [], one ?? [])),
    );
  });

  it("does not tell two values apart", () => {
    const own = { list: [{ id: "a", tags: { x: 1, y: 2 } }], gone: undefined };
    expect(sameValue(own, { list: [{ tags: { y: 2, x: 1 }, id: "a" }] })).toBe(true);
    expect(sameValue(own, { list: [{ tags: { y: 1, x: 2 }, id: "a" }] })).toBe(false);
    expect(sameValue([1, 2], [2, 1])).toBe(false);
    expect(sameValue(undefined, undefined)).toBe(true);
    expect(sameValue(new Date(1), new Date(2))).toBe(false);
  });
});

function sampler(seed: number) {
  const below = draws(seed);
  const byId = <T>(make: () => T) =>
    Object.fromEntries(Array.from({ length: below(6) }, () => [`id-${below(6)}`, make()]));
  const clock = () => [0, 1, 2, 3, Number.NaN, Number.POSITIVE_INFINITY, "2"][below(7)] as number;
  const dated = () => (below(5) ? { updatedAt: clock() } : {});
  const title = () => (below(2) ? { x: below(2), y: 0 } : { y: 0, x: below(2) });
  const entry = (id: string) =>
    below(2) ? { id, title: title(), ...dated() } : { ...dated(), title: title(), id };
  return {
    entries: () => Object.keys(byId(() => 0)).map(entry),
    clocks: () => byId(clock),
    fields: () => ({ values: byId(title), clocks: byId(clock) }),
  };
}

function frozen<T>(value: T): T {
  if (typeof value === "object" && value !== null) Object.values(value).forEach(frozen);
  return Object.freeze(value);
}

describe("any two sides", () => {
  const sample = sampler(41);
  const pair = <T>(make: () => T) => [frozen(make()), frozen(make())] as const;
  const settles = <T>(merge: (a: T, b: T) => T, [a, b]: readonly [T, T]) => {
    const merged = merge(a, b);
    const text = JSON.stringify(merged);
    expect(JSON.stringify(merge(b, a))).toBe(text);
    expect(JSON.stringify(merge(merged, b))).toBe(text);
    expect(JSON.stringify(merge(a, merged))).toBe(text);
  };

  it("merge to the same text in either order and again", () => {
    const order = ["id-3", "id-0"];
    for (let made = 0; made < 2_000; made += 1) {
      const removed = pair(sample.clocks);
      settles((a, b) => mergeTombstones(a, b, { ended: (at) => at < 2 }), removed);
      const tombstones = mergeTombstones(...removed);
      settles<Entry[]>((a, b) => mergeEntries(a, b, { tombstones, order }), pair(sample.entries));
      settles<Fields>((a, b) => mergeFields(a, b), pair(sample.fields));
    }
  });
});
