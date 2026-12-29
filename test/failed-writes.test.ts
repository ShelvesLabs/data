import { describe, expect, it } from "vitest";
import { recordWriter } from "../src/history/index";
import {
  type Data,
  type Dataset,
  type KeyValuePort,
  keyValueStore,
  openData,
  type Outcome,
} from "../src/index";
import { manualClock } from "../src/testing/index";
import { dataset, type Settings, unwrap } from "./helpers";
import { count, here, plays, wrote } from "./history-helpers";

const parts = dataset<Settings>({ id: "parts" });
const long = "x".repeat(60);

type Texts = Map<string, string>;

/** A port over texts the test holds, with a limit on their size and failures by change. */
function limitedPort(texts: Texts, lists: boolean) {
  const limits = {
    room: Number.POSITIVE_INFINITY,
    fails: (_change: number): boolean => false,
    after: () => {},
  };
  let changes = 0;
  const refuse = (next: Texts) => {
    changes += 1;
    if (sizeOf(next) > limits.room || limits.fails(changes))
      throw Object.assign(new Error("full"), { code: "no-space" });
  };
  const change = (next: Texts, apply: () => void) => {
    refuse(next);
    apply();
    limits.after();
  };
  const port: KeyValuePort = {
    kind: "persistent",
    read: (key) => {
      const text = texts.get(key);
      return text === undefined ? undefined : JSON.parse(text);
    },
    write: (key, value) => {
      const text = JSON.stringify(value);
      change(new Map(texts).set(key, text), () => texts.set(key, text));
    },
    remove: (key) => change(new Map(), () => texts.delete(key)),
    ...(lists && { list: () => [...texts.keys()] }),
  };
  const from = (fails: (change: number) => boolean) => {
    changes = 0;
    limits.fails = fails;
  };
  return { port, limits, from, changes: () => changes };
}

const sizeOf = (texts: Texts) =>
  [...texts].reduce((sum, [key, text]) => sum + key.length + text.length, 0);

async function openedOver(port: KeyValuePort) {
  const store = keyValueStore(port, "app");
  const { data } = await openData({ product: "app", store, clock: manualClock({ at: 1 }) });
  data.registerDataset(parts);
  data.registerDataset(plays as Dataset);
  return data;
}

async function themes(data: Data) {
  const ids = unwrap(await data.listDocuments(parts));
  const reads = ids.map(async (id) => [id, unwrap(await data.readDocument(parts, { id }))]);
  const found = (await Promise.all(reads)) as [string, { value: Settings } | undefined][];
  return Object.fromEntries(found.map(([id, document]) => [id, document?.value.theme]));
}

const OLD = { grows: "a", shrinks: long, goes: long };
const NEW = { grows: long, shrinks: "a", comes: "b" };

async function seeded(lists: boolean) {
  const texts: Texts = new Map();
  const place = limitedPort(texts, lists);
  const data = await openedOver(place.port);
  for (const [id, theme] of Object.entries(OLD)) await data.writeDocument(parts, { theme }, { id });
  return { ...place, texts, data };
}

const change = (data: Data) =>
  data.transaction((t) => {
    for (const [id, theme] of Object.entries(NEW)) t.write(parts, { theme }, { id });
    t.remove(parts, { id: "goes" });
  });

const expected = (outcome: Outcome) => (outcome.ok ? NEW : OLD);

const reopened = (texts: Texts, lists: boolean, room = Number.POSITIVE_INFINITY) => {
  const place = limitedPort(texts, lists);
  place.limits.room = room;
  return openedOver(place.port);
};

describe.each([
  ["lists its keys", true],
  ["only reads, writes and removes", false],
])("a transaction over a port that %s", (_, lists) => {
  it("reads whole, whatever room is left", async () => {
    const outcomes = new Set<boolean>();
    for (let free = 0; free <= 2000; free += 5) {
      const { data, limits, texts } = await seeded(lists);
      limits.room = sizeOf(texts) + free;
      const outcome = await change(data);
      outcomes.add(outcome.ok);
      expect(await themes(data), `${free} free`).toEqual(expected(outcome));
      const again = await reopened(texts, lists, limits.room);
      expect(await themes(again), `${free} free, opened again`).toEqual(expected(outcome));
      expect([...texts.keys()].filter((key) => key.includes("/_"))).toEqual([]);
    }
    expect([...outcomes]).toEqual([false, true]);
  });

  it.each([
    ["one change fails", (at: number) => (change: number) => change === at],
    ["two changes in a row fail", (at: number) => (n: number) => n === at || n === at + 1],
    ["every change from one on fails", (at: number) => (change: number) => change >= at],
  ])("reads whole when %s", async (_, failing) => {
    let at = 0;
    for (let reached = true; reached; ) {
      at += 1;
      const { data, from, changes, texts } = await seeded(lists);
      from(failing(at));
      const outcome = await change(data);
      reached = changes() >= at;
      expect(await themes(data), `change ${at}`).toEqual(expected(outcome));
      from(() => false);
      expect(await themes(data), `change ${at}, then none`).toEqual(expected(outcome));
      expect(await themes(await reopened(texts, lists))).toEqual(expected(outcome));
      await data.writeDocument(parts, { theme: "later" }, { id: "later" });
      const later = { ...expected(outcome), later: "later" };
      expect(await themes(await reopened(texts, lists)), `change ${at}, later`).toEqual(later);
    }
    expect(at).toBeGreaterThan(10);
  });

  it.each([
    ["any change", () => false],
    ["any change of a commit being undone", (n: number) => n === 9],
  ])("reads whole after a stop at %s", async (_, fails) => {
    const { data, texts, limits, from } = await seeded(lists);
    const stops: Texts[] = [];
    limits.after = () => stops.push(new Map(texts));
    from(fails);
    await change(data);
    expect(stops.length).toBeGreaterThan(10);
    const reads = stops.flatMap((stop) =>
      [0, sizeOf(stop), Number.POSITIVE_INFINITY].map(async (room) =>
        themes(await reopened(new Map(stop), lists, room)),
      ),
    );
    for (const read of await Promise.all(reads)) expect([OLD, NEW]).toContainEqual(read);
  });
});

describe("over a store that stays full", () => {
  async function stuck() {
    const place = await seeded(true);
    place.from((change) => change >= 8);
    expect(await change(place.data)).toMatchObject({ code: "no-space" });
    return place;
  }

  it("answers the failure to writes and measures what it reads", async () => {
    const { data, from } = await stuck();
    const write = await data.writeDocument(parts, { theme: "b" }, { id: "grows" });
    expect(write).toMatchObject({ code: "no-space" });
    expect((await data.removeDocument(parts, { id: "grows" })).ok).toBe(false);
    expect((await change(data)).ok).toBe(false);
    expect(await themes(data)).toEqual(OLD);
    expect(data.store.writable()).toBe(false);
    const keys = unwrap(await data.store.list());
    expect(keys).toEqual(["parts:goes", "parts:grows", "parts:shrinks"]);
    const stored = unwrap(await data.measure()).datasets.parts;
    from(() => false);
    expect(await themes(data)).toEqual(OLD);
    expect(unwrap(await data.measure()).datasets.parts).toEqual(stored);
    expect((await change(data)).ok).toBe(true);
    expect(await themes(data)).toEqual(NEW);
  });

  it("lists every history account through a removal that did not land", async () => {
    const { data, from } = await seeded(true);
    for (const account of ["one", "two"]) {
      const w = recordWriter(data, plays, { origin: here, account: () => account });
      unwrap(w.record(count("launches", "2026-03-10")));
      unwrap(await w.flush());
    }
    from((change) => change >= 3);
    await data.transaction((t) => {
      for (const account of ["one", "two"]) t.remove(plays, { account, id: "2026-03" });
    });
    const keys = unwrap(await data.store.list()).filter((key) => key.startsWith("plays:"));
    expect(keys).toEqual(["plays:one:2026-03", "plays:two:2026-03"]);
  });
});

const first = [count("launches", "2026-03-10", 1), count("time", "2026-03-10", 40, "g2")];
const second = [count("launches", "2026-03-10", 3), count("launches", "2026-04-02", 1, "g3")];

const appended = (data: Data) =>
  data.transaction((t) =>
    t.update(parts, (now) => ({ theme: `${now?.theme ?? ""}+${long}` }), { id: "grows" }),
  );

/** Everything the port holds but its list of keys, whose order follows the writes. */
const kept = (texts: Texts) => [...texts].filter(([key]) => key !== "app/").sort();

type Limit = (place: Awaited<ReturnType<typeof seeded>>) => void;

/** What is kept after a history write and an update made under a limit, tried again under it, then
 *  without it until both land. */
async function retried(lists: boolean, limit: Limit) {
  const place = await seeded(lists);
  const w = recordWriter(place.data, plays, { origin: here, clock: manualClock({ at: 1 }) });
  await wrote(w, first);
  for (const entry of second) unwrap(w.record(entry));
  limit(place);
  const failed = [!(await w.flush()).ok, !(await appended(place.data)).ok];
  await w.flush();
  if (failed[1]) failed[1] = !(await appended(place.data)).ok;
  place.limits.room = Number.POSITIVE_INFINITY;
  place.limits.fails = () => false;
  unwrap(await w.flush());
  if (failed[1]) unwrap(await appended(place.data));
  // Opening again clears what a write that landed could not.
  await openedOver(place.port);
  return { failed: failed.some(Boolean), kept: kept(place.texts) };
}

const failing: [string, (at: number) => Limit][] = [
  ["a store with little room", (at) => (p) => (p.limits.room = sizeOf(p.texts) + at * 7)],
  ["one failed change", (at) => (p) => p.from((change) => change === at)],
  ["every change failing from one on", (at) => (p) => p.from((change) => change >= at)],
];

describe.each([
  ["lists its keys", true],
  ["only reads, writes and removes", false],
])("a write tried again over a port that %s", (_, lists) => {
  it.each(failing)("leaves what one that never failed leaves, after %s", async (_, limited) => {
    const whole = await retried(lists, () => {});
    expect(whole.failed).toBe(false);
    const failures: boolean[] = [];
    for (let at = 1; at <= 240; at++) {
      const again = await retried(lists, limited(at));
      failures.push(again.failed);
      expect(again.kept, `${at}`).toEqual(whole.kept);
    }
    expect(failures).toContain(true);
    expect(failures.at(-1)).toBe(false);
  });
});

describe("restore points over a store whose changes fail", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("all read when a removal stops at change %i", async (at) => {
    const { data, from, texts } = await seeded(true);
    for (let n = 0; n < 2; n++) unwrap(await data.snapshots.create("manual"));
    const [first] = unwrap(await data.snapshots.list());
    from((change) => change >= at);
    await data.snapshots.remove(first?.id ?? "");
    from(() => false);
    await change(data);
    const later = await reopened(texts, true);
    const listed = unwrap(await later.snapshots.list());
    const reads = await Promise.all(listed.map(({ id }) => later.snapshots.documents(id, parts)));
    expect(reads.map((read) => read.ok)).toEqual(listed.map(() => true));
    expect(await themes(later)).toEqual(NEW);
  });
});
