import { DataError } from "./errors";
import { isDatasetId } from "./keys";

export type Scope = "account" | "device" | "product";

/** `cache` and `transient` never leave the device; `secret` only when asked for by id. */
export type Durability = "essential" | "cache" | "secret" | "transient";

export interface Reconcile<T> {
  merge(current: T | undefined, incoming: T): T;
  replace(current: T | undefined, incoming: T): T;
}

export interface Dataset<T = unknown> {
  readonly id: string;
  readonly version: number;
  readonly scope: Scope;
  readonly durability: Durability;
  validate(value: unknown): value is T;
  readonly migrations?: Readonly<Record<number, (value: unknown) => unknown>>;
  readonly reconcile: Reconcile<T>;
  readonly quota?: number;
  readonly section?: Section;
}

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

export function capturedDatasets(
  datasets: readonly Dataset[],
  options: { readonly secrets?: readonly string[] } = {},
): Dataset[] {
  const secrets = new Set(options.secrets);
  return datasets.filter(
    (d) => d.durability === "essential" || (d.durability === "secret" && secrets.has(d.id)),
  );
}
