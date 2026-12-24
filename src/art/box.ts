import type { ArtLimits } from "./limits";
import type { ArtBlob, ArtBox, ArtPorts, ArtResponse } from "./ports";

const KEPT_AT = "x-art-kept-at";
const BYTES = "x-art-bytes";

export interface Kept {
  readonly address: string;
  readonly at: number;
  readonly bytes: number;
}

// A response kept without the headers reads as kept at the epoch, so the next expiry removes it.
export const keptOf = (address: string, response: ArtResponse): Kept => ({
  address,
  at: Number(response.headers.get(KEPT_AT)) || 0,
  bytes: Number(response.headers.get(BYTES)) || 0,
});

export const keptResponse = <B extends ArtBlob>(ports: ArtPorts<B>, blob: B, at: number) =>
  ports.respond(blob, {
    "content-type": blob.type,
    [KEPT_AT]: String(at),
    [BYTES]: String(blob.size),
  });

export async function keptList(box: ArtBox): Promise<Kept[]> {
  const keys = await box.keys();
  const read = async ({ url }: { readonly url: string }) => {
    const response = await box.match(url);
    return response ? [keptOf(url, response)] : [];
  };
  const list = (await Promise.all(keys.map(read))).flat();
  // The box lists what entered first, first: turned around, copies kept at the same instant stay
  // newest first through the sort.
  return list.reverse().sort((a, b) => b.at - a.at);
}

// Too old goes first; the rest leaves oldest first, past the count or the bytes.
export function surplus(list: readonly Kept[], limits: ArtLimits, now: number): Kept[] {
  let count = 0;
  let bytes = 0;
  return list.filter((kept) => {
    if (now - kept.at > limits.keptFor) return true;
    count += 1;
    bytes += kept.bytes;
    return count > limits.kept || bytes > limits.keptBytes;
  });
}

export const total = (list: readonly Kept[]) => list.reduce((sum, kept) => sum + kept.bytes, 0);
