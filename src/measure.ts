import { AREAS, type Area, getDatasetId } from "./keys";

export interface Measurement {
  readonly total: number;
  readonly datasets: Readonly<Record<string, number>>;
  readonly journal: number;
  readonly staging: number;
  readonly preserved: number;
  readonly snapshots: number;
  readonly backups: number;
  readonly quarantine: number;
  readonly unclaimed: number;
}

const AREA_NAMES = Object.keys(AREAS) as Area[];

const findArea = (key: string): Area | undefined =>
  AREA_NAMES.find((area) => AREAS[area].some((prefix) => key.startsWith(prefix)));

export function measureAreas(
  sizes: Readonly<Record<string, number>>,
  ids: ReadonlySet<string>,
): Measurement {
  const datasets: Record<string, number> = Object.fromEntries([...ids].map((id) => [id, 0]));
  const areas: Record<Area | "unclaimed", number> = {
    journal: 0,
    staging: 0,
    preserved: 0,
    snapshots: 0,
    backups: 0,
    quarantine: 0,
    unclaimed: 0,
  };
  let total = 0;
  for (const [key, bytes] of Object.entries(sizes)) {
    total += bytes;
    const area = findArea(key);
    const id = getDatasetId(key);
    if (area) areas[area] += bytes;
    else if (ids.has(id)) datasets[id] = (datasets[id] ?? 0) + bytes;
    else areas.unclaimed += bytes;
  }
  return { total, datasets, ...areas };
}
