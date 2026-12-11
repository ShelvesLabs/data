const KEY = /^[A-Za-z0-9._:-]{1,200}$/;
const DATASET_ID = /^[a-z][a-z0-9._-]{0,39}$/;
const SEGMENT = /^[A-Za-z0-9._-]{1,64}$/;
const NAMESPACE = /^[A-Za-z0-9._-]{1,64}$/;

export const isValidKey = (key: string): boolean => KEY.test(key);
export const isDatasetId = (id: string): boolean => DATASET_ID.test(id);
export const isSegment = (part: string): boolean => SEGMENT.test(part);
export const isNamespace = (name: string): boolean => NAMESPACE.test(name);

// The library's own keys start with `_`, which no dataset id does.
export const JOURNAL = "_journal";
export const STAGED = "_staged:";
export const PRESERVED = "_preserved:";
export const MIGRATED = "_migrated:";

/** The areas the library keeps beside the datasets, by key prefix. */
export const AREAS = {
  journal: [JOURNAL],
  staging: [STAGED],
  preserved: [PRESERVED, MIGRATED],
  snapshots: ["_snapshot:"],
  backups: ["_backup:"],
  quarantine: ["_quarantine:"],
} as const;

export type Area = keyof typeof AREAS;

/** The dataset id a key belongs to: its text up to the first `:`. */
export const datasetOf = (key: string): string => key.split(":", 1)[0] ?? key;
