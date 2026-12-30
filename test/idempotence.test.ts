// Any file imported or merged twice leaves the data as the first time did.
import { describe, expect, it } from "vitest";
import {
  type HistoryRecord,
  type IncomingSegment,
  type Kind,
  mergeHistory,
  type Segment,
} from "../src/history/index";
import type { Data, Dataset } from "../src/index";
import { dataset, documentsOf, draws, notes, opened, settings, unwrap } from "./helpers";
import { here, historyAt, plays, there } from "./history-helpers";

interface Tags {
  readonly tags: readonly string[];
}

const isTags = (value: unknown): value is Tags =>
  Array.isArray((value as Partial<Tags> | null)?.tags);

// A merge that is idempotent itself: the union of both sides' tags.
const union = (current: Tags | undefined, incoming: Tags): Tags => ({
  tags: [...new Set([...(current?.tags ?? []), ...incoming.tags])].sort(),
});

const tags = dataset<Tags>({
  id: "tags",
  scope: "account",
  validate: isTags,
  reconcile: { merge: union, replace: (_, incoming) => incoming },
});

const account = "unassigned";

type Below = (limit: number) => number;

async function filled(data: Data, below: Below) {
  data.registerDataset(tags as Dataset);
  if (below(2)) unwrap(await data.writeDocument(settings, { theme: `t${below(3)}` }));
  for (let n = below(4); n > 0; n -= 1) {
    const place = { account, id: `n${below(4)}` };
    unwrap(await data.writeDocument(notes, { text: `x${below(3)}` }, place));
  }
  for (let n = below(3); n > 0; n -= 1) {
    const value = { tags: Array.from({ length: below(3) }, () => `g${below(4)}`) };
    unwrap(await data.writeDocument(tags, value, { account, id: `k${below(3)}` }));
  }
}

async function importedTwice(seed: number) {
  const below = draws(seed);
  const source = await opened();
  await filled(source.data, below);
  const file = unwrap(await source.data.exportBackup({ container: below(2) ? "archive" : "text" }));
  const home = await opened();
  await filled(home.data, below);
  const mode = below(2) ? "merge" : "replace";
  unwrap(await home.data.importBackup(file, { mode }));
  const once = await documentsOf(home.store);
  const again = unwrap(await home.data.importBackup(file, { mode }));
  return { once, twice: await documentsOf(home.store), again };
}

const none = (counts: Readonly<Record<string, number>>) =>
  Object.values(counts).every((count) => count === 0);

describe("an import", () => {
  it("of the same file again restores nothing and changes nothing", async () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const { once, twice, again } = await importedTwice(seed);
      expect(twice, `seed ${seed}`).toEqual(once);
      expect(none(again.restored), `seed ${seed}`).toBe(true);
    }
  });
});

const KINDS: readonly Kind[] = ["count", "sum", "max", "min", "last", "set"];

function record(below: Below): HistoryRecord {
  const kind = KINDS[below(KINDS.length)] ?? "count";
  return {
    origin: below(2) ? here : there,
    period: `2026-03-${String(1 + below(4)).padStart(2, "0")}`,
    metric: `m${below(2)}`,
    entity: `g${below(2)}`,
    kind,
    value: kind === "set" ? [`s${below(3)}`] : below(9),
    revision: below(3),
    at: below(5),
  };
}

function segments(below: Below): IncomingSegment[] {
  const segment = (): Segment => ({
    records: Array.from({ length: below(6) }, () => record(below)),
    coverage: [],
    tombstones: [],
  });
  return [{ account, id: "2026-03", segment: segment() }];
}

// The segments alone: each write counts in the document's own revision.
const segmentsOf = (documents: Record<string, unknown>) =>
  Object.entries(documents).map(([key, stored]) => [key, (stored as { value: Segment }).value]);

async function mergedTwice(seed: number) {
  const below = draws(seed);
  const opened = await historyAt();
  const [first, second] = [segments(below), segments(below)];
  const revive = below(2) === 1;
  unwrap(await mergeHistory(opened.data, plays, first, { revive }));
  unwrap(await mergeHistory(opened.data, plays, second, { revive }));
  const once = await documentsOf(opened.store);
  unwrap(await mergeHistory(opened.data, plays, second, { revive }));
  unwrap(await mergeHistory(opened.data, plays, first, { revive }));
  return { once, twice: await documentsOf(opened.store) };
}

describe("a history merge", () => {
  it("of the same segments again changes nothing", async () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const { once, twice } = await mergedTwice(seed);
      expect(segmentsOf(twice), `seed ${seed}`).toEqual(segmentsOf(once));
    }
  });
});
