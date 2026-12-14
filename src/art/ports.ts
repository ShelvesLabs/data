// Shapes the platform's own objects already have, so a consumer passes them as they are. `B` is the
// platform's blob type, which only the platform makes.

/** An image's bytes as the platform holds them. */
export interface ArtBlob {
  /** Length in bytes. */
  readonly size: number;
  /** Media type, such as `image/jpeg`. */
  readonly type: string;
}

/** A response, read only for whether it succeeded, its headers and its body. */
export interface ArtResponse<B extends ArtBlob = ArtBlob> {
  /** Whether the status was in the 200s. */
  readonly ok: boolean;
  /** The response's headers. */
  readonly headers: { get(name: string): string | null };
  /** Reads the body. */
  blob(): Promise<B>;
}

/** Downloads an address without credentials. */
export type ArtFetch<B extends ArtBlob = ArtBlob> = (
  address: string,
  init: { readonly credentials: "omit" },
) => Promise<ArtResponse<B>>;

/** One named box of responses by address. */
export interface ArtBox<B extends ArtBlob = ArtBlob> {
  /** The response kept for the address, if any. */
  match(address: string): Promise<ArtResponse<B> | undefined>;
  /** Keeps a response for the address, replacing any other. */
  put(address: string, response: ArtResponse<B>): Promise<void>;
  /** Removes the address's response. */
  delete(address: string): Promise<boolean>;
  /** Every kept address, oldest first. */
  keys(): Promise<readonly { readonly url: string }[]>;
}

/** The named boxes of responses that outlive the process. */
export interface ArtBoxes<B extends ArtBlob = ArtBlob> {
  /** Opens a box, creating it when missing. */
  open(name: string): Promise<ArtBox<B>>;
  /** Removes a box with everything in it. */
  delete(name: string): Promise<boolean>;
}

/** Addresses for bytes held in memory. */
export interface ObjectUrls<B extends ArtBlob = ArtBlob> {
  /** An address that shows the bytes until revoked. */
  createObjectURL(blob: B): string;
  /** Frees the bytes behind an address. */
  revokeObjectURL(url: string): void;
}

/** What an art store needs from its place. */
export interface ArtPorts<B extends ArtBlob = ArtBlob> {
  /** Downloads an image. */
  readonly fetch: ArtFetch<B>;
  /** Gives addresses for images held in memory. */
  readonly urls: ObjectUrls<B>;
  /** Makes a response that carries an image and headers, to keep in a box. */
  readonly respond: (blob: B, headers: Readonly<Record<string, string>>) => ArtResponse<B>;
  /** The boxes on disk; without them, images are held in memory only. */
  readonly boxes?: ArtBoxes<B>;
  /** Runs a function after a delay; without it, addresses are revoked at once. */
  readonly later?: (run: () => void, milliseconds: number) => void;
}
