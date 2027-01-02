export interface ArtBlob {
  readonly size: number;
  readonly type: string;
}

export interface ArtResponse<B extends ArtBlob = ArtBlob> {
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  blob(): Promise<B>;
}

export type ArtFetch<B extends ArtBlob = ArtBlob> = (
  address: string,
  init: { readonly credentials: "omit" },
) => Promise<ArtResponse<B>>;

export interface ArtBox<B extends ArtBlob = ArtBlob> {
  match(address: string): Promise<ArtResponse<B> | undefined>;
  put(address: string, response: ArtResponse<B>): Promise<void>;
  delete(address: string): Promise<boolean>;
  keys(): Promise<readonly { readonly url: string }[]>;
}

export interface ArtBoxes<B extends ArtBlob = ArtBlob> {
  open(name: string): Promise<ArtBox<B>>;
  delete(name: string): Promise<boolean>;
}

export interface ObjectUrls<B extends ArtBlob = ArtBlob> {
  createObjectURL(blob: B): string;
  revokeObjectURL(url: string): void;
}

export interface ArtPorts<B extends ArtBlob = ArtBlob> {
  readonly fetch: ArtFetch<B>;
  readonly urls: ObjectUrls<B>;
  readonly respond: (blob: B, headers: Readonly<Record<string, string>>) => ArtResponse<B>;
  readonly boxes?: ArtBoxes<B>;
  readonly later?: (run: () => void, milliseconds: number) => void;
}
