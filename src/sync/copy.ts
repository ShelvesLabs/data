import { DataError, done, type Failure, fail, failureOf, type Outcome, succeed } from "../errors";
import type { Clock, CopyTransport } from "../ports";
import { systemClock } from "../system";

/**
 * What a copy holds.
 *
 * @since 0.2.0
 */
export interface Copied<T> {
  /** The time the copy was written, in milliseconds since the epoch. */
  readonly at: number;
  /** The value two or more devices share. */
  readonly value: T;
}

/**
 * Turns a time and a value into the copy's text and back, at once or later. One that expands a
 * compressed text sets its own limit on what comes out.
 *
 * @since 0.2.0
 */
export interface CopyCodec<T> {
  /** The text for a value written at a time. */
  encode(at: number, value: T): string | Promise<string>;
  /** What the text holds; `undefined` or a throw for one it does not take. */
  decode(text: string): Copied<T> | undefined | Promise<Copied<T> | undefined>;
}

/**
 * Why a read gave no copy: nothing under the key, a text the codec does not take, such as one of a
 * newer version, or a transport that failed.
 *
 * @since 0.2.0
 */
export type CopyMissing = "absent" | "unreadable" | "failed";

/**
 * What a read gives: the copy, or why there is none.
 *
 * @since 0.2.0
 */
export type CopyRead<T> =
  | { readonly ok: true; readonly value: Copied<T> }
  | { readonly ok: false; readonly reason: CopyMissing };

/**
 * A text within the ceiling, ready to write.
 *
 * @since 0.2.0
 */
export interface FittedCopy {
  /** The time in the text. */
  readonly at: number;
  /** The text, `text.length` within the ceiling. */
  readonly text: string;
  /** Which version it holds: 0 for the value, 1 for the first smaller one, and so on. */
  readonly version: number;
}

/**
 * How {@link SharedCopy.write} treats what is under the key.
 *
 * @since 0.2.0
 */
export interface CopyWriteOptions {
  /** Writes even over a copy that could not be read, which is lost. */
  readonly replace?: boolean;
}

/**
 * Where a {@link sharedCopy} is kept and how it is written.
 *
 * @since 0.2.0
 */
export interface SharedCopyOptions<T> {
  /** Reads and writes the text. */
  readonly transport: CopyTransport;
  /** The key the devices share. */
  readonly key: string;
  /** The longest text to write, in UTF-16 code units, for a transport that states none. */
  readonly ceiling?: number;
  /** The text's form; the JSON object `{ "at", "value" }` when left out. */
  readonly codec?: CopyCodec<T>;
  /** Gives the time of a write; the system's clock when left out. */
  readonly clock?: Pick<Clock, "now">;
}

/**
 * One text two or more devices share under a key.
 *
 * @since 0.2.0
 */
export interface SharedCopy<T> {
  /** The copy as it is now, or why there is none. Never throws, and changes nothing. */
  read(): Promise<CopyRead<T>>;
  /**
   * The text of the value, or of the first smaller version that fits the ceiling. When none does,
   * `too-large` with the `size` of the value's text and the `ceiling`. Reads the copy first when
   * nothing was read yet.
   */
  fit(value: T, ...smaller: readonly T[]): Promise<Outcome<FittedCopy>>;
  /**
   * Writes the text and reads it back, answering its time; `unconfirmed` when another text comes
   * back. The text goes to the transport within the call, so a check made right before it, such as
   * the `still` of a pass, holds for the write.
   *
   * A key whose last read was `unreadable` or `failed`, or that was never read, is left as it is,
   * with the code `unreadable` or the transport's, until a read finds a copy or none there, or the
   * caller chooses to `replace` it. An empty text, or what the place left of the last text this
   * device wrote, does not hold the write.
   *
   * Only the last read is known: a copy that came after it is written over, readable or not. Read
   * in every pass, and again when the account changes.
   */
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

async function decoded<T>(codec: CopyCodec<T>, text: string): Promise<Copied<T> | undefined> {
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
  const value = await decoded(codec, text);
  return { text, found: value ? { ok: true, value } : missing("unreadable") };
}

async function firstFitting<T>(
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

function ceilingOf<T>({ transport, ceiling }: SharedCopyOptions<T>): number {
  const longest = transport.ceiling ?? ceiling ?? 0;
  if (!Number.isSafeInteger(longest) || longest < 1)
    throw new DataError("bad-value", { limit: "ceiling" });
  return longest;
}

/**
 * Opens the copy two or more devices share under one key. Each device keeps the whole merged value
 * as its own too, and writes again when the copy differs from it: two may write at the same
 * moment, and the later write replaces the other. Leave every secret out of the value.
 *
 * @throws {DataError} `bad-value` when neither the transport nor the options give a ceiling.
 *
 * @since 0.2.0
 *
 * @example
 * ```ts
 * import { mergeEntries, sameValue, sharedCopy } from "@shelveslabs/data/sync";
 *
 * const copy = sharedCopy<Note[]>({ transport, key: "notes", ceiling: 100_000 });
 * const theirs = await copy.read();
 * const merged = theirs.ok ? mergeEntries(own, theirs.value.value) : own;
 * if (!theirs.ok || !sameValue(theirs.value.value, merged)) {
 *   const fitted = await copy.fit(merged);
 *   if (fitted.ok) await copy.write(fitted.value);
 * }
 * ```
 */
export function sharedCopy<T>(options: SharedCopyOptions<T>): SharedCopy<T> {
  const { transport, key, codec = plainCodec<T>(), clock = systemClock() } = options;
  const ceiling = ceilingOf(options);
  let looked = false;
  let held: Failure | undefined = fail("unreadable");
  let written = "";

  // An empty text, or what is left of this device's own once its place cut it, is nobody's copy.
  const worthKeeping = ({ found, text }: Look<T>) =>
    !found.ok && text !== undefined && !written.startsWith(text);

  async function read(): Promise<CopyRead<T>> {
    looked = true;
    try {
      const look = await lookUp(transport, key, codec);
      held = worthKeeping(look) ? fail("unreadable") : undefined;
      return look.found;
    } catch (error) {
      held = failureOf(error);
      return missing("failed");
    }
  }

  async function fit(...versions: readonly T[]): Promise<Outcome<FittedCopy>> {
    if (!looked) await read();
    return firstFitting(codec, clock.now(), versions, ceiling);
  }

  async function put(text: string): Promise<Outcome> {
    written = text;
    try {
      await transport.write(key, text);
      return done;
    } catch (error) {
      return failureOf(error);
    }
  }

  async function confirmed(at: number): Promise<Outcome<number>> {
    const back = await read();
    return back.ok && back.value.at === at ? succeed(at) : fail("unconfirmed");
  }

  return {
    read,
    fit,
    write: async ({ at, text }, { replace = false } = {}) => {
      // No wait before the transport's call: the account may change in one.
      const refused = replace ? undefined : held;
      const sent = refused ?? (await put(text));
      return sent.ok ? confirmed(at) : sent;
    },
  };
}
