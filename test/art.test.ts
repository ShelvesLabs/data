import { describe, expect, it } from "vitest";
import { ART_LIMITS, type ArtLimits, type ArtPorts, openArt } from "../src/art/index";
import { manualClock, memoryArtPorts } from "../src/testing/index";

const ORIGIN = "https://images.example.com";
const DAY = 86_400_000;
const cover = (n: number) => `${ORIGIN}/covers/${n}.jpg`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function start(limits: Partial<ArtLimits> = {}, ports = memoryArtPorts()) {
  const clock = manualClock({ at: 100 * DAY });
  const open = (more: Partial<ArtLimits> = {}) =>
    openArt({ origins: [ORIGIN], ports, clock, limits: { ...limits, ...more } });
  for (let n = 1; n <= 9; n += 1) ports.serve(cover(n), 100 * n);
  return { ports, clock, open, art: open() };
}

async function keptOver(count: number, limits: Partial<ArtLimits> = {}) {
  const world = start(limits);
  for (let n = 1; n <= count; n += 1) {
    await world.art.ask(cover(n));
    await settle();
    world.clock.advance(1000);
  }
  return world;
}

describe("asking for an image", () => {
  it("passes through an address outside the origins and fetches nothing", async () => {
    const { art, ports } = start();
    const outside = ["https://elsewhere.example.com/a.jpg", `${ORIGIN}.example.net/a.jpg`, ORIGIN];
    for (const address of outside) expect(await art.ask(address)).toBe(address);
    expect(await art.ask(`${ORIGIN}/${"x".repeat(2048)}`)).toMatch(/^https:/);
    expect(ports.downloads).toEqual([]);
  });

  it("downloads once without credentials and shows it from memory", async () => {
    const ports = memoryArtPorts();
    ports.serve(cover(1), 10);
    const inits: unknown[] = [];
    const counted: ArtPorts = {
      ...ports,
      fetch: (address, init) => {
        inits.push(init);
        return ports.fetch(address, init);
      },
    };
    const store = openArt({ origins: [ORIGIN], ports: counted });
    expect(store.peek(cover(1))).toBeUndefined();
    const [a, b] = await Promise.all([store.ask(cover(1)), store.ask(cover(1))]);
    expect(a).toMatch(/^blob:/);
    expect(b).toBe(a);
    expect(store.peek(cover(1))).toBe(a);
    expect(await store.ask(cover(1))).toBe(a);
    expect(inits).toEqual([{ credentials: "omit" }]);
    expect(store.name).toBe("data-art-1");
  });

  it("keeps it on disk for the next start", async () => {
    const { art, ports, open } = start();
    await art.ask(cover(1));
    await settle();
    expect(ports.kept("data-art-1")).toEqual([cover(1)]);
    art.end();
    const next = open();
    expect(await next.ask(cover(1))).toMatch(/^blob:/);
    expect(ports.downloads).toEqual([cover(1)]);
  });

  it("answers the address for a failed status, an empty body, a large image or a failed download", async () => {
    const { art, ports } = start({ imageBytes: 500 });
    ports.unserve(cover(1));
    ports.serve(cover(2), 0);
    expect(await art.ask(cover(1))).toBe(cover(1));
    expect(await art.ask(cover(2))).toBe(cover(2));
    expect(await art.ask(cover(6))).toBe(cover(6));
    ports.break("fetch");
    expect(await art.ask(cover(3))).toBe(cover(3));
    await settle();
    expect(ports.kept("data-art-1")).toEqual([]);
  });

  it("shows a week-old image and downloads it again behind it", async () => {
    const { art, ports, clock, open } = start();
    await art.ask(cover(1));
    await settle();
    art.end();
    clock.advance(8 * DAY);
    const next = open();
    const [first, second] = await Promise.all([next.ask(cover(1)), next.ask(cover(2))]);
    expect(first).toMatch(/^blob:/);
    expect(second).toMatch(/^blob:/);
    await settle();
    expect([...ports.downloads].sort()).toEqual([cover(1), cover(1), cover(2)]);
    clock.advance(5 * DAY);
    const third = open();
    await third.ask(cover(1));
    expect(ports.downloads).toHaveLength(3);
  });

  it("downloads again an image kept past a month", async () => {
    const { art, ports, clock, open } = start();
    await art.ask(cover(1));
    await settle();
    art.end();
    clock.advance(31 * DAY);
    expect(await open().ask(cover(1))).toMatch(/^blob:/);
    expect(ports.downloads).toEqual([cover(1), cover(1)]);
  });

  it("keeps a stale copy when the new download fails", async () => {
    const { art, ports, clock, open } = start();
    await art.ask(cover(1));
    await settle();
    art.end();
    clock.advance(8 * DAY);
    ports.break("fetch");
    expect(await open().ask(cover(1))).toMatch(/^blob:/);
    await settle();
    expect(ports.kept("data-art-1")).toEqual([cover(1)]);
  });

  it("holds an image in memory when the disk cannot keep it", async () => {
    for (const fault of ["open", "put"] as const) {
      const { art, ports } = start();
      ports.break(fault);
      expect(await art.ask(cover(1))).toMatch(/^blob:/);
      await settle();
      ports.heal();
      expect(ports.kept("data-art-1")).toEqual([]);
      expect(art.peek(cover(1))).toMatch(/^blob:/);
    }
  });

  it("downloads and keeps an image whose kept copy fails to read", async () => {
    const { art, ports } = start();
    ports.break("match");
    expect(await art.ask(cover(1))).toMatch(/^blob:/);
    await settle();
    expect(ports.kept("data-art-1")).toEqual([cover(1)]);
  });

  it("keeps in the background", async () => {
    const { art } = start();
    art.keep(cover(1));
    await settle();
    expect(art.peek(cover(1))).toMatch(/^blob:/);
  });

  it("holds only in memory without boxes", async () => {
    const { boxes: _, ...ports } = memoryArtPorts();
    ports.serve(cover(1), 10);
    const art = openArt({ origins: [ORIGIN], ports });
    expect(await art.ask(cover(1))).toMatch(/^blob:/);
    expect(await art.warm()).toBe(0);
    expect(await art.expire()).toEqual({ ok: true, value: 0 });
    expect(await art.measure()).toEqual({
      ok: true,
      value: { held: 1, heldBytes: 10, kept: 0, keptBytes: 0 },
    });
    expect(await art.clear()).toEqual({ ok: true, value: undefined });
  });
});

describe("memory", () => {
  it("lets the least recently shown go first, its address revoked later", async () => {
    const { art, ports } = start({ held: 2 });
    const one = await art.ask(cover(1));
    await art.ask(cover(2));
    art.peek(cover(1));
    await art.ask(cover(3));
    expect(art.peek(cover(2))).toBeUndefined();
    expect(art.peek(cover(1))).toBe(one);
    expect(ports.live()).toHaveLength(3);
    ports.flush();
    expect(ports.live()).toHaveLength(2);
  });

  it("stays within its bytes", async () => {
    const { art } = start({ heldBytes: 500, imageBytes: 500 });
    await art.ask(cover(2));
    await art.ask(cover(4));
    expect(art.peek(cover(2))).toBeUndefined();
    expect(art.peek(cover(4))).toMatch(/^blob:/);
  });

  it("revokes at once without a timer", async () => {
    const { later: _, ...ports } = memoryArtPorts();
    ports.serve(cover(1), 10);
    ports.serve(cover(2), 10);
    const art = openArt({ origins: [ORIGIN], ports, limits: { held: 1 } });
    await art.ask(cover(1));
    await art.ask(cover(2));
    expect(ports.live()).toHaveLength(1);
  });
});

describe("warming", () => {
  it("holds the newest kept images up to the count", async () => {
    const { open, ports, clock } = await keptOver(4);
    const next = open();
    expect(await next.warm(2)).toBe(2);
    expect(next.peek(cover(4))).toMatch(/^blob:/);
    expect(next.peek(cover(3))).toMatch(/^blob:/);
    expect(next.peek(cover(2))).toBeUndefined();
    expect(await next.warm(2)).toBe(0);
    expect(await next.warm(0)).toBe(0);
    clock.advance(31 * DAY);
    expect(await open().warm()).toBe(0);
    ports.break("keys");
    expect(await open().warm()).toBe(0);
  });

  it("keeps the newest in memory when the bytes run out", async () => {
    const { open } = await keptOver(4);
    const next = open({ heldBytes: 700, imageBytes: 400 });
    await next.warm();
    expect(next.peek(cover(4))).toMatch(/^blob:/);
    expect(next.peek(cover(3))).toMatch(/^blob:/);
    expect(next.peek(cover(1))).toBeUndefined();
  });

  it("skips what fails to read", async () => {
    const { open, ports } = await keptOver(2);
    ports.break("match");
    expect(await open().warm()).toBe(0);
  });
});

describe("expiry", () => {
  it("removes the too old, then past the count, then past the bytes", async () => {
    const world = await keptOver(4);
    world.clock.set(130 * DAY + 500);
    expect(await world.open().expire()).toEqual({ ok: true, value: 1 });
    expect(world.ports.kept("data-art-1")).toEqual([cover(2), cover(3), cover(4)]);
    expect(await world.open({ kept: 2 }).expire()).toEqual({ ok: true, value: 1 });
    expect(await world.open({ keptBytes: 400, imageBytes: 400 }).expire()).toEqual({
      ok: true,
      value: 1,
    });
    expect(world.ports.kept("data-art-1")).toEqual([cover(4)]);
  });

  it("removes what entered first among copies kept at the same instant", async () => {
    const { art, open, ports } = start();
    for (let n = 1; n <= 5; n += 1) {
      await art.ask(cover(n));
      await settle();
    }
    expect(await open({ kept: 4 }).expire()).toEqual({ ok: true, value: 1 });
    expect(ports.kept("data-art-1")).toEqual([cover(2), cover(3), cover(4), cover(5)]);
    expect(await open({ kept: 2 }).expire()).toEqual({ ok: true, value: 2 });
    expect(ports.kept("data-art-1")).toEqual([cover(4), cover(5)]);
  });

  it("runs on its own once a download goes past the limits", async () => {
    const { ports } = await keptOver(3, { kept: 2 });
    expect(ports.kept("data-art-1")).toEqual([cover(2), cover(3)]);
  });

  it("counts a copy downloaded again as the one it replaces", async () => {
    const ports = memoryArtPorts();
    let listed = 0;
    const counting: ArtPorts = {
      ...ports,
      boxes: {
        delete: (name) => ports.boxes.delete(name),
        open: async (name) => {
          const box = await ports.boxes.open(name);
          const keys = () => {
            listed += 1;
            return box.keys();
          };
          return { ...box, keys };
        },
      },
    };
    const { art, clock } = start({ held: 1, kept: 2 }, ports);
    const store = openArt({
      origins: [ORIGIN],
      ports: counting,
      clock,
      limits: { held: 1, kept: 2 },
    });
    art.end();
    await store.ask(cover(1));
    await settle();
    await store.ask(cover(2));
    await settle();
    expect(listed).toBe(1);
    clock.advance(8 * DAY);
    await store.ask(cover(1));
    await settle();
    expect(ports.downloads).toEqual([cover(1), cover(2), cover(1)]);
    expect(listed).toBe(1);
  });

  it("removes a kept response without its headers", async () => {
    const { art, ports } = start();
    const box = await ports.boxes.open("data-art-1");
    await box.put(cover(1), await ports.fetch(cover(1), { credentials: "omit" }));
    expect(await art.expire()).toEqual({ ok: true, value: 1 });
  });

  it("answers unavailable when the disk fails, and runs once at a time", async () => {
    const { art, ports } = await keptOver(1);
    const [a, b] = [art.expire(), art.expire()];
    expect(a).toBe(b);
    await a;
    ports.break("keys");
    expect(await art.expire()).toMatchObject({ ok: false, code: "unavailable" });
    expect(await art.measure()).toMatchObject({ ok: false, code: "unavailable" });
  });
});

describe("clearing and measuring", () => {
  it("counts what is held and kept, and clears both", async () => {
    const { art, ports } = await keptOver(2);
    expect(await art.measure()).toEqual({
      ok: true,
      value: { held: 2, heldBytes: 300, kept: 2, keptBytes: 300 },
    });
    expect(await art.clear()).toEqual({ ok: true, value: undefined });
    expect(ports.names()).toEqual([]);
    expect(art.peek(cover(1))).toBeUndefined();
    ports.flush();
    expect(ports.live()).toEqual([]);
    expect(await art.measure()).toEqual({
      ok: true,
      value: { held: 0, heldBytes: 0, kept: 0, keptBytes: 0 },
    });
  });

  it("does not keep a download that ends after the clear", async () => {
    const { art, ports } = start();
    const asked = art.ask(cover(1));
    await art.clear();
    await asked;
    await settle();
    expect(ports.kept("data-art-1")).toEqual([]);
  });

  it("answers unavailable when the box cannot be removed", async () => {
    const { art, ports } = start();
    ports.break("remove");
    expect(await art.clear()).toMatchObject({ ok: false, code: "unavailable" });
  });
});

describe("ending", () => {
  it("revokes at once and passes every later address through", async () => {
    const { art, ports } = start();
    await art.ask(cover(1));
    const late = art.ask(cover(2));
    art.end();
    expect(ports.live()).toEqual([]);
    expect(await late).toBe(cover(2));
    expect(art.peek(cover(1))).toBeUndefined();
    expect(await art.ask(cover(1))).toBe(cover(1));
    expect(await art.warm()).toBe(0);
    await settle();
    expect(ports.live()).toEqual([]);
  });

  it("leaves the disk alone after the end", async () => {
    const { art, ports } = await keptOver(2);
    art.end();
    ports.break("keys");
    ports.break("remove");
    expect(await art.expire()).toEqual({ ok: true, value: 0 });
    expect(await art.clear()).toEqual({ ok: true, value: undefined });
    expect(await art.measure()).toEqual({
      ok: true,
      value: { held: 0, heldBytes: 0, kept: 0, keptBytes: 0 },
    });
    ports.heal();
    expect(ports.kept("data-art-1")).toEqual([cover(1), cover(2)]);
  });

  it("stops a warm that is under way", async () => {
    const { open } = await keptOver(2);
    const next = open();
    const warming = next.warm();
    next.end();
    expect(await warming).toBe(0);
  });
});

describe("opening", () => {
  it("passes every address through without ports", async () => {
    const art = openArt({ origins: [ORIGIN], ports: undefined, name: "covers" });
    expect(art.name).toBe("covers");
    expect(art.peek(cover(1))).toBeUndefined();
    expect(await art.ask(cover(1))).toBe(cover(1));
    art.keep(cover(1));
    expect(await art.warm()).toBe(0);
    expect(await art.expire()).toEqual({ ok: true, value: 0 });
    expect(await art.clear()).toEqual({ ok: true, value: undefined });
    expect((await art.measure()).ok).toBe(true);
    art.end();
  });

  it("refuses a bad name, origin or limit", () => {
    const ports = memoryArtPorts();
    const open = (options: object) => () => openArt({ origins: [ORIGIN], ports, ...options });
    expect(open({ name: "a b" })).toThrow(expect.objectContaining({ code: "invalid-key" }));
    expect(open({ name: "" })).toThrow(expect.objectContaining({ code: "invalid-key" }));
    for (const origin of ["ftp://x.example.com", `${ORIGIN}/path`, "https://"]) {
      expect(open({ origins: [origin] })).toThrow(
        expect.objectContaining({ code: "bad-value", params: { origin } }),
      );
    }
    for (const limits of [{ held: 0 }, { kept: 1.5 }, { imageBytes: ART_LIMITS.heldBytes + 1 }]) {
      expect(open({ limits })).toThrow(expect.objectContaining({ code: "bad-value" }));
    }
  });
});
