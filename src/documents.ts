import type { Dataset } from "./datasets";
import { fail, type Outcome, succeed } from "./errors";
import { isSegment } from "./keys";

/** Where a document sits in its dataset: the account, for an account dataset, and the id in a collection. */
export interface Place {
  /** The account, for an account dataset; left out for any other. */
  readonly account?: string;
  /** The document's id in a collection: 1 to 64 letters, digits, `.`, `-` or `_`. */
  readonly id?: string;
}

/** A document as a read gives it, migrated to the dataset's version. */
export interface Document<T> {
  /** The migrated, validated value. */
  readonly value: T;
  /** Rises at each write. */
  readonly revision: number;
  /** When it was last written, by the consumer's clock. */
  readonly updatedAt: number;
  /** The schema version it is stored at. */
  readonly version: number;
  /** Whether a newer release wrote it; such a document is read as far as it validates and never written. */
  readonly newer: boolean;
}

/**
 * A document as a store holds it: the value with the schema version it was written at, its
 * revision and when it was written. A port that keeps values in a layout of its own wraps and
 * unwraps this shape.
 */
export interface StoredRecord {
  /** The schema version the value was written at. */
  readonly version: number;
  /** Rises by one at each write. */
  readonly revision: number;
  /** When it was written, by the consumer's clock. */
  readonly updatedAt: number;
  /** The value as it was written; not validated. */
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

const accountOf = (dataset: Dataset, place: Place) =>
  dataset.scope === "account" ? (place.account ?? "") : undefined;

/** The store key of a document: `<dataset>`, then `:<account>` and `:<id>` when they apply. */
export function keyOf(dataset: Dataset, place: Place = {}): Outcome<string> {
  const stray = dataset.scope !== "account" && place.account !== undefined;
  const parts = [accountOf(dataset, place), place.id].filter((part) => part !== undefined);
  if (stray || !parts.every(isSegment)) return fail("invalid-key", { dataset: dataset.id });
  return succeed([dataset.id, ...parts].join(":"));
}

function migrated(dataset: Dataset, record: StoredRecord): Outcome<unknown> {
  let value = record.value;
  for (let from = record.version; from < dataset.version; from++) {
    const step = dataset.migrations?.[from];
    if (!step) return fail("missing-migration", { dataset: dataset.id, from });
    value = step(value);
  }
  return succeed(value);
}

/** A stored value as its reader sees it, or why it cannot be read. The stored value is never touched. */
export function decode<T>(dataset: Dataset<T>, raw: unknown): Outcome<Document<T>> {
  if (!isRecord(raw)) return fail("unreadable", { dataset: dataset.id });
  const value = migrated(dataset, raw);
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
