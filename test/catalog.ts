// The datasets the operation fixtures run with. The backend package's tests declare the same ones.
import type { Dataset, Random } from "../src/index";
import { historyDataset } from "../src/history/index";

interface Settings {
  readonly theme: string;
}

interface Text {
  readonly text: string;
}

const isSettings = (value: unknown): value is Settings =>
  typeof (value as Partial<Settings> | null)?.theme === "string";

const isText = (value: unknown): value is Text =>
  typeof (value as Partial<Text> | null)?.text === "string";

const incoming = <T>(_: T | undefined, next: T) => next;

const longer = (current: Text | undefined, next: Text) =>
  current && current.text.length > next.text.length ? current : next;

export const CATALOG: readonly Dataset[] = [
  {
    id: "settings",
    version: 2,
    scope: "device",
    durability: "essential",
    validate: isSettings,
    migrations: {
      1: (value) => ({ theme: (value as { dark?: boolean }).dark ? "dark" : "light" }),
    },
    reconcile: { merge: incoming, replace: incoming },
  },
  {
    id: "notes",
    version: 1,
    scope: "account",
    durability: "essential",
    validate: isText,
    reconcile: { merge: longer, replace: incoming },
  },
  {
    id: "tokens",
    version: 1,
    scope: "device",
    durability: "secret",
    validate: isText,
    reconcile: { merge: incoming, replace: incoming },
  },
  {
    id: "cache",
    version: 1,
    scope: "device",
    durability: "cache",
    validate: isText,
    reconcile: { merge: incoming, replace: incoming },
  },
  historyDataset({ id: "usage", observed: ["battery"] }) as Dataset,
] as Dataset[];

/** Bytes that count up from 1 on each call, so every snapshot id differs and repeats run alike. */
export function countingRandom(): Random {
  let next = 0;
  return (size) => {
    next += 1;
    return new Uint8Array(size).fill(next);
  };
}
