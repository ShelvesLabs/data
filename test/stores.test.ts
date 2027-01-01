import { describe, expect, it } from "vitest";
import { fileStore, keyValueStore, memoryStore, type Store } from "../src/index";
import { faultyStore, memoryBackend, memoryKeyValue } from "../src/testing/index";
import { listingKeyValue, unwrap } from "./helpers";

const ADAPTERS: [string, () => Store][] = [
  ["memory", () => memoryStore()],
  ["key-value", () => keyValueStore(memoryKeyValue(), "app")],
  ["listing key-value", () => keyValueStore(listingKeyValue(), "app")],
  ["files", () => fileStore(memoryBackend().call, "/data/app")],
];

describe.each(ADAPTERS)("the %s store", (_, create) => {
  it("reads back what it wrote, lists and removes", async () => {
    const store = create();
    await store.write("b", { n: 2 });
    await store.write("a", [1, "x"]);
    expect(unwrap(await store.read("a"))).toEqual([1, "x"]);
    expect(unwrap(await store.list())).toEqual(["a", "b"]);
    await store.remove("a");
    expect(unwrap(await store.read("a"))).toBeUndefined();
    expect(unwrap(await store.list())).toEqual(["b"]);
  });

  it("keeps its own copy of every value", async () => {
    const store = create();
    const value = { list: [1] };
    await store.write("k", value);
    value.list.push(2);
    const read = unwrap(await store.read("k")) as typeof value;
    read.list.push(3);
    expect(unwrap(await store.read("k"))).toEqual({ list: [1] });
  });

  it("refuses keys outside the allowed set and writes nothing", async () => {
    const store = create();
    for (const key of ["with space", "x".repeat(201), "a/b", ""]) {
      expect(await store.write(key, 1)).toMatchObject({ ok: false, code: "invalid-key" });
    }
    expect(unwrap(await store.list())).toEqual([]);
  });

  it("measures the bytes of each value's text", async () => {
    const store = create();
    await store.write("k", { s: "é" });
    expect(unwrap(await store.measure())).toEqual({ k: 10 });
  });
});

describe("a store that fails", () => {
  it("answers unavailable on writes and keeps reading what it holds", async () => {
    const faults = faultyStore(memoryStore());
    await faults.store.write("k", 1);
    faults.failWrites();
    expect(await faults.store.write("k", 2)).toMatchObject({ code: "unavailable" });
    expect(faults.store.writable()).toBe(false);
    expect(unwrap(await faults.store.read("k"))).toBe(1);
  });

  it("keeps a port's own code for a full disk or a lost permission", async () => {
    const port = memoryKeyValue();
    const store = keyValueStore(
      { ...port, write: () => Promise.reject(Object.assign(new Error(), { code: "no-space" })) },
      "app",
    );
    expect(await store.write("k", 1)).toMatchObject({ code: "no-space" });
    expect(store.writable()).toBe(true);
    const locked = keyValueStore(
      { ...port, write: () => Promise.reject({ code: "no-access" }) },
      "app",
    );
    expect(await locked.write("k", 1)).toMatchObject({ code: "no-access" });
    expect(locked.writable()).toBe(false);
  });

  it("answers unavailable for a port error with no code of its own", async () => {
    const store = keyValueStore(
      { ...memoryKeyValue(), read: () => Promise.reject(new Error("x")) },
      "app",
    );
    expect(await store.read("k")).toMatchObject({ code: "unavailable" });
  });
});

describe("the key-value store", () => {
  it("keeps every key under its namespace", async () => {
    const port = memoryKeyValue();
    await keyValueStore(port, "one").write("k", 1);
    await keyValueStore(port, "two").write("k", 2);
    expect(port.keys()).toEqual(["one/", "one/k", "two/", "two/k"]);
    expect(unwrap(await keyValueStore(port, "two").read("k"))).toBe(2);
  });

  it("lists through a port that can list, and keeps no list of its own", async () => {
    const port = listingKeyValue();
    const store = keyValueStore(port, "one");
    await store.write("k", 1);
    await store.write("j", 2);
    await keyValueStore(port, "two").write("k", 3);
    await store.remove("j");
    expect(port.keys()).toEqual(["one/k", "two/k"]);
    expect(unwrap(await store.list())).toEqual(["k"]);
    expect(unwrap(await store.measure())).toEqual({ k: 1 });
  });

  it("lists a key after a failure to save its own list, in this run and the next", async () => {
    const port = memoryKeyValue();
    let full = true;
    const write = (key: string, value: unknown) => {
      if (full && key === "one/") throw Object.assign(new Error(), { code: "no-space" });
      return port.write(key, value);
    };
    const store = keyValueStore({ ...port, write }, "one");
    expect(await store.write("k", 1)).toMatchObject({ code: "no-space" });
    full = false;
    unwrap(await store.write("k", 1));
    expect(unwrap(await store.list())).toEqual(["k"]);
    expect(unwrap(await keyValueStore(port, "one").list())).toEqual(["k"]);
    full = true;
    expect(await store.remove("k")).toMatchObject({ code: "no-space" });
    full = false;
    unwrap(await store.remove("k"));
    expect(unwrap(await keyValueStore(port, "one").list())).toEqual([]);
  });

  it("lists every key of writes made at once, over a list already saved", async () => {
    const port = memoryKeyValue();
    await keyValueStore(port, "one").write("a", 1);
    const store = keyValueStore(port, "one");
    await Promise.all([store.write("b", 2), store.write("c", 3)]);
    expect(unwrap(await store.list())).toEqual(["a", "b", "c"]);
    expect(unwrap(await keyValueStore(port, "one").list())).toEqual(["a", "b", "c"]);
  });

  it("saves its list one write at a time, the newest last", async () => {
    const port = memoryKeyValue();
    let isFirst = true;
    let saveFirst = () => {};
    const write = (key: string, value: unknown) => {
      if (key !== "one/" || !isFirst) return port.write(key, value);
      isFirst = false;
      return new Promise<void>((resolve) => {
        saveFirst = () => resolve(port.write(key, value) as void);
      });
    };
    const store = keyValueStore({ ...port, write }, "one");
    const first = store.write("a", 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = store.write("b", 2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    saveFirst();
    await Promise.all([first, second]);
    expect(unwrap(await keyValueStore(port, "one").list())).toEqual(["a", "b"]);
  });

  it("saves every key when the first of two saves fails", async () => {
    const port = memoryKeyValue();
    let failures = 1;
    const write = (key: string, value: unknown) => {
      if (key === "one/" && failures-- > 0) return Promise.reject(new Error());
      return port.write(key, value);
    };
    const store = keyValueStore({ ...port, write }, "one");
    await Promise.all([store.write("a", 1), store.write("b", 2)]);
    expect(unwrap(await keyValueStore(port, "one").list())).toEqual(["a", "b"]);
  });

  it.each([
    ["answers an error", () => Promise.reject(new Error())],
    [
      "throws",
      () => {
        throw new Error();
      },
    ],
  ])(
    "reads its list once for calls made at once, and again after a read that %s",
    async (_, fail) => {
      const port = memoryKeyValue();
      await keyValueStore(port, "one").write("a", 1);
      let reads = 0;
      const read = (key: string) => (key === "one/" && ++reads === 1 ? fail() : port.read(key));
      const store = keyValueStore({ ...port, read }, "one");
      expect(await store.list()).toMatchObject({ code: "unavailable" });
      const both = await Promise.all([store.list(), store.list()]);
      expect(both.map(unwrap)).toEqual([["a"], ["a"]]);
      expect(reads).toBe(2);
    },
  );

  it("refuses a namespace outside the allowed set", () => {
    expect(() => keyValueStore(memoryKeyValue(), "a/b")).toThrow("invalid-key");
  });

  it("reports the port's kind", () => {
    expect(keyValueStore(memoryKeyValue("memory"), "app").kind).toBe("memory");
  });
});

describe("the file store", () => {
  it("reads a file whose checksum no longer matches as corrupt", async () => {
    const backend = memoryBackend();
    const store = fileStore(backend.call, "/data/app");
    await store.write("k", { a: 1 });
    backend.damage("/data/app", "k");
    expect(await store.read("k")).toMatchObject({ ok: false, code: "corrupt" });
  });

  it("keeps the backend's code and the earlier value when a write fails", async () => {
    const backend = memoryBackend();
    let code = "";
    const store = fileStore(
      (method, args) =>
        method === "data_write" && code
          ? Promise.resolve({ ok: false, code, params: {} })
          : backend.call(method, args),
      "/data/app",
    );
    await store.write("k", 1);
    for (code of ["no-space", "no-access"]) {
      expect(await store.write("k", 2)).toMatchObject({ code });
    }
    expect(unwrap(await store.read("k"))).toBe(1);
  });

  it("answers unavailable for an answer it cannot read", async () => {
    const store = fileStore(() => Promise.resolve("nonsense"), "/data/app");
    expect(await store.list()).toMatchObject({ code: "unavailable" });
    const odd = fileStore(() => Promise.resolve({ ok: false, code: "odd" }), "/data/app");
    expect(await odd.list()).toMatchObject({ code: "unavailable" });
  });

  it("names the folder in every call", async () => {
    const folders: unknown[] = [];
    const backend = memoryBackend();
    const store = fileStore((method, args) => {
      folders.push(args.folder);
      return backend.call(method, args);
    }, "/data/app");
    await store.write("k", 1);
    await store.commit?.([{ key: "k" }]);
    expect(await store.recover?.()).toEqual({ ok: true, value: "none" });
    expect(new Set(folders)).toEqual(new Set(["/data/app"]));
  });
});
