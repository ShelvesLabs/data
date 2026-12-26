// Three devices and two accounts, each account with one text in the place. A device may change
// account whenever it waits for the place, and its passes request more passes.
import { expect, it } from "vitest";
import {
  type CopyTransport,
  type Entry,
  type Fields,
  mergeEntries,
  mergeFields,
  mergeTombstones,
  sharedCopy,
  syncPasses,
  type Tombstones,
} from "../src/sync/index";
import { draws, manualTimers } from "./helpers";

type Account = "x" | "y";

interface Shared {
  readonly items: readonly Entry[];
  readonly removed: Tombstones;
  readonly options: Fields;
}

interface World {
  readonly texts: Map<Account, string>;
  readonly errors: unknown[];
  /** One in so many, while the devices still change. */
  readonly chance: (of: number) => boolean;
  readonly below: (limit: number) => number;
  writes: number;
  /** Texts written to the account of another owner. */
  astray: number;
  /** The most passes one device had at once. */
  most: number;
}

const later = () => new Promise((resolve) => setImmediate(resolve));
const other = (account: Account): Account => (account === "x" ? "y" : "x");
const owner = (account: Account) => `owner-${account}`;

const startOf = (account: Account): Shared => ({
  items: [],
  removed: {},
  options: { values: { [owner(account)]: 1 } },
});

function merged(a: Shared, b: Shared): Shared {
  const removed = mergeTombstones(a.removed, b.removed);
  const items = mergeEntries(a.items, b.items, { tombstones: removed });
  return { items, removed, options: mergeFields(a.options, b.options) };
}

function changeBy(name: string, { below }: World): Shared {
  const clock = () =>
    [below(9), below(9), Number.NaN, Number.POSITIVE_INFINITY, "7"][below(5)] as number;
  const id = () => `id-${below(4)}`;
  const [first, updatedAt] = [id(), clock()];
  const item = below(2) ? { id: first, tag: 1, updatedAt } : { updatedAt, tag: 1, id: first };
  return {
    items: [item],
    removed: { [id()]: clock() },
    options: { values: { [id()]: name }, clocks: { [id()]: clock() } },
  };
}

function device(world: World, name: string) {
  const own = { x: startOf("x"), y: startOf("y") };
  let account: Account = "x";
  let running = 0;

  const waited = async () => {
    account = world.chance(4) ? other(account) : account;
    await later();
  };
  const transport: CopyTransport = {
    read: async () => {
      const text = world.texts.get(account);
      await waited();
      return text;
    },
    write: async (_, text) => {
      world.writes += 1;
      world.astray += text.includes(owner(account)) ? 0 : 1;
      world.texts.set(account, text);
      await waited();
    },
  };
  const copy = sharedCopy<Shared>({ transport, key: "list", ceiling: 100_000 });

  async function send(still: () => boolean) {
    const fitted = await copy.fit(own[account]);
    if (fitted.ok && still()) await copy.write(fitted.value);
  }

  /** Merges the copy into the device's own; says whether both hold the same text then. */
  async function received(still: () => boolean) {
    const theirs = await copy.read();
    if (!theirs.ok || !still()) return false;
    own[account] = merged(own[account], theirs.value.value);
    return JSON.stringify(own[account]) === JSON.stringify(theirs.value.value);
  }

  async function pass(still: () => boolean) {
    running += 1;
    world.most = Math.max(world.most, running);
    if (world.chance(3)) void passes.request();
    const same = await received(still);
    if (!same && still()) await send(still);
    running -= 1;
  }

  const passes = syncPasses({
    pass,
    allowed: () => true,
    scope: () => account,
    wait: 1,
    period: 1,
    onError: (error) => void world.errors.push(error),
    schedule: manualTimers().schedule,
  });
  return {
    change: () => {
      own[account] = merged(own[account], changeBy(name, world));
    },
    request: passes.request,
    requestIn: (next: Account) => {
      account = next;
      return passes.request();
    },
    textOf: (which: Account) => JSON.stringify(own[which]),
  };
}

type Device = ReturnType<typeof device>;

async function disorder(world: World, devices: readonly Device[]) {
  const asked: Promise<void>[] = [];
  for (let turn = 0; turn < 60; turn += 1) {
    const each = devices[turn % devices.length] as Device;
    each.change();
    asked.push(each.request());
    if (world.chance(2)) await later();
  }
  await Promise.all(asked);
}

async function everyone(devices: readonly Device[], account: Account, times: number) {
  for (let time = 0; time < times; time += 1)
    for (const each of devices) await each.requestIn(account);
}

const SEEDS = Array.from({ length: 40 }, (_, seed) => seed + 1);

it.each(SEEDS)("devices of two accounts agree and come to rest (%d)", async (seed) => {
  const below = draws(seed);
  let changing = true;
  const chance = (of: number) => changing && below(of) === 0;
  const world: World = {
    texts: new Map(),
    errors: [],
    chance,
    below,
    writes: 0,
    astray: 0,
    most: 0,
  };
  const devices = ["a", "b", "c"].map((name) => device(world, name));
  await disorder(world, devices);
  changing = false;
  for (const account of ["x", "y"] as const) {
    await everyone(devices, account, 2);
    const { writes } = world;
    await everyone(devices, account, 2);
    expect(world.writes).toBe(writes);
    expect(new Set(devices.map((each) => each.textOf(account))).size).toBe(1);
  }
  expect(world).toMatchObject({ most: 1, astray: 0, errors: [] });
});
