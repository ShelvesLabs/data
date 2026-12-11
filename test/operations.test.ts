// The operation fixtures the backend package's tests run too: the memory backend runs the same code
// a store without a backend does, so both sides answer alike.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Case, run } from "./operations-cases";

const folder = join(import.meta.dirname, "..", "fixtures", "operations");
const cases = readdirSync(folder)
  .sort()
  .flatMap((file) =>
    (JSON.parse(readFileSync(join(folder, file), "utf8")) as Case[]).map(
      (item) => [file.replace(".json", ""), item] as const,
    ),
  );

describe("the operation fixtures", () => {
  it.each(cases)("%s: %s", async (_, item) => {
    const { answers, after } = await run(item);
    expect(answers).toEqual(item.calls.map((call) => call.answer));
    expect(after).toEqual(item.after);
  });
});
