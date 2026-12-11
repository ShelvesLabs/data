import type { Data, Outcome } from "../index";
import { type Answer, backendOf } from "../remote";
import { succeed } from "./outcome";

/** The call to the backend, when the data has one: what `name` answers, or nothing. */
export function inBackend<T = undefined>(
  data: Data,
  method: string,
  args: Answer,
  name?: string,
): Promise<Outcome<T>> | undefined {
  const ask = backendOf(data);
  return ask?.(method, args).then((answer) =>
    answer.ok ? succeed((name ? answer.value[name] : undefined) as T) : answer,
  );
}
