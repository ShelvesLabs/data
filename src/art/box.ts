import type { ArtLimits } from "./limits";
import type { ArtBlob, ArtBox, ArtPorts, ArtResponse } from "./ports";

const KEPT_AT = "x-art-kept-at";
const BYTES = "x-art-bytes";

export interface Kept {
  readonly address: string;
  readonly at: number;
  readonly bytes: number;
}

export const readKept = (address: string, response: ArtResponse): Kept => ({
  address,
  at: Number(response.headers.get(KEPT_AT)) || 0,
  bytes: Number(response.headers.get(BYTES)) || 0,
});

export const buildKeptResponse = <B extends ArtBlob>(ports: ArtPorts<B>, blob: B, at: number) =>
  ports.respond(blob, {
    "content-type": blob.type,
    [KEPT_AT]: String(at),
    [BYTES]: String(blob.size),
  });

export async function listKept(box: ArtBox): Promise<Kept[]> {
  const keys = await box.keys();
  const read = async ({ url }: { readonly url: string }) => {
    const response = await box.match(url);
    return response ? [readKept(url, response)] : [];
  };
  const list = (await Promise.all(keys.map(read))).flat();
  // A box lists its oldest first; reversed, equal times stay newest first through the sort.
  return list.reverse().sort((a, b) => b.at - a.at);
}

export function findSurplus(list: readonly Kept[], limits: ArtLimits, now: number): Kept[] {
  let count = 0;
  let bytes = 0;
  return list.filter((kept) => {
    if (now - kept.at > limits.keptFor) return true;
    count += 1;
    bytes += kept.bytes;
    return count > limits.kept || bytes > limits.keptBytes;
  });
}

export const sumBytes = (list: readonly Kept[]) => list.reduce((sum, kept) => sum + kept.bytes, 0);
