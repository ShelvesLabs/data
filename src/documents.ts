import type { Dataset } from "./datasets";
import type { CaptureScope } from "./envelope";
import { fail, type Outcome, succeed } from "./errors";
import { getDatasetId, isSegment } from "./keys";

export interface Place {
  readonly account?: string;
  readonly id?: string;
}

export interface Document<T> {
  readonly value: T;
  readonly revision: number;
  readonly updatedAt: number;
  readonly version: number;
  /** Written by a newer version of the plugin: it can be read, not written over. */
  readonly newer: boolean;
}

export interface StoredRecord {
  readonly version: number;
  readonly revision: number;
  readonly updatedAt: number;
  readonly value: unknown;
}

export function isRecord(raw: unknown): raw is StoredRecord {
  const record = raw as Partial<StoredRecord> | null;
  return (
    typeof record === "object" &&
    record !== null &&
    Number.isInteger(record.version) &&
    Number.isInteger(record.revision) &&
    typeof record.updatedAt === "number" &&
    "value" in record
  );
}

export function buildKey(dataset: Dataset, place: Place = {}): Outcome<string> {
  const hasAccount = dataset.scope === "account";
  const account = hasAccount ? (place.account ?? "") : undefined;
  const parts = [account, place.id].filter((part) => part !== undefined);
  if ((!hasAccount && place.account !== undefined) || !parts.every(isSegment))
    return fail("invalid-key", { dataset: dataset.id });
  return succeed([dataset.id, ...parts].join(":"));
}

export function parsePlace(dataset: Dataset, key: string): Place {
  const [, first, second] = key.split(":");
  if (dataset.scope !== "account") return first === undefined ? {} : { id: first };
  return {
    ...(first !== undefined && { account: first }),
    ...(second !== undefined && { id: second }),
  };
}

export function filterKeys(
  keys: readonly string[],
  dataset: Dataset,
  scope: CaptureScope = "all",
): string[] {
  const own = keys.filter((key) => !key.startsWith("_") && getDatasetId(key) === dataset.id);
  if (scope === "all" || dataset.scope !== "account") return own;
  return own.filter((key) => parsePlace(dataset, key).account === scope.account);
}

function migrateValue(dataset: Dataset, record: StoredRecord): Outcome<unknown> {
  let value = record.value;
  for (let from = record.version; from < dataset.version; from++) {
    const step = dataset.migrations?.[from];
    if (!step) return fail("missing-migration", { dataset: dataset.id, from });
    value = step(value);
  }
  return succeed(value);
}

export function decode<T>(dataset: Dataset<T>, raw: unknown): Outcome<Document<T>> {
  if (!isRecord(raw)) return fail("unreadable", { dataset: dataset.id });
  const value = migrateValue(dataset, raw);
  if (!value.ok) return value;
  if (!dataset.validate(value.value)) return fail("unreadable", { dataset: dataset.id });
  const { revision, updatedAt, version } = raw;
  return succeed({
    value: value.value,
    revision,
    updatedAt,
    version,
    newer: version > dataset.version,
  });
}
