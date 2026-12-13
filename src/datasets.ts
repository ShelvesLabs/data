import { DataError } from "./errors";
import { isDatasetId } from "./keys";

/** Whose a dataset's values are: one account's, the device's, or the product's on every device. */
export type Scope = "account" | "device" | "product";

/**
 * What a dataset is to the user: `essential` goes into every full capture, `cache` and
 * `transient` never leave the device, and `secret` leaves only when a capture asks for it by id.
 */
export type Durability = "essential" | "cache" | "secret" | "transient";

/** How a dataset's stored value and an incoming one become one, for a merge or a replace. */
export interface Reconcile<T> {
  /** The value both sides leave when an import merges them. */
  merge(current: T | undefined, incoming: T): T;
  /** The value an import leaves when it replaces the stored one. */
  replace(current: T | undefined, incoming: T): T;
}

/** A set of values a consumer keeps, declared once with what the library needs to keep it safe. */
export interface Dataset<T = unknown> {
  /** A lowercase letter, then up to 39 lowercase letters, digits, `.`, `-` or `_`. */
  readonly id: string;
  /** The schema version the consumer writes, a whole number from 1. */
  readonly version: number;
  /** Whose values the dataset holds. */
  readonly scope: Scope;
  /** What the dataset is to the user, which decides whether a capture takes it. */
  readonly durability: Durability;
  /** Whether a value, already migrated to {@link Dataset.version}, is one the consumer reads. */
  validate(value: unknown): value is T;
  /** The step from each older version to the next, keyed by the version it starts from. */
  readonly migrations?: Readonly<Record<number, (value: unknown) => unknown>>;
  /** How a stored value and an incoming one become one. */
  readonly reconcile: Reconcile<T>;
  /** The most bytes the dataset may hold. */
  readonly quota?: number;
  /** Where its entry goes in a backup file; `documents` when left out. */
  readonly section?: Section;
}

/** The folders of a backup file. */
export type Section = "documents" | "history" | "archives";

export function createRegistry() {
  const datasets = new Map<string, Dataset>();
  return {
    register(dataset: Dataset): void {
      if (!isDatasetId(dataset.id)) throw new DataError("invalid-key", { dataset: dataset.id });
      if (datasets.has(dataset.id))
        throw new DataError("duplicate-dataset", { dataset: dataset.id });
      datasets.set(dataset.id, dataset);
    },
    get<T>(dataset: Dataset<T>): Dataset<T> {
      const registered = datasets.get(dataset.id);
      if (!registered) throw new DataError("unknown-dataset", { dataset: dataset.id });
      return registered as Dataset<T>;
    },
    list: (): Dataset[] => [...datasets.values()],
    ids: (): Set<string> => new Set(datasets.keys()),
  };
}

export type Registry = ReturnType<typeof createRegistry>;

/**
 * The datasets a full capture takes: every essential one, and the secret ones named in `secrets`.
 *
 * @example
 * capturedDatasets(data.datasets(), { secrets: ["tokens"] });
 */
export function capturedDatasets(
  datasets: readonly Dataset[],
  options: { readonly secrets?: readonly string[] } = {},
): Dataset[] {
  const secrets = new Set(options.secrets);
  return datasets.filter(
    (d) => d.durability === "essential" || (d.durability === "secret" && secrets.has(d.id)),
  );
}
