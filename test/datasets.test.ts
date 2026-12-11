import { describe, expect, it } from "vitest";
import { capturedDatasets, DataError, memoryStore, openData } from "../src/index";
import { dataset } from "./helpers";

describe("the dataset registry", () => {
  it("refuses an id registered twice", async () => {
    const { data } = await openData({ product: "app", store: memoryStore() });
    data.registerDataset(dataset());
    expect(() => data.registerDataset(dataset())).toThrow(
      expect.objectContaining({ code: "duplicate-dataset", params: { dataset: "settings" } }),
    );
  });

  it("refuses an id that would not make a key", async () => {
    const { data } = await openData({ product: "app", store: memoryStore() });
    for (const id of ["Settings", "_journal", "a:b", "x".repeat(41)]) {
      expect(() => data.registerDataset(dataset({ id }))).toThrow(DataError);
    }
  });

  it("lists a dataset registered after the first capture in the next one", async () => {
    const { data } = await openData({ product: "app", store: memoryStore() });
    data.registerDataset(dataset());
    expect(capturedDatasets(data.datasets()).map((d) => d.id)).toEqual(["settings"]);
    data.registerDataset(dataset({ id: "history" }));
    expect(capturedDatasets(data.datasets()).map((d) => d.id)).toEqual(["settings", "history"]);
  });

  it("throws for a dataset that was never registered", async () => {
    const { data } = await openData({ product: "app", store: memoryStore() });
    await expect(data.readDocument(dataset())).rejects.toMatchObject({ code: "unknown-dataset" });
    await expect(data.transaction((t) => t.remove(dataset()))).rejects.toThrow("unknown-dataset");
  });
});

describe("a capture", () => {
  const all = [
    dataset({ id: "settings", durability: "essential" }),
    dataset({ id: "art", durability: "cache" }),
    dataset({ id: "session", durability: "transient" }),
    dataset({ id: "token", durability: "secret" }),
    dataset({ id: "key", durability: "secret" }),
  ];

  it("takes the essential datasets and only the secrets it names", () => {
    expect(capturedDatasets(all, { secrets: ["key"] }).map((d) => d.id)).toEqual([
      "settings",
      "key",
    ]);
  });

  it("takes no secret unless asked", () => {
    expect(capturedDatasets(all).map((d) => d.id)).toEqual(["settings"]);
  });
});
