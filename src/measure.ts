import { AREAS, type Area, datasetOf } from "./keys";

/** The bytes a consumer's store holds, by dataset and by what the library keeps beside them. */
export interface Measurement {
  /** Every byte the store holds. */
  readonly total: number;
  /** Bytes per registered dataset. */
  readonly datasets: Readonly<Record<string, number>>;
  /** The commit journal. */
  readonly journal: number;
  /** Writes waiting to be committed. */
  readonly staging: number;
  /** Originals kept by stored migrations, and their markers. */
  readonly preserved: number;
  /** Restore points. */
  readonly snapshots: number;
  /** Backup files kept in the store. */
  readonly backups: number;
  /** Copies of documents that did not read, set aside. */
  readonly quarantine: number;
  /** Bytes under keys no registered dataset claims. */
  readonly unclaimed: number;
}

const NAMES = Object.keys(AREAS) as Area[];

const areaOf = (key: string): Area | undefined =>
  NAMES.find((area) => AREAS[area].some((prefix) => key.startsWith(prefix)));

type Kept = Record<Area | "unclaimed", number>;

function add(
  kept: Kept,
  datasets: Record<string, number>,
  ids: ReadonlySet<string>,
  key: string,
  bytes: number,
) {
  const area = areaOf(key);
  const id = datasetOf(key);
  if (area) kept[area] += bytes;
  else if (ids.has(id)) datasets[id] = (datasets[id] ?? 0) + bytes;
  else kept.unclaimed += bytes;
}

export function measurement(
  sizes: Readonly<Record<string, number>>,
  ids: ReadonlySet<string>,
): Measurement {
  const datasets: Record<string, number> = Object.fromEntries([...ids].map((id) => [id, 0]));
  const kept: Kept = {
    journal: 0,
    staging: 0,
    preserved: 0,
    snapshots: 0,
    backups: 0,
    quarantine: 0,
    unclaimed: 0,
  };
  for (const [key, bytes] of Object.entries(sizes)) add(kept, datasets, ids, key, bytes);
  const total = Object.values(sizes).reduce((sum, bytes) => sum + bytes, 0);
  return { total, datasets, ...kept };
}
