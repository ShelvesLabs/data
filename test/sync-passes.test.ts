import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CopyRead,
  type CopyTransport,
  type Entry,
  type Fields,
  mergeEntries,
  mergeFields,
  mergeTombstones,
  sameValue,
  sharedCopy,
  syncPasses,
  type SyncPassesOptions,
  type Tombstones,
} from "../src/sync/index";
import { manualClock, memoryCopyTransport } from "../src/testing/index";
import { manualTimers } from "./helpers";

type Still = () => boolean;

function opened(options: Partial<SyncPassesOptions> = {}) {
  const timers = manualTimers();
  const began: number[] = [];
  const errors: unknown[] = [];
  const passes = syncPasses({
    pass: async () => void began.push(timers.now()),
    allowed: () => true,
    wait: 4_000,
    period: 60_000,
    onError: (error) => void errors.push(error),
    schedule: timers.schedule,
    ...options,
  });
  return { passes, timers, began, errors };
}

/** Passes that stay open until the test ends them, oldest first. */
function heldPasses(options: Partial<SyncPassesOptions> = {}) {
  const stills: Still[] = [];
  const ends: (() => void)[] = [];
  const pass = (still: Still) => {
    stills.push(still);
    return new Promise<void>((resolve) => void ends.push(resolve));
  };
  return { ...opened({ pass, ...options }), stills, end: () => ends.shift()?.() };
}

const begun = () => new Promise((resolve) => setImmediate(resolve));

/** How many passes ran at once at most, for passes whose own code requests more of them. */
function counted(options: (request: () => void) => Partial<SyncPassesOptions>) {
  const seen = { now: 0, most: 0, passes: 0 };
  let left = 3;
  const request = () => {
    left -= 1;
    if (left >= 0) void passes.request();
  };
  const { pass, ...rest } = options(request);
  const { passes } = opened({
    pass: async (still) => {
      seen.now += 1;
      seen.passes += 1;
      seen.most = Math.max(seen.most, seen.now);
      await pass?.(still);
      await begun();
      seen.now -= 1;
    },
    ...rest,
  });
  return { passes, seen };
}

describe("a request made by the consumer's own functions", () => {
  it.each<[string, (request: () => void) => Partial<SyncPassesOptions>]>([
    ["pass, before it waits for anything", (request) => ({ pass: async () => request() })],
    ["allowed", (request) => ({ allowed: () => request() === undefined })],
    ["scope", (request) => ({ scope: () => String(request()) })],
  ])("is joined when it comes from %s", async (_, options) => {
    const { passes, seen } = counted(options);
    void passes.request();
    for (let turn = 0; turn < 12; turn += 1) await begun();
    expect(seen.most).toBe(1);
    expect(seen.now).toBe(0);
    expect(seen.passes).toBeGreaterThan(1);
  });
});

describe("the triggers", () => {
  it("run a pass at once, after a quiet wait and at each period", async () => {
    const { passes, timers, began } = opened();
    passes.start();
    passes.start();
    expect(began).toEqual([]);
    passes.changed();
    await timers.advance(1_000);
    passes.changed();
    await timers.advance(9_000);
    await passes.request();
    await timers.advance(110_000);
    expect(began).toEqual([5_000, 10_000, 60_000, 120_000]);
  });

  it("that come during a pass make a single one after it", async () => {
    const { passes, timers, stills, end } = heldPasses();
    passes.start();
    const first = passes.request();
    const joined = [passes.request(), passes.request()];
    passes.changed();
    await timers.advance(60_000);
    expect(stills).toHaveLength(1);
    end();
    await first;
    await vi.waitFor(() => expect(stills).toHaveLength(2));
    const later = passes.request();
    end();
    await Promise.all(joined);
    await vi.waitFor(() => expect(stills).toHaveLength(3));
    end();
    await later;
    expect(stills).toHaveLength(3);
  });

  it("that come between a pass and the joined one start no other", async () => {
    const { passes, stills, end } = heldPasses();
    const first = passes.request();
    await begun();
    const between = first.then(() => passes.request());
    const joined = passes.request();
    end();
    await first;
    await begun();
    expect(stills).toHaveLength(2);
    end();
    await Promise.all([joined, between]);
    await begun();
    expect(stills).toHaveLength(2);
  });

  it.each([
    ["wait", -1],
    ["wait", Number.NaN],
    ["period", 0],
    ["period", Number.POSITIVE_INFINITY],
  ])("refuse a %s of %d", (limit, delay) => {
    expect(() => opened({ [limit]: delay })).toThrow(
      expect.objectContaining({ code: "bad-value", params: { limit } }),
    );
  });
});

describe("the owner of a pass", () => {
  it.each([
    ["it is not allowed", { allowed: () => false }],
    ["its scope is not settled", { scope: () => undefined }],
  ])("sees none begin while %s", async (_, options) => {
    const { passes, timers, began } = opened(options);
    passes.changed();
    await passes.request();
    await timers.advance(10_000);
    expect(began).toEqual([]);
  });

  it("waits for a new trigger once a pass is allowed again", async () => {
    let allowed = false;
    const { passes, timers, began } = opened({ allowed: () => allowed });
    await passes.request();
    allowed = true;
    await timers.advance(10_000);
    expect(began).toEqual([]);
    await passes.request();
    expect(began).toEqual([10_000]);
  });

  it("stops one when the scope changes or the permission ends", async () => {
    let account = 1;
    let allowed = true;
    const { passes, stills, end } = heldPasses({ scope: () => account, allowed: () => allowed });
    const first = passes.request();
    await begun();
    expect(stills[0]?.()).toBe(true);
    account = 2;
    expect(stills[0]?.()).toBe(false);
    end();
    await first;
    const second = passes.request();
    await begun();
    expect(stills[1]?.()).toBe(true);
    allowed = false;
    expect(stills[1]?.()).toBe(false);
    end();
    await second;
  });
});

describe("a stop", () => {
  it("leaves no timer, no joined pass and nothing to go on", async () => {
    const { passes, timers, stills, end } = heldPasses();
    passes.start();
    const asked = [passes.request(), passes.request()];
    passes.changed();
    await begun();
    passes.stop();
    passes.stop();
    expect(stills[0]?.()).toBe(false);
    expect(timers.due.size).toBe(0);
    end();
    await Promise.all(asked);
    passes.start();
    passes.changed();
    await passes.request();
    expect(timers.due.size).toBe(0);
    expect(stills).toHaveLength(1);
  });

  it("comes before the start too", () => {
    const { passes, timers } = opened();
    passes.stop();
    passes.start();
    expect(timers.due.size).toBe(0);
  });

  it("from inside a periodic pass leaves no timer", async () => {
    const { passes, timers } = opened({ pass: async () => passes.stop() });
    passes.start();
    await timers.advance(60_000);
    expect(timers.due.size).toBe(0);
  });
});

describe("a pass that fails", () => {
  it("is told once, and the joined one and the next run", async () => {
    const seen: number[] = [];
    const { passes, errors } = opened({
      pass: async () => {
        seen.push(seen.length);
        await Promise.resolve();
        if (seen.length === 1) throw new Error("no luck");
      },
    });
    await Promise.all([passes.request(), passes.request()]);
    expect(errors).toEqual([new Error("no luck")]);
    await passes.request();
    expect(seen).toEqual([0, 1, 2]);
  });

  it("holds up no other when its throw is not a promise's, or the error is not taken", async () => {
    let tries = 0;
    const { passes } = opened({
      pass: () => {
        tries += 1;
        throw new Error("no luck");
      },
      onError: (error) => {
        throw error;
      },
    });
    const asked = [passes.request(), passes.request()];
    await expect(asked[0]).rejects.toThrow("no luck");
    await expect(asked[1]).rejects.toThrow("no luck");
    await expect(passes.request()).rejects.toThrow("no luck");
    expect(tries).toBe(3);
  });
});

describe("the system's timer", () => {
  afterEach(() => vi.useRealTimers());

  it("times the passes when no schedule is given", async () => {
    vi.useFakeTimers();
    const pass = vi.fn(() => Promise.resolve());
    const { passes } = opened({ pass, schedule: undefined });
    passes.start();
    passes.changed();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pass).toHaveBeenCalledTimes(2);
    passes.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});

interface Item extends Entry {
  readonly title: string;
}

interface Shared {
  readonly items: readonly Item[];
  readonly removed: Tombstones;
  readonly options: Fields;
}

const NONE: Shared = { items: [], removed: {}, options: { values: {} } };

function mergeShared(a: Shared, b: Shared): Shared {
  const tombstones = mergeTombstones(a.removed, b.removed);
  const items = mergeEntries(a.items, b.items, { tombstones });
  return { items, removed: tombstones, options: mergeFields(a.options, b.options) };
}

const sameText = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** One device of a consumer: its own state, merged with the copy in every pass. */
function device(transport: CopyTransport, start: Partial<Shared>, same = sameText) {
  let own: Shared = { ...NONE, ...start };
  const told: string[] = [];
  const copy = sharedCopy<Shared>({
    transport,
    key: "list",
    ceiling: 1_000,
    clock: manualClock({ at: 100 }),
  });
  const holds = (theirs: CopyRead<Shared>) => theirs.ok && same(theirs.value.value, own);
  const send = async () => {
    const fitted = await copy.fit(own);
    const written = fitted.ok ? await copy.write(fitted.value) : fitted;
    if (!written.ok) told.push(written.code);
  };
  const { passes, errors } = opened({
    pass: async () => {
      const theirs = await copy.read();
      if (theirs.ok) own = mergeShared(own, theirs.value.value);
      if (!holds(theirs)) await send();
    },
  });
  return { passes, errors, told, own: () => own, titles: () => own.items.map((i) => i.title) };
}

describe("two devices over one copy", () => {
  const rye = { id: "rye", title: "Rye", updatedAt: 1 };
  const tea = { id: "tea", title: "Tea", updatedAt: 1 };

  it("end with both changes when each read before the other wrote", async () => {
    const transport = memoryCopyTransport();
    const release = transport.hold("write");
    const [a, b] = [device(transport, { items: [rye] }), device(transport, { items: [tea] })];
    const first = [a.passes.request(), b.passes.request()];
    await vi.waitFor(() => expect(transport.calls.filter((c) => c === "write")).toHaveLength(2));
    release();
    await Promise.all(first);
    for (const each of [a, b, a, b]) await each.passes.request();
    expect(a.titles()).toEqual(["Rye", "Tea"]);
    expect(b.own()).toEqual(a.own());
    const settled = transport.calls.length;
    await a.passes.request();
    await b.passes.request();
    expect(transport.calls.slice(settled)).toEqual(["read", "read"]);
  });

  it.each([
    ["the text", sameText],
    ["the value", sameValue],
  ])("write no more once they agree, comparing %s", async (_, same) => {
    const transport = memoryCopyTransport();
    const turned: Item = JSON.parse('{"updatedAt":1,"title":"Rye","id":"rye"}');
    const a = { items: [rye], removed: { oat: 2 }, options: { values: { size: 1 } } };
    const b = { items: [turned], removed: { jam: 1 }, options: { values: { font: "serif" } } };
    const devices = [device(transport, a, same), device(transport, b, same)];
    const round = async () => {
      for (const each of devices) await each.passes.request();
    };
    await round();
    await round();
    const settled = transport.calls.length;
    for (let again = 0; again < 5; again += 1) await round();
    expect(transport.calls.slice(settled)).not.toContain("write");
    expect(devices[0]?.own()).toEqual(devices[1]?.own());
  });

  it("leave a copy neither can read, say so, and go on once it reads", async () => {
    const transport = memoryCopyTransport();
    const a = device(transport, { items: [rye] });
    transport.texts.set("list", "a newer form");
    await a.passes.request();
    await a.passes.request();
    expect(transport.texts.get("list")).toBe("a newer form");
    expect(a.told).toEqual(["unreadable", "unreadable"]);
    transport.texts.set("list", JSON.stringify({ at: 5, value: { ...NONE, items: [tea] } }));
    await a.passes.request();
    expect(a.titles()).toEqual(["Rye", "Tea"]);
    expect(transport.texts.get("list")).toContain("Rye");
    expect(a.errors).toEqual([]);
  });
});
