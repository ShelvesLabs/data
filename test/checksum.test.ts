import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256 } from "../src/checksum";
import { encodeUtf8, utf8 } from "../src/text";

const node = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

describe("sha256", () => {
  it("gives the published digests", () => {
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("agrees with the platform's digest across block sizes and scripts", () => {
    const texts = ["a".repeat(55), "b".repeat(56), "c".repeat(64), "ação 日本 🎮".repeat(40)];
    expect(texts.map(sha256)).toEqual(texts.map(node));
  });
});

describe("utf8", () => {
  it("gives the platform's bytes when encoded here too, across scripts", () => {
    const texts = ["", "plain", "ação", "日本語", "🎮 and 😀", "\u007f\u0080\u07ff\u0800\uffff"];
    expect(texts.map(encodeUtf8)).toEqual(texts.map(utf8));
    expect(texts.map((text) => [...utf8(text)])).toEqual(
      texts.map((text) => [...Buffer.from(text, "utf8")]),
    );
  });
});
