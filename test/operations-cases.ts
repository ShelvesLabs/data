// How an operation fixture runs: a fresh memory backend, the stored values, the calls in order.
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
    after[key] = ((await call("data_read", { folder: FOLDER, key })) as Values).value;
  return { answers, after };
}
