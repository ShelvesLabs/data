import { inflateSync } from "node:zlib";
import {
  type Capture,
  type DataOptions,
  type Dataset,
  memoryStore,
  openData,
  type Schedule,
  type Store,
} from "../src/index";
import { manualClock, memoryKeyValue } from "../src/testing/index";

export interface Settings {
  readonly theme: string;
}

export const isSettings = (value: unknown): value is Settings =>
  typeof (value as Partial<Settings> | null)?.theme === "string";

const latest = <T>(_: T | undefined, incoming: T) => incoming;

export function dataset<T = Settings>(more: Partial<Dataset<T>> = {}): Dataset<T> {
  return {
    id: "settings",
    version: 1,
    scope: "device",
    durability: "essential",
    validate: isSettings as Dataset<T>["validate"],
    reconcile: { merge: latest, replace: latest },
    ...more,
  };
}

export function unwrap<T>(outcome: { ok: true; value: T } | { ok: false; code: string }): T {
  if (!outcome.ok) throw new Error(`expected a value, got ${outcome.code}`);
  return outcome.value;
}

export interface Note {
  readonly text: string;
}

export const isNote = (value: unknown): value is Note =>
  typeof (value as Partial<Note> | null)?.text === "string";

export const settings = dataset();

export const notes = dataset<Note>({ id: "notes", scope: "account", validate: isNote });

export const played = dataset<Note>({
  id: "played",
  scope: "account",
  section: "history",
  validate: isNote,
});

export const DAY = 24 * 60 * 60 * 1000;

export async function opened(options: Partial<DataOptions> = {}) {
  const store = options.store ?? memoryStore();
  const clock = manualClock({ at: DAY });
  const { data } = await openData({ product: "app", store, clock, ...options });
  for (const known of [settings, notes, played]) data.registerDataset(known as Dataset);
  return { data, store, clock };
}

export async function contents(store: Store) {
  const keys = unwrap(await store.list());
  const values = await Promise.all(keys.map(async (key) => [key, unwrap(await store.read(key))]));
  return Object.fromEntries(values);
}

/** The capture a stored snapshot holds, unpacked here rather than by the library. */
export async function heldIn(store: Store, id: string): Promise<Capture> {
  const { deflated } = unwrap(await store.read(`_snapshot:${id}`)) as { deflated: string };
  return JSON.parse(inflateSync(Buffer.from(deflated, "base64")).toString("utf8")) as Capture;
}

export const documentsOf = async (store: Store) =>
  Object.fromEntries(Object.entries(await contents(store)).filter(([key]) => !key.startsWith("_")));

/** A memory key-value port that can list its keys. */
export function listingKeyValue() {
  const port = memoryKeyValue();
  return { ...port, list: () => port.keys() };
}

/** The same draws on every run: whole numbers from 0 to below a limit. */
export function draws(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * limit);
  };
}

/** Timers that fire as the test moves the time. */
export function manualTimers() {
  const due = new Map<object, { readonly at: number; readonly run: () => void }>();
  let now = 0;
  const schedule: Schedule = (run, delay) => {
    const timer = {};
    due.set(timer, { at: now + delay, run });
    return () => void due.delete(timer);
  };
  const next = (until: number) =>
    [...due].filter(([, { at }]) => at <= until).sort(([, a], [, b]) => a.at - b.at)[0];
  return {
    schedule,
    due,
    advance: async (milliseconds: number) => {
      const until = now + milliseconds;
      for (let first = next(until); first; first = next(until)) {
        const [timer, { at, run }] = first;
        due.delete(timer);
        now = at;
        run();
        await new Promise((resolve) => setImmediate(resolve));
      }
      now = until;
    },
    now: () => now,
  };
}
