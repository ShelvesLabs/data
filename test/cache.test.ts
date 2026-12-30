import { describe, expect, it, vi } from "vitest";
import { type CacheOptions, openCache, type SpaceOptions } from "../src/cache/index";
import { fileStore, keyValueStore, memoryStore, type Outcome, type Store } from "../src/index";
import { faultyStore, manualClock, memoryBackend, memoryKeyValue } from "../src/testing/index";
import { DAY, manualTimers, opened, settings, unwrap } from "./helpers";

const isText = (value: unknown): value is string => typeof value === "string";

const tags: SpaceOptions<string> = {
  name: "tags",
  version: 1,
  freshFor: 14 * DAY,
  validate: isText,
};

function start(more: Partial<CacheOptions> = {}) {
  const store = more.store ?? memoryStore();
  const clock = manualClock({ at: 100 * DAY });
  const timers = manualTimers();
  const open = (options: Partial<SpaceOptions<string>> = {}) => {
    const cache = openCache({ store, clock, schedule: timers.schedule, ...more });
    return { cache, space: cache.space({ ...tags, ...options }) };
  };
  return { store, clock, timers, open, ...open() };
}

/** Counts the calls that reach a store. */
function counted(inner: Store) {
  const calls = { read: 0, write: 0, remove: 0 };
  const store: Store = {
    ...inner,
    read: (key) => {
      calls.read += 1;
      return inner.read(key);
    },
    write: (key, value) => {
      calls.write += 1;
      return inner.write(key, value);
    },
    remove: (key) => {
      calls.remove += 1;
      return inner.remove(key);
    },
  };
  return { store, calls };
}

const many = (count: number) =>
  Array.from({ length: count }, (_, i) => [String(i), `tag ${i}`] as const);

const values = (found: ReadonlyMap<string, { value: string }>) =>
  Object.fromEntries([...found].map(([key, { value }]) => [key, value]));

const pagesOf = async (store: Store) => unwrap(await store.list());

/** The page the store keeps a lone key in. */
async function pageWith(key: string): Promise<string> {
  const { cache, space, store } = start();
  space.put([[key, "x"]]);
  await cache.save();
  return (await pagesOf(store))[0] ?? "";
}

describe("keeping entries", () => {
  it("gives them back after the next start, with the time of their data", async () => {
    const { cache, space, open, clock } = start();
    space.put([["name:Some Book, 2nd", "a"]]);
    space.put([["__proto__", "b"]], clock.now() - DAY);
    expect(unwrap(await cache.end())).toBeUndefined();
    const next = open().space;
    expect(next.get("__proto__")).toBeUndefined();
    const found = await next.read(["name:Some Book, 2nd", "__proto__", "missing"]);
    expect([...found].map(([key, { value, at }]) => [key, value, at])).toEqual([
      ["name:Some Book, 2nd", "a", 100 * DAY],
      ["__proto__", "b", 99 * DAY],
    ]);
    expect(next.get("__proto__")?.value).toBe("b");
  });

  it("ends without losing what was put before the space was read", async () => {
    const { cache, space, open } = start();
    space.put(many(3));
    await cache.end();
    const second = open();
    second.space.put([["1", "newer"]]);
    await second.cache.end();
    const found = await open().space.read(["0", "1", "2"]);
    expect(values(found)).toEqual({ 0: "tag 0", 1: "newer", 2: "tag 2" });
  });

  it("ignores data older than what it holds, unless that is of a time to come", async () => {
    const { cache, space, clock, open } = start();
    space.put([["a", "now"]]);
    space.put([["a", "before"]], clock.now() - 1);
    space.put([["b", "ahead"]], clock.now() + DAY);
    expect(space.get("a")?.value).toBe("now");
    expect(space.get("b")?.at).toBe(clock.now());
    await cache.end();
    clock.advance(-DAY);
    const back = open().space;
    expect((await back.read(["a"])).get("a")).toMatchObject({ value: "now", stale: true });
    back.put([["a", "again"]]);
    expect(back.get("a")).toEqual({ value: "again", at: clock.now(), stale: false });
  });

  it("holds a copy of the value and leaves out one that is not valid JSON of its form", () => {
    const { cache } = start();
    const lists = cache.space<string[]>({ ...tags, name: "lists", validate: Array.isArray });
    const list = ["a"];
    lists.put([["a", list]]);
    list.push("b");
    expect(lists.get("a")?.value).toEqual(["a"]);
    const loop: unknown[] = [];
    loop.push(loop);
    lists.put([
      ["loop", loop as string[]],
      ["none", undefined as unknown as string[]],
      ["text", "x" as unknown as string[]],
    ]);
    expect(["loop", "none", "text"].map((key) => lists.get(key))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("what cannot be stored as it is", () => {
  const cut = "a cover \u{1f4d5}".slice(0, -1);

  it("mends a text cut in the middle of a character", async () => {
    const { cache, space, open } = start();
    space.put([
      ["cut", cut],
      ["whole", "\u{1f4d5} and a written \\ud83d"],
      [cut, "x"],
    ]);
    expect(values(await space.read(["cut", "whole", cut]))).toEqual({
      cut: "a cover \ufffd",
      whole: "\u{1f4d5} and a written \\ud83d",
    });
    await cache.end();
    expect((await open().space.read(["cut"])).get("cut")?.value).toBe("a cover \ufffd");
  });

  it("takes a time that is no number as now", async () => {
    const { cache, space, clock, open } = start();
    space.put([["a", "x"]], Date.parse("soon"));
    expect(space.get("a")?.at).toBe(clock.now());
    await cache.end();
    expect((await open().space.read(["a"])).size).toBe(1);
  });
});

describe("the age of an entry", () => {
  it("is stale from freshFor on and gone past keptFor", async () => {
    const { open, clock, store } = start();
    const { cache, space } = open({ keptFor: 30 * DAY });
    space.put([["a", "x"]]);
    clock.advance(14 * DAY - 1);
    expect(space.get("a")?.stale).toBe(false);
    clock.advance(1);
    expect(space.get("a")?.stale).toBe(true);
    clock.advance(16 * DAY);
    expect(space.get("a")?.value).toBe("x");
    clock.advance(1);
    expect(space.get("a")).toBeUndefined();
    await cache.expire();
    expect(await pagesOf(store)).toEqual([]);
  });

  it("never ends for a space that says so", () => {
    const { open, clock } = start();
    const { space } = open({ freshFor: Number.POSITIVE_INFINITY });
    space.put([["a", "x"]]);
    clock.advance(9999 * DAY);
    expect(space.get("a")?.stale).toBe(false);
  });
});

describe("loading", () => {
  it("gives what is held and asks once for the missing and the stale", async () => {
    const { space, clock } = start();
    space.put([["old", "1"]]);
    clock.advance(20 * DAY);
    space.put([["new", "2"]]);
    const ask = vi.fn(async (keys: readonly string[]) =>
      keys.filter((key) => key !== "unknown").map((key) => [key, "asked"] as const),
    );
    const { held, arriving } = await space.load(["old", "new", "missing", "unknown", "old"], ask);
    expect(values(held)).toEqual({ old: "1", new: "2" });
    expect(values(await arriving)).toEqual({ old: "asked", missing: "asked" });
    expect(ask.mock.calls.map(([keys]) => keys)).toEqual([["old", "missing", "unknown"]]);
    const again = await space.load(["old", "new"], ask);
    expect((await again.arriving).size).toBe(0);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("shares a request under way and still gives its answer to both", async () => {
    const { space } = start();
    const ask = vi.fn(async (keys: readonly string[]) => keys.map((key) => [key, "x"] as const));
    const [one, two] = await Promise.all([
      space.load(["a", "b"], ask),
      space.load(["b", "c"], ask),
    ]);
    expect([...(await one.arriving).keys()]).toEqual(["a", "b"]);
    expect([...(await two.arriving).keys()]).toEqual(["b", "c"]);
    expect(ask.mock.calls.map(([keys]) => keys)).toEqual([["a", "b"], ["c"]]);
  });

  it("keeps the old entry when a request fails and asks again next time", async () => {
    const { space, clock } = start();
    space.put([["a", "old"]]);
    clock.advance(20 * DAY);
    const ask = vi.fn(async (): Promise<[string, string][]> => {
      throw new Error("offline");
    });
    for (let i = 0; i < 2; i += 1) {
      const { held, arriving } = await space.load(["a"], ask);
      expect(held.get("a")?.value).toBe("old");
      expect((await arriving).size).toBe(0);
    }
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

describe("a request that never answers", () => {
  it("lets its keys go after a while, and still keeps a late answer", async () => {
    const { open, timers } = start();
    const { space } = open({ answerWithin: 60_000 });
    let answer: (given: [string, string][]) => void = () => undefined;
    const silent = vi.fn(() => new Promise<[string, string][]>((resolve) => (answer = resolve)));
    const first = await space.load(["a", "b"], silent);
    const joined = await space.load(["a"], silent);
    expect(silent).toHaveBeenCalledTimes(1);
    await timers.advance(60_000);
    expect([(await first.arriving).size, (await joined.arriving).size]).toEqual([0, 0]);

    const second = await space.load(["a"], () => new Promise(() => undefined));
    answer([["b", "late"]]);
    await vi.waitFor(() => expect(space.get("b")?.value).toBe("late"));
    const third = vi.fn(async () => []);
    await space.load(["a"], third);
    expect(third).not.toHaveBeenCalled();
    await timers.advance(60_000);
    expect((await second.arriving).size).toBe(0);
  });

  it("does not put a late answer over that of a later request", async () => {
    const { open, timers, clock } = start();
    const { space } = open({ answerWithin: 60_000 });
    const asked = clock.now();
    let answer: (given: [string, string][]) => void = () => undefined;
    await space.load(["a", "b"], () => new Promise((resolve) => (answer = resolve)));
    clock.advance(60_000);
    await timers.advance(60_000);
    const { arriving } = await space.load(["a"], async () => [["a", "second"]]);
    await arriving;
    clock.advance(1000);
    answer([
      ["a", "first"],
      ["b", "first"],
    ]);
    await vi.waitFor(() => expect(space.get("b")).toMatchObject({ value: "first", at: asked }));
    expect(space.get("a")?.value).toBe("second");
  });

  it("goes by the order of the requests when the clock went back between them", async () => {
    const { open, timers, clock } = start();
    const { space } = open({ answerWithin: 60_000 });
    let answer: (given: [string, string][]) => void = () => undefined;
    await space.load(["a", "b"], () => new Promise((resolve) => (answer = resolve)));
    await timers.advance(60_000);
    clock.advance(-DAY);
    await (await space.load(["a"], async () => [["a", "second"]])).arriving;
    clock.advance(2 * DAY);
    answer([
      ["a", "first"],
      ["b", "first"],
    ]);
    await vi.waitFor(() => expect(space.get("b")?.value).toBe("first"));
    expect(space.get("a")?.value).toBe("second");
  });

  it("is let go at the end, with every timer", async () => {
    const { cache, space, timers } = start();
    const { arriving } = await space.load(["a"], () => new Promise(() => undefined));
    void cache.clear();
    space.put([["b", "x"]]);
    await cache.end();
    expect(timers.due.size).toBe(0);
    expect((await arriving).size).toBe(0);
  });

  it("leaves no timer behind once answered", async () => {
    const { space, timers } = start();
    const { arriving } = await space.load(["a"], async () => []);
    await arriving;
    expect(timers.due.size).toBe(0);
  });
});

describe("the store's work", () => {
  it("reads a large space in as many reads as pages, once", async () => {
    const world = start();
    world.space.put(many(1500));
    await world.cache.end();
    const { store, calls } = counted(world.store);
    const cache = openCache({ store, clock: world.clock });
    const space = cache.space(tags);
    expect((await space.read(many(1500).map(([key]) => key))).size).toBe(1500);
    expect(calls.read).toBe(16);
    await space.read(["1"]);
    await space.ready();
    expect(calls).toEqual({ read: 16, write: 0, remove: 0 });
  });

  it("writes the changes together, only their pages, a while after the first", async () => {
    const { store, calls } = counted(memoryStore());
    const { space, timers, cache } = start({ store });
    space.put(many(1500));
    await timers.advance(4_999);
    expect(calls.write).toBe(0);
    space.put([["1", "again"]]);
    await timers.advance(1);
    await cache.measure();
    expect(calls.write).toBe(16);
    space.put([["1", "more"]]);
    space.put([["1", "and more"]]);
    await timers.advance(5_000);
    await cache.measure();
    expect(calls.write).toBe(17);
  });

  it("writes a change that comes during a write by the next one", async () => {
    const inner = memoryStore();
    let during: (() => void) | undefined;
    const store: Store = {
      ...inner,
      write: (key, value) => {
        during?.();
        during = undefined;
        return inner.write(key, value);
      },
    };
    const { cache, space, open } = start({ store });
    during = () => space.put([["a", "second"]]);
    space.put([["a", "first"]]);
    await cache.save();
    await cache.end();
    expect((await open().space.read(["a"])).get("a")?.value).toBe("second");
  });
});

describe("the ceiling", () => {
  it("lets the least recently used go first, and reading writes nothing", async () => {
    const world = start();
    for (const [key, value] of many(10)) {
      world.space.put([[key, value]]);
      world.clock.advance(1000);
    }
    await world.cache.end();
    const { store, calls } = counted(world.store);
    const open = (maxBytes: number) => {
      const cache = openCache({ store, clock: world.clock, schedule: () => () => undefined });
      return { cache, space: cache.space({ ...tags, maxBytes }) };
    };
    const { cache, space } = open(100);
    await space.read(["0", "1"]);
    await cache.save();
    expect(calls.write + calls.remove).toBe(0);
    await cache.expire();
    await cache.end();
    const left = await open(100).space.read(many(10).map(([key]) => key));
    expect([...left.keys()]).toEqual(["0", "1", "8", "9"]);
  });

  it("keeps the rest when one entry alone is over it", async () => {
    const { open } = start();
    const { cache, space } = open({ maxBytes: 200 });
    space.put([
      ["a", "x"],
      ["b", "x".repeat(300)],
    ]);
    await cache.save();
    expect([space.get("a")?.value, space.get("b")]).toEqual(["x", undefined]);
  });
});

describe("what does not read", () => {
  it.each([
    ["nothing", null],
    ["a text", "{"],
    ["another shape", { version: 1, entries: { a: 1 } }],
    ["another version", { version: 2, entries: [["a", 1, "x"]] }],
    ["damaged entries", { version: 1, entries: [null, ["a"], ["a", "1", "x"], ["a", 1, 5]] }],
  ])("takes a page holding %s as empty and writes over it", async (_, page) => {
    const { space, cache, store, open } = start();
    await store.write(await pageWith("a"), page);
    expect((await space.read(["a"])).size).toBe(0);
    space.put([["a", "x"]]);
    await cache.end();
    expect((await open().space.read(["a"])).get("a")?.value).toBe("x");
  });

  it("starts empty at a new version and leaves nothing of the old one", async () => {
    const { space, cache, open, store } = start();
    space.put(many(200));
    await cache.end();
    const before = unwrap(await store.measure());
    const next = open({ version: 2 });
    expect((await next.space.read(["1"])).size).toBe(0);
    await next.cache.expire();
    expect(Object.keys(before)).toHaveLength(16);
    expect(await pagesOf(store)).toEqual([]);
  });

  it("counts an entry whose validator throws as absent", async () => {
    const { space, cache, open } = start();
    space.put([["a", "x"]]);
    await cache.end();
    const validate = (value: unknown): value is string => {
      throw new Error(String(value));
    };
    expect((await open({ validate }).space.read(["a"])).size).toBe(0);
  });

  it("loses one page to a damaged file, not the space", async () => {
    const backend = memoryBackend();
    const store = fileStore(backend.call, "cache");
    const { space, cache, open } = start({ store });
    space.put(many(200));
    await cache.end();
    backend.damage("cache", await pageWith("a"));
    const next = open();
    const found = await next.space.read(many(200).map(([key]) => key));
    expect(found.size).toBeGreaterThan(150);
    expect(found.size).toBeLessThan(200);
    next.space.put([["a", "x"]]);
    expect(await next.cache.end()).toMatchObject({ ok: true });
    expect((await open().space.read(["a"])).size).toBe(1);
  });
});

describe("a store that fails", () => {
  const failure = (outcome: Outcome<unknown>) => (outcome.ok ? "ok" : outcome.code);

  it("keeps entries in memory without room and writes them once there is", async () => {
    const faults = faultyStore(memoryStore());
    const { space, cache, open } = start({ store: faults.store });
    space.put([["a", "old"]]);
    await cache.save();
    faults.failWrites("no-space");
    space.put([["a", "new"]]);
    expect(failure(await cache.save())).toBe("no-space");
    expect(space.get("a")?.value).toBe("new");
    expect((await open().space.read(["a"])).get("a")?.value).toBe("old");
    faults.heal();
    expect(failure(await cache.end())).toBe("ok");
    expect((await open().space.read(["a"])).get("a")?.value).toBe("new");
  });

  it("answers with nothing while away, and loses nothing it held", async () => {
    const faults = faultyStore(memoryStore());
    const first = start({ store: faults.store });
    first.space.put(many(50));
    await first.cache.end();
    faults.goAway();
    const { space, cache } = first.open();
    expect((await space.read(["1"])).size).toBe(0);
    space.put([["1", "asked"]]);
    const calls = [cache.save(), cache.measure(), cache.clear("other"), cache.expire()];
    expect((await Promise.all(calls)).map(failure)).toEqual(Array(4).fill("unavailable"));
    faults.heal();
    await cache.end();
    const found = await first.open().space.read(many(50).map(([key]) => key));
    expect(found.size).toBe(50);
    expect(found.get("1")?.value).toBe("asked");
  });
});

describe("a store that fails for some keys", () => {
  /** A store whose reads or writes of some keys fail while the test says so. */
  function failing(inner: Store) {
    const bad = { read: new Set<string>(), write: new Set<string>() };
    const no = async () => ({ ok: false, code: "no-space", params: {} }) as const;
    const store: Store = {
      ...inner,
      read: (key) => (bad.read.has(key) ? no() : inner.read(key)),
      write: (key, value) => (bad.write.has(key) ? no() : inner.write(key, value)),
    };
    return { store, bad };
  }

  it("reads at the next call what it could not at the first", async () => {
    const { store, bad } = failing(memoryStore());
    const first = start({ store });
    first.space.put(many(200));
    await first.cache.end();
    const keys = many(200).map(([key]) => key);
    bad.read = new Set(await pagesOf(store));
    const { space } = first.open();
    await space.ready();
    expect((await space.read(keys)).size).toBe(0);
    space.put([["0", "newer"]]);
    bad.read = new Set([await pageWith("1")]);
    const some = (await space.read(keys)).size;
    expect(some).toBeGreaterThan(150);
    expect(some).toBeLessThan(200);
    bad.read.clear();
    const ask = vi.fn(async () => []);
    const { held } = await space.load(keys, ask);
    expect([held.size, held.get("0")?.value, held.get("1")?.value]).toEqual([
      200,
      "newer",
      "tag 1",
    ]);
    expect(ask).not.toHaveBeenCalled();
  });

  it("writes every other page at the end and answers the failure, wherever the bad one is", async () => {
    const full = start();
    full.space.put(many(200));
    await full.cache.save();
    const pages = await pagesOf(full.store);
    expect(pages).toHaveLength(16);
    for (const page of pages) {
      const { store, bad } = failing(memoryStore());
      bad.write.add(page);
      const { cache, space } = start({ store });
      space.put(many(200));
      expect(await cache.end()).toMatchObject({ ok: false, code: "no-space" });
      expect(await pagesOf(store)).toEqual(pages.filter((other) => other !== page));
    }
  });
});

describe("measuring and clearing", () => {
  async function shared() {
    const store = keyValueStore(memoryKeyValue(), "app");
    const { data } = await opened({ store });
    await data.writeDocument(settings, { theme: "dark" });
    const world = start({ store });
    const old = world.cache.space({ ...tags, name: "dropped" });
    old.put([["a", "x"]]);
    world.space.put(many(100));
    await world.cache.end();
    return { ...world, ...world.open(), data };
  }

  it("answers the bytes by space, one no longer declared included", async () => {
    const { cache, store } = await shared();
    const { total, spaces } = unwrap(await cache.measure());
    expect(Object.keys(spaces).sort()).toEqual(["dropped", "tags"]);
    expect(total).toBe((spaces.tags ?? 0) + (spaces.dropped ?? 0));
    const sizes = unwrap(await store.measure());
    expect(total).toBe(Object.values(sizes).reduce((a, b) => a + b, 0) - (sizes.settings ?? 0));
  });

  it("clears one space, then all of them, and no dataset", async () => {
    const { cache, space, store, data } = await shared();
    await space.ready();
    await cache.clear("dropped");
    expect(space.get("1")?.value).toBe("tag 1");
    expect(Object.keys(unwrap(await cache.measure()).spaces)).toEqual(["tags"]);
    await cache.clear();
    expect(space.get("1")).toBeUndefined();
    expect(await pagesOf(store)).toEqual(["settings"]);
    expect(unwrap(await data.readDocument(settings))?.value).toEqual({ theme: "dark" });
    space.put([["1", "after"]]);
    expect(unwrap(await cache.measure()).total).toBeGreaterThan(0);
  });

  it("keeps what is put after the call, in memory and in the store", async () => {
    const { store, cache, space, open } = start();
    space.put(many(200));
    const saving = cache.save();
    const clearing = cache.clear();
    expect(space.get("1")).toBeUndefined();
    space.put([["1", "after"]]);
    await Promise.all([saving, clearing]);
    expect(space.get("1")?.value).toBe("after");
    await cache.end();
    expect(await pagesOf(store)).toHaveLength(1);
    const found = await open().space.read(many(200).map(([key]) => key));
    expect(values(found)).toEqual({ 1: "after" });
  });

  it("does not bring back what was being read when it was called", async () => {
    const world = start();
    world.space.put(many(50));
    await world.cache.end();
    const { cache, space } = world.open();
    const reading = space.read(["1"]);
    await Promise.resolve();
    const clearing = cache.clear("tags");
    expect((await reading).size).toBe(0);
    await clearing;
    expect((await space.read(["1"])).size).toBe(0);
    expect(await pagesOf(world.store)).toEqual([]);
  });

  it("removes a page a store without a list of its own lost track of", async () => {
    const port = memoryKeyValue();
    const { space, cache, open } = start({ store: keyValueStore(port, "app") });
    space.put([["a", "x"]]);
    await cache.end();
    port.remove("app/");
    const next = start({ store: keyValueStore(port, "app") });
    expect(await next.cache.clear()).toMatchObject({ ok: true });
    expect(port.keys().filter((key) => key.includes("_cache"))).toEqual([]);
    expect((await open().space.read(["a"])).size).toBe(0);
  });

  it("measures a space of any name", async () => {
    const { cache } = start();
    for (const name of ["constructor", "__proto__"]) {
      cache.space({ ...tags, name }).put([["a", "x"]]);
    }
    const { spaces } = unwrap(await cache.measure());
    expect(Object.entries(spaces).map(([name, bytes]) => [name, bytes > 0])).toEqual([
      ["constructor", true],
      ["__proto__", true],
    ]);
  });

  it("expires the spaces no longer declared", async () => {
    const { cache } = await shared();
    await cache.expire();
    expect(Object.keys(unwrap(await cache.measure()).spaces)).toEqual(["tags"]);
  });

  it("stays out of captures, resets and what is registered", async () => {
    const { data, cache } = await shared();
    const { entries } = unwrap(await data.capture({ all: true }));
    expect(JSON.stringify(entries)).not.toContain("tag 1");
    const before = unwrap(await cache.measure()).total;
    await data.reset();
    expect(unwrap(await cache.measure()).total).toBe(before);
  });
});

describe("a cache that ended", () => {
  it("gives, keeps and asks nothing", async () => {
    const { cache, space, store } = start();
    space.put([["a", "x"]]);
    const ending = cache.end();
    space.put([["b", "late"]]);
    await ending;
    const pages = await pagesOf(store);
    const ask = vi.fn(async () => [["a", "y"]] as const);
    const { held, arriving } = await space.load(["a"], ask);
    expect([held.size, (await arriving).size, space.get("a")]).toEqual([0, 0, undefined]);
    expect(ask).not.toHaveBeenCalled();
    expect(pages).toHaveLength(1);
  });
});

describe("mistakes in the calling code", () => {
  it.each([
    [{ name: "a:b" }, "invalid-key"],
    [{ name: "tags" }, "duplicate-dataset"],
    [{ version: 0 }, "bad-value"],
    [{ version: 1.5 }, "bad-value"],
    [{ freshFor: 0 }, "bad-value"],
    [{ keptFor: Number.NaN }, "bad-value"],
    [{ maxBytes: -1 }, "bad-value"],
    [{ answerWithin: Number.POSITIVE_INFINITY }, "bad-value"],
  ])("refuses a space with %j", (wrong, code) => {
    const { cache } = start();
    expect(() => cache.space({ ...tags, name: "other", ...wrong })).toThrow(code);
  });

  it("takes an option given as undefined as left out", async () => {
    const { open, clock } = start();
    const { space } = open({ keptFor: undefined, maxBytes: undefined, answerWithin: undefined });
    space.put([["a", "x"]]);
    clock.advance(9999 * DAY);
    expect(space.get("a")?.value).toBe("x");
  });

  it("refuses a bad delay, and writes by the system's timer without one", async () => {
    const store = memoryStore();
    for (const delay of [-1, Number.POSITIVE_INFINITY]) {
      expect(() => openCache({ store, delay })).toThrow("bad-value");
    }
    const space = openCache({ store, delay: 0 }).space(tags);
    space.put([["a", "x"]]);
    await vi.waitFor(async () => expect(await pagesOf(store)).toHaveLength(1));
  });
});
