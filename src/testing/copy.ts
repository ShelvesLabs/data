import type { ErrorCode } from "../errors";
import type { CopyTransport } from "../ports";

/**
 * A call of a copy transport that a test can hold or make fail.
 *
 * @since 0.2.0
 */
export type CopyCall = "read" | "write";

/**
 * What a {@link memoryCopyTransport} states about itself.
 *
 * @since 0.2.0
 */
export interface MemoryCopyOptions {
  /** The ceiling the transport states; none when left out. It is stated, not enforced. */
  readonly ceiling?: number;
}

/**
 * A copy transport held in memory, whose calls a test holds, fails or alters.
 *
 * @since 0.2.0
 */
export interface MemoryCopyTransport extends CopyTransport {
  /** The text under each key, for a test to read and change. */
  readonly texts: Map<string, string>;
  /** Every call made, in order. */
  readonly calls: readonly CopyCall[];
  /** Holds each later call of that kind until the answered function is called. */
  hold(call: CopyCall): () => void;
  /** Makes each later call of that kind fail, with the code when given, until `heal`. */
  break(call: CopyCall, code?: ErrorCode): void;
  /** Keeps, for each later write, what `change` makes of its text; nothing for `undefined`. */
  alter(change: (text: string) => string | undefined): void;
  /** Lets every call succeed again, and every text be kept as given. */
  heal(): void;
}

const refusal = (call: CopyCall, code?: ErrorCode) =>
  Object.assign(new Error(call), code ? { code } : {});

/**
 * A {@link MemoryCopyTransport} with no text, which any number of devices may share.
 *
 * @since 0.2.0
 */
export function memoryCopyTransport(options: MemoryCopyOptions = {}): MemoryCopyTransport {
  const texts = new Map<string, string>();
  const calls: CopyCall[] = [];
  const gates = new Map<CopyCall, Promise<void>>();
  const broken = new Map<CopyCall, Error>();
  const asGiven = (text: string): string | undefined => text;
  let kept = asGiven;

  async function reached(call: CopyCall): Promise<void> {
    calls.push(call);
    await gates.get(call);
    const error = broken.get(call);
    if (error) throw error;
  }

  return {
    ...options,
    texts,
    calls,
    read: async (key) => {
      await reached("read");
      return texts.get(key);
    },
    write: async (key, text) => {
      await reached("write");
      const left = kept(text);
      if (left === undefined) texts.delete(key);
      else texts.set(key, left);
    },
    hold: (call) => {
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      gates.set(call, gate);
      return () => {
        gates.delete(call);
        open();
      };
    },
    break: (call, code) => void broken.set(call, refusal(call, code)),
    alter: (change) => {
      kept = change;
    },
    heal: () => {
      broken.clear();
      kept = asGiven;
    },
  };
}
