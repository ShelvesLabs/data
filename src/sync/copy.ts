import { DataError, done, type Failure, fail, failureOf, type Outcome, succeed } from "../errors";
import type { Clock, CopyTransport } from "../ports";
import { systemClock } from "../system";

export interface Copied<T> {
  readonly at: number;
  readonly value: T;
}

export interface CopyCodec<T> {
  encode(at: number, value: T): string | Promise<string>;
  decode(text: string): Copied<T> | undefined | Promise<Copied<T> | undefined>;
}

export type CopyMissing = "absent" | "unreadable" | "failed";

export type CopyRead<T> =
  | { readonly ok: true; readonly value: Copied<T> }
  | { readonly ok: false; readonly reason: CopyMissing };

export interface FittedCopy {
  readonly at: number;
  readonly text: string;
  /** 0 for the value, 1 for the first smaller one, and so on. */
  readonly version: number;
}

export interface CopyWriteOptions {
  readonly replace?: boolean;
}

export interface SharedCopyOptions<T> {
  readonly transport: CopyTransport;
  readonly key: string;
  readonly ceiling?: number;
  readonly codec?: CopyCodec<T>;
  readonly clock?: Pick<Clock, "now">;
}

export interface SharedCopy<T> {
  read(): Promise<CopyRead<T>>;
  fit(value: T, ...smaller: readonly T[]): Promise<Outcome<FittedCopy>>;
  /** Refused while the last read found a copy it could not read, unless `replace` is set. */
  write(fitted: FittedCopy, options?: CopyWriteOptions): Promise<Outcome<number>>;
}

const missing = (reason: CopyMissing) => ({ ok: false, reason }) as const;

const plainCodec = <T>(): CopyCodec<T> => ({
  encode: (at, value) => JSON.stringify({ at, value }),
  decode: (text) => {
    const copy: Partial<Copied<T>> | null = JSON.parse(text);
    return typeof copy?.at === "number" && "value" in copy ? (copy as Copied<T>) : undefined;
  },
});

async function tryDecode<T>(codec: CopyCodec<T>, text: string): Promise<Copied<T> | undefined> {
  try {
    return await codec.decode(text);
  } catch {
    return undefined;
  }
}

interface Look<T> {
  readonly found: CopyRead<T>;
  readonly text?: string;
}

async function lookUp<T>(
  transport: CopyTransport,
  key: string,
  codec: CopyCodec<T>,
): Promise<Look<T>> {
  const text = await transport.read(key);
  if (text === undefined) return { found: missing("absent") };
  const value = await tryDecode(codec, text);
  return { text, found: value ? { ok: true, value } : missing("unreadable") };
}

async function encodeFitting<T>(
  codec: CopyCodec<T>,
  at: number,
  versions: readonly T[],
  ceiling: number,
): Promise<Outcome<FittedCopy>> {
  let size = 0;
  for (const [version, value] of versions.entries()) {
    const text = await codec.encode(at, value);
    if (text.length <= ceiling) return succeed({ at, text, version });
    size ||= text.length;
  }
  return fail("too-large", { size, ceiling });
}

function checkCeiling<T>({ transport, ceiling }: SharedCopyOptions<T>): number {
  const longest = transport.ceiling ?? ceiling ?? 0;
  if (!Number.isSafeInteger(longest) || longest < 1)
    throw new DataError("bad-value", { limit: "ceiling" });
  return longest;
}

export function sharedCopy<T>(options: SharedCopyOptions<T>): SharedCopy<T> {
  const { transport, key, codec = plainCodec<T>(), clock = systemClock() } = options;
  const ceiling = checkCeiling(options);
  let hasRead = false;
  let refusal: Failure | undefined = fail("unreadable");
  let written = "";

  // An empty text, or this device's own cut short by the place, is nobody's copy.
  const isForeignCopy = ({ found, text }: Look<T>) =>
    !found.ok && text !== undefined && !written.startsWith(text);

  async function read(): Promise<CopyRead<T>> {
    hasRead = true;
    try {
      const look = await lookUp(transport, key, codec);
      refusal = isForeignCopy(look) ? fail("unreadable") : undefined;
      return look.found;
    } catch (error) {
      refusal = failureOf(error);
      return missing("failed");
    }
  }

  async function fit(...versions: readonly T[]): Promise<Outcome<FittedCopy>> {
    if (!hasRead) await read();
    return encodeFitting(codec, clock.now(), versions, ceiling);
  }

  async function send(text: string): Promise<Outcome> {
    written = text;
    try {
      await transport.write(key, text);
      return done;
    } catch (error) {
      return failureOf(error);
    }
  }

  async function confirmWrite(at: number): Promise<Outcome<number>> {
    const back = await read();
    return back.ok && back.value.at === at ? succeed(at) : fail("unconfirmed");
  }

  return {
    read,
    fit,
    write: async ({ at, text }, { replace = false } = {}) => {
      // Nothing may be awaited before the transport's call: the account could change meanwhile.
      const refused = replace ? undefined : refusal;
      const sent = refused ?? (await send(text));
      return sent.ok ? confirmWrite(at) : sent;
    },
  };
}
