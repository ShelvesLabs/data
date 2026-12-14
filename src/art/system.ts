import type { ArtBlob, ArtBoxes, ArtFetch, ArtPorts, ArtResponse, ObjectUrls } from "./ports";

interface Platform {
  fetch: ArtFetch;
  URL: Partial<ObjectUrls>;
  Response: new (body: ArtBlob, init: { headers: Record<string, string> }) => ArtResponse;
  caches?: ArtBoxes;
  setTimeout?: (run: () => void, milliseconds: number) => unknown;
}

/**
 * The platform's download, object addresses, responses, boxes on disk and timer, when it has the
 * first three; `undefined` otherwise, so a store opened with it passes every address through.
 */
export function systemArtPorts(): ArtPorts | undefined {
  const place = globalThis as unknown as Partial<Platform>;
  const { fetch, URL: urls, Response, caches, setTimeout } = place;
  if (!fetch || !urls?.createObjectURL || !urls.revokeObjectURL || !Response) return undefined;
  return {
    fetch: (address, init) => fetch(address, init),
    urls: urls as ObjectUrls,
    respond: (blob, headers) => new Response(blob, { headers: { ...headers } }),
    ...(caches ? { boxes: caches } : {}),
    ...(setTimeout ? { later: (run, milliseconds) => void setTimeout(run, milliseconds) } : {}),
  };
}
