// How an operation fixture runs: a fresh memory backend, the stored values, the calls in order.
import { inflateSync } from "node:zlib";
import { memoryBackend } from "../src/testing/index";
import { CATALOG, countingRandom } from "./catalog";

type Values = Record<string, unknown>;

export interface Call {
  readonly method: string;
  readonly args: Values;
  readonly answer?: unknown;
}

export interface Case {
  readonly name: string;
  readonly before: Values;
  readonly calls: readonly Call[];
  readonly after?: Values;
}

export const FOLDER = "/data/app";

// The deflated bytes depend on the platform's zlib, so a stored snapshot compares by its capture;
// one that does not unpack, as it is.
function held(key: string, value: unknown): unknown {
  const deflated = (value as { deflated?: unknown } | null)?.deflated;
  if (!key.startsWith("_snapshot:") || typeof deflated !== "string") return value;
  try {
    return JSON.parse(inflateSync(Buffer.from(deflated, "base64")).toString("utf8"));
  } catch {
    return value;
  }
}

export async function run(item: Case) {
  const { call } = memoryBackend({ datasets: CATALOG, random: countingRandom() });
  for (const [key, value] of Object.entries(item.before))
    await call("data_write", { folder: FOLDER, key, value });
  const answers: unknown[] = [];
  for (const step of item.calls)
    answers.push(await call(step.method, { folder: FOLDER, ...step.args }));
  const { keys } = (await call("data_list", { folder: FOLDER })) as { keys: string[] };
  const after: Values = {};
  for (const key of keys)
    after[key] = held(key, ((await call("data_read", { folder: FOLDER, key })) as Values).value);
  return { answers, after };
}
