// Values travel as JSON text: a copy through the text is a deep clone, and its UTF-8 length is
// what a store keeps.

export const copy = (value: unknown): unknown =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function encodePoint(point: number): number[] {
  const tail = (shift: number) => 0x80 | ((point >> shift) & 0x3f);
  if (point < 0x80) return [point];
  if (point < 0x800) return [0xc0 | (point >> 6), tail(0)];
  if (point < 0x10000) return [0xe0 | (point >> 12), tail(6), tail(0)];
  return [0xf0 | (point >> 18), tail(12), tail(6), tail(0)];
}

/** A text's UTF-8 bytes, encoded here, for a platform without a text encoder. */
export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of text) bytes.push(...encodePoint(char.codePointAt(0) ?? 0));
  return Uint8Array.from(bytes);
}

interface Encoder {
  encode(text: string): Uint8Array;
}

const { TextEncoder: Platform } = globalThis as { TextEncoder?: new () => Encoder };
const encoder: Encoder = Platform ? new Platform() : { encode: encodeUtf8 };

export const utf8 = (text: string): Uint8Array => encoder.encode(text);

export const byteLength = (text: string): number => utf8(text).length;

/** JSON with keys sorted and no extra space, so one value always gives the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
}

export const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
