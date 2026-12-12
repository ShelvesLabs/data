// Deflate through the platform's compression streams, and base64 for bytes kept in a JSON value.
import { fail, type Outcome, succeed } from "./errors";

/** `deflate` is the zlib format, with its checksum; `deflate-raw` is the bare stream a ZIP holds. */
type Format = "deflate" | "deflate-raw";

interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
}

type Transform = new (
  format: string,
) => {
  readonly writable: {
    getWriter(): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> };
  };
  readonly readable: { getReader(): ChunkReader };
};

interface Platform {
  CompressionStream?: Transform;
  DecompressionStream?: Transform;
  btoa?: (binary: string) => string;
  atob?: (text: string) => string;
}

const platform = globalThis as unknown as Platform;

export function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function drain(reader: ChunkReader, cap: number): Promise<Outcome<Uint8Array>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const value = chunk.value ?? new Uint8Array();
    size += value.length;
    if (size > cap) return reader.cancel().then(() => fail("too-large", { size }));
    chunks.push(value);
  }
  return succeed(concat(chunks));
}

async function through(
  Stream: Transform,
  format: Format,
  data: Uint8Array,
  cap: number,
): Promise<Outcome<Uint8Array>> {
  const stream = new Stream(format);
  const writer = stream.writable.getWriter();
  // The reader may stop before the writer is done; those rejections say nothing new.
  writer.write(data).catch(() => undefined);
  writer.close().catch(() => undefined);
  try {
    return await drain(stream.readable.getReader(), cap);
  } catch {
    return fail("bad-entry", { reason: "deflate" });
  }
}

/** The bytes a deflate stream holds, up to `cap` of them. */
export function inflate(
  data: Uint8Array,
  cap: number,
  format: Format,
): Promise<Outcome<Uint8Array>> {
  const Stream = platform.DecompressionStream;
  if (!Stream) return Promise.resolve(fail("unavailable", { reason: "deflate" }));
  return through(Stream, format, data, cap);
}

/** The bytes deflated in the zlib format, or `undefined` where the platform cannot. */
export async function deflate(data: Uint8Array): Promise<Uint8Array | undefined> {
  const Stream = platform.CompressionStream;
  if (!Stream) return undefined;
  const packed = await through(Stream, "deflate", data, Number.POSITIVE_INFINITY);
  return packed.ok ? packed.value : undefined;
}

// btoa and atob take one character per byte, and fromCharCode a bounded count of arguments.
const PART = 0x8000;

export function toBase64(bytes: Uint8Array): string | undefined {
  if (!platform.btoa) return undefined;
  let binary = "";
  for (let at = 0; at < bytes.length; at += PART)
    binary += String.fromCharCode(...bytes.subarray(at, at + PART));
  return platform.btoa(binary);
}

export function fromBase64(text: string): Uint8Array | undefined {
  try {
    const binary = platform.atob?.(text);
    return binary === undefined ? undefined : Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
}
