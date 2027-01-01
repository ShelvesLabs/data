import type { ErrorCode } from "../errors";
import type { CopyTransport } from "../ports";

export type CopyCall = "read" | "write";

export interface MemoryCopyOptions {
  readonly ceiling?: number;
}

export interface MemoryCopyTransport extends CopyTransport {
  readonly texts: Map<string, string>;
  readonly calls: readonly CopyCall[];
  hold(call: CopyCall): () => void;
  break(call: CopyCall, code?: ErrorCode): void;
  alter(change: (text: string) => string | undefined): void;
  heal(): void;
}

const refusal = (call: CopyCall, code?: ErrorCode) =>
  Object.assign(new Error(call), code ? { code } : {});

export function memoryCopyTransport(options: MemoryCopyOptions = {}): MemoryCopyTransport {
  const texts = new Map<string, string>();
  const calls: CopyCall[] = [];
  const gates = new Map<CopyCall, Promise<void>>();
  const broken = new Map<CopyCall, Error>();
  const keepText = (text: string): string | undefined => text;
  let kept = keepText;

  async function startCall(call: CopyCall): Promise<void> {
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
      await startCall("read");
      return texts.get(key);
    },
    write: async (key, text) => {
      await startCall("write");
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
      kept = keepText;
    },
  };
}
