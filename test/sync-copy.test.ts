import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { type CopyCodec, sharedCopy, type SharedCopyOptions } from "../src/sync/index";
import { manualClock, memoryCopyTransport } from "../src/testing/index";
import { unwrap } from "./helpers";

const KEY = "notes";

function open(options: Partial<SharedCopyOptions<string>> & { stated?: number } = {}) {
  const transport = memoryCopyTransport(options.stated ? { ceiling: options.stated } : {});
  const clock = manualClock({ at: 100 });
  const copy = sharedCopy<string>({ transport, key: KEY, ceiling: 1_000, clock, ...options });
  const send = async (value: string, replace = false) =>
    copy.write(unwrap(await copy.fit(value)), { replace });
  return { transport, clock, copy, send };
}

const zipped: CopyCodec<string> = {
  encode: async (at, value) => gzipSync(`${at}:${value}`).toString("base64"),
  decode: async (text) => {
    const [at, value] = gunzipSync(Buffer.from(text, "base64")).toString().split(":");
    return { at: Number(at), value: value ?? "" };
  },
};

const summed: CopyCodec<string> = {
  encode: (at, value) => JSON.stringify([at, value, value.length]),
  decode: (text) => {
    const [at, value, sum] = JSON.parse(text);
    return sum === value.length ? { at, value } : undefined;
  },
};

describe("the shared copy", () => {
  it("keeps the time and the value as one text", async () => {
    const { transport, copy, send } = open();
    expect(await send("rye")).toEqual({ ok: true, value: 100 });
    expect(transport.texts.get(KEY)).toBe('{"at":100,"value":"rye"}');
    expect(await copy.read()).toEqual({ ok: true, value: { at: 100, value: "rye" } });
  });

  it("takes a codec that answers later", async () => {
    const { transport, copy, send } = open({ codec: zipped });
    expect(await send("rye")).toEqual({ ok: true, value: 100 });
    expect(transport.texts.get(KEY)).not.toContain("rye");
    expect(await copy.read()).toEqual({ ok: true, value: { at: 100, value: "rye" } });
  });

  it("costs one read to read, and one write and one read to write after it", async () => {
    const { transport, copy, send } = open();
    await copy.read();
    expect(transport.calls).toEqual(["read"]);
    await send("rye");
    expect(transport.calls).toEqual(["read", "write", "read"]);
  });
});

describe("a read without a copy", () => {
  it("says that nothing is there, or that the transport failed", async () => {
    const { transport, copy } = open();
    expect(await copy.read()).toEqual({ ok: false, reason: "absent" });
    transport.break("read");
    expect(await copy.read()).toEqual({ ok: false, reason: "failed" });
    expect(transport.calls).toEqual(["read", "read"]);
  });

  it.each([
    "",
    "rye",
    "null",
    "7",
    '{"at":100,"value":"ry',
    '{"at":"100","value":1}',
    '{"at":100}',
  ])("calls %j unreadable and leaves it there", async (text) => {
    const { transport, copy } = open();
    transport.texts.set(KEY, text);
    expect(await copy.read()).toEqual({ ok: false, reason: "unreadable" });
    expect(transport.texts.get(KEY)).toBe(text);
    expect(transport.calls).toEqual(["read"]);
  });

  it("calls unreadable a text whose sum does not match", async () => {
    const { transport, copy } = open({ codec: summed });
    transport.texts.set(KEY, '[100,"rye",4]');
    expect(await copy.read()).toEqual({ ok: false, reason: "unreadable" });
  });
});

describe("the ceiling", () => {
  const length = (value: string) => JSON.stringify({ at: 100, value }).length;

  it("is the transport's before the caller's", async () => {
    const { copy } = open({ stated: length("rye"), ceiling: 1_000 });
    expect(await copy.fit("rye")).toMatchObject({ ok: true, value: { version: 0 } });
    expect(await copy.fit("rye!")).toEqual({
      ok: false,
      code: "too-large",
      params: { size: length("rye!"), ceiling: length("rye") },
    });
  });

  it("takes the first smaller version that fits", async () => {
    const { copy } = open({ ceiling: length("four") });
    const fitted = unwrap(await copy.fit("longest", "longer", "four", "one"));
    expect(fitted).toEqual({ at: 100, text: '{"at":100,"value":"four"}', version: 2 });
  });

  it("answers the first version's length when none fits, and writes nothing", async () => {
    const { transport, copy } = open({ ceiling: 5 });
    expect(await copy.fit("longest", "four")).toMatchObject({
      params: { size: length("longest"), ceiling: 5 },
    });
    expect(transport.calls).toEqual(["read"]);
  });

  it.each([undefined, 0, 1.5, Number.POSITIVE_INFINITY])("refuses %s", (ceiling) => {
    const transport = memoryCopyTransport();
    expect(() => sharedCopy({ transport, key: KEY, ceiling })).toThrow(
      expect.objectContaining({ code: "bad-value", params: { limit: "ceiling" } }),
    );
  });
});

describe("a write", () => {
  it.each([
    ["another time", () => '{"at":99,"value":"rye"}'],
    ["its text cut short", (text: string) => text.slice(0, 9)],
    ["nothing", () => undefined],
  ])("does not count when the place gives back %s", async (_, change) => {
    const { transport, send } = open();
    transport.alter(change);
    expect(await send("rye")).toEqual({ ok: false, code: "unconfirmed", params: {} });
  });

  it.each([
    ["no-space", "no-space"],
    [undefined, "unavailable"],
  ] as const)("refused with %s answers %s", async (code, answered) => {
    const { transport, send } = open();
    transport.break("write", code);
    expect(await send("rye")).toEqual({ ok: false, code: answered, params: {} });
    expect(transport.texts.size).toBe(0);
  });

  it("carries the time its text was fitted", async () => {
    const { clock, copy } = open();
    const fitted = unwrap(await copy.fit("rye"));
    clock.advance(50);
    expect(await copy.write(fitted)).toEqual({ ok: true, value: 100 });
  });
});

describe("a check made right before a write", () => {
  // The place keeps one text for each account, and gives the one of the account in use.
  function accounts() {
    const inner = memoryCopyTransport();
    const place = { account: "first" };
    const transport = {
      read: async () => inner.read(place.account),
      write: async (_: string, text: string) => inner.write(place.account, text),
    };
    return { place, texts: inner.texts, copy: open({ transport }).copy };
  }

  it("holds until the text is sent, with or without a read before it", async () => {
    for (const reads of [true, false]) {
      const { place, texts, copy } = accounts();
      if (reads) await copy.read();
      const fitted = unwrap(await copy.fit("rye"));
      expect(place.account).toBe("first");
      const writing = copy.write(fitted);
      place.account = "second";
      await writing;
      expect([...texts.keys()]).toEqual(["first"]);
    }
  });

  it("is not needed when nothing was ever read: nothing is sent", async () => {
    const { texts, copy } = accounts();
    const text = '{"at":100,"value":"rye"}';
    const refused = { ok: false, code: "unreadable", params: {} };
    expect(await copy.write({ at: 100, text, version: 0 })).toEqual(refused);
    expect(texts.size).toBe(0);
  });
});

describe("a copy that does not read", () => {
  const NEWER = '{"format":2,"body":"rye"}';
  const refused = { ok: false, code: "unreadable", params: {} };

  it("is not written over, even by the first write with no read before it", async () => {
    const { transport, send } = open();
    transport.texts.set(KEY, NEWER);
    expect(await send("oat")).toEqual(refused);
    expect(await send("oat")).toEqual(refused);
    expect(transport.texts.get(KEY)).toBe(NEWER);
    expect(transport.calls).not.toContain("write");
  });

  it("stops holding the key once a read finds a copy, or none", async () => {
    const { transport, copy, send } = open();
    for (const text of ['{"at":90,"value":"rye"}', undefined]) {
      transport.texts.set(KEY, NEWER);
      await copy.read();
      expect(await send("oat")).toEqual(refused);
      transport.texts.delete(KEY);
      if (text) transport.texts.set(KEY, text);
      await copy.read();
      expect(await send("oat")).toEqual({ ok: true, value: 100 });
    }
  });

  it("is written over when it came after the last read", async () => {
    const { transport, copy, send } = open();
    await copy.read();
    transport.texts.set(KEY, NEWER);
    expect(await send("oat")).toEqual({ ok: true, value: 100 });
  });

  it("gives way when the caller replaces it", async () => {
    const { transport, copy, send } = open();
    transport.texts.set(KEY, NEWER);
    await copy.read();
    expect(await send("oat", true)).toEqual({ ok: true, value: 100 });
    expect(await send("rye")).toEqual({ ok: true, value: 100 });
  });

  it("holds the key while the transport cannot read it", async () => {
    const { transport, copy, send } = open();
    transport.break("read", "no-access");
    await copy.read();
    expect(await send("oat")).toEqual({ ok: false, code: "no-access", params: {} });
    transport.heal();
    await copy.read();
    expect(await send("oat")).toEqual({ ok: true, value: 100 });
  });

  it("holds nothing when it is an empty text", async () => {
    const { transport, send } = open();
    transport.texts.set(KEY, "");
    expect(await send("oat")).toEqual({ ok: true, value: 100 });
  });

  it("holds nothing when it is this device's own text cut by the place", async () => {
    const { transport, copy, send } = open();
    transport.alter((text) => text.slice(0, 24));
    expect(await send("longest")).toMatchObject({ code: "unconfirmed" });
    expect(await copy.read()).toEqual({ ok: false, reason: "unreadable" });
    expect(await send("rye")).toEqual({ ok: true, value: 100 });
  });
});

it("tells no failure with a part of the value", async () => {
  const { transport, copy } = open();
  const secret = "low orbit";
  const answers: unknown[] = [];
  transport.texts.set(KEY, `{"value":"${secret}"`);
  answers.push(await copy.read());
  answers.push(await sharedCopy({ transport, key: KEY, ceiling: 4 }).fit(secret));
  const fitted = unwrap(await copy.fit(secret));
  answers.push(await copy.write(fitted));
  transport.write = (_, text) => Promise.reject(new Error(text));
  answers.push(await copy.write(fitted, { replace: true }));
  expect(answers).toHaveLength(4);
  expect(JSON.stringify(answers)).not.toContain(secret);
});
