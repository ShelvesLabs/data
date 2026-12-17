import type { ArtLimits } from "./limits";
import type { ArtBlob, ArtPorts } from "./ports";

export interface Held<B extends ArtBlob> {
  // Reading an image marks it as just shown.
  get(address: string): string | undefined;
  has(address: string): boolean;
  hold(address: string, blob: B): string;
  // `now` revokes at once, for a store that stops.
  release(now: boolean): void;
  readonly count: number;
  readonly bytes: number;
}

interface Entry {
  readonly url: string;
  readonly bytes: number;
}

export function heldImages<B extends ArtBlob>(ports: ArtPorts<B>, limits: ArtLimits): Held<B> {
  const entries = new Map<string, Entry>();
  let bytes = 0;

  const revoke = (url: string, now: boolean) => {
    const { later } = ports;
    if (now || !later) ports.urls.revokeObjectURL(url);
    else later(() => ports.urls.revokeObjectURL(url), limits.revokeAfter);
  };
  const remove = (address: string, entry: Entry) => {
    entries.delete(address);
    bytes -= entry.bytes;
    revoke(entry.url, false);
  };
  const over = () => entries.size > limits.held || bytes > limits.heldBytes;
  const trim = () => {
    for (const [address, entry] of entries) {
      if (!over()) return;
      remove(address, entry);
    }
  };

  return {
    get(address) {
      const entry = entries.get(address);
      if (!entry) return undefined;
      entries.delete(address);
      entries.set(address, entry);
      return entry.url;
    },
    has: (address) => entries.has(address),
    hold(address, blob) {
      const known = this.get(address);
      if (known) return known;
      const url = ports.urls.createObjectURL(blob);
      entries.set(address, { url, bytes: blob.size });
      bytes += blob.size;
      trim();
      return url;
    },
    release(now) {
      for (const entry of entries.values()) revoke(entry.url, now);
      entries.clear();
      bytes = 0;
    },
    get count() {
      return entries.size;
    },
    get bytes() {
      return bytes;
    },
  };
}
