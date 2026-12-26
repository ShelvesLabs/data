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
 *
 * @param page - The page whose platform it is, such as another window; the one this code runs in
 * when left out.
 */
export function systemArtPorts(page: object = globalThis): ArtPorts | undefined {
  const place = page as Partial<Platform>;
  const { fetch, URL: urls, Response, caches, setTimeout } = place;
  if (!fetch || !urls?.createObjectURL || !urls.revokeObjectURL || !Response) return undefined;
  return {
    // Called on the page: another window's functions refuse to run without it.
    fetch: (address, init) => fetch.call(place, address, init),
    urls: urls as ObjectUrls,
    respond: (blob, headers) => new Response(blob, { headers: { ...headers } }),
    ...(caches ? { boxes: caches } : {}),
    ...(setTimeout
      ? { later: (run, milliseconds) => void setTimeout.call(place, run, milliseconds) }
      : {}),
  };
}
