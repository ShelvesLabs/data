// A backup's or a snapshot's documents of one dataset, read as a read of the store would give them,
// without bringing anything in.
import type { Dataset } from "./datasets";
import { decode, type Document, keyOf, type Place } from "./documents";
import type { Capture } from "./envelope";
import { fail, type Outcome, succeed } from "./errors";

/** One document of a backup or a snapshot, migrated to the dataset's version, with where it sits. */
export type CapturedDocument<T> = Document<T> & Place;

/** A dataset's documents in a backup or a snapshot. */
export interface CapturedDocuments<T> {
  /** The documents, in the order the capture holds them. */
  readonly documents: readonly CapturedDocument<T>[];
  /** Documents that do not read: a bad record, a bad place, a missing migration or a bad value. */
  readonly unreadable: number;
}

function parsed(text: string | undefined): unknown[] | undefined {
  try {
    const raw: unknown = JSON.parse(text ?? "");
    return Array.isArray(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}

function placed<T>(dataset: Dataset<T>, raw: unknown): CapturedDocument<T> | undefined {
  const { account, id } = (raw ?? {}) as Place;
  const place = { ...(account !== undefined && { account }), ...(id !== undefined && { id }) };
  const document = decode(dataset, raw);
  return keyOf(dataset, place).ok && document.ok ? { ...place, ...document.value } : undefined;
}

/** The documents a capture holds for a dataset; none when it does not carry the dataset. */
export function capturedDocuments<T>(
  capture: Capture,
  dataset: Dataset<T>,
): Outcome<CapturedDocuments<T>> {
  const entry = capture.manifest.datasets.find((item) => item.id === dataset.id);
  if (!entry) return succeed({ documents: [], unreadable: 0 });
  const rows = parsed(capture.entries[entry.path]);
  if (!rows) return fail("bad-entry", { path: entry.path });
  const read = rows.map((row) => placed(dataset, row));
  const documents = read.filter((item) => item !== undefined);
  return succeed({ documents, unreadable: read.length - documents.length });
}
