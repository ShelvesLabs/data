import { fail, type Outcome, succeed } from "./errors";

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

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function readCapped(reader: ChunkReader, cap: number): Promise<Outcome<Uint8Array>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    const value = chunk.value ?? new Uint8Array();
    size += value.length;
    if (size > cap) return reader.cancel().then(() => fail("too-large", { size }));
    chunks.push(value);
  }
  return succeed(concatBytes(chunks));
}

async function transformBytes(
  Stream: Transform,
  format: Format,
  data: Uint8Array,
  cap: number,
): Promise<Outcome<Uint8Array>> {
  const stream = new Stream(format);
  const writer = stream.writable.getWriter();
  // The reader may stop first; these rejections say nothing new.
  writer.write(data).catch(() => undefined);
  writer.close().catch(() => undefined);
  try {
    return await readCapped(stream.readable.getReader(), cap);
  } catch {
    return fail("bad-entry", { reason: "deflate" });
  }
}

export function inflate(
  data: Uint8Array,
  cap: number,
  format: Format,
): Promise<Outcome<Uint8Array>> {
  const Stream = platform.DecompressionStream;
  if (!Stream) return Promise.resolve(fail("unavailable", { reason: "deflate" }));
  return transformBytes(Stream, format, data, cap);
}

export async function deflate(data: Uint8Array): Promise<Uint8Array | undefined> {
  const Stream = platform.CompressionStream;
  if (!Stream) return undefined;
  const packed = await transformBytes(Stream, "deflate", data, Number.POSITIVE_INFINITY);
  return packed.ok ? packed.value : undefined;
}

// fromCharCode takes a limited number of arguments.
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
