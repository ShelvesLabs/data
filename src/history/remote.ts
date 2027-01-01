import { succeed } from "../errors";
import type { Data, Outcome } from "../index";
import { type Answer, findDataBackend } from "../remote";

export function runInBackend<T = undefined>(
  data: Data,
  method: string,
  args: Answer,
  name?: string,
): Promise<Outcome<T>> | undefined {
  const ask = findDataBackend(data);
  return ask?.(method, args).then((answer) =>
    answer.ok ? succeed((name ? answer.value[name] : undefined) as T) : answer,
  );
}
