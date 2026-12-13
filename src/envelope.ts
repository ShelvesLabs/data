// The backup file: a manifest and one entry per dataset, as a ZIP archive or as one JSON text.
import { sha256 } from "./checksum";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { byteLength, canonical, utf8 } from "./text";
import { badPath, decodeUtf8, LIMITS, type Limits, readZip, writeZip } from "./zip";

/** Whose data a capture holds: one account's, with every device and product dataset, or every account's. */
export type CaptureScope = "all" | { readonly account: string };

/** What the manifest says of one dataset's entry. */
export interface ManifestEntry {
  /** The dataset's id. */
  readonly id: string;
  /** The schema version the consumer writes the dataset at. */
  readonly version: number;
  /** Where the entry sits in the file. */
  readonly path: string;
  /** Bytes of the entry's UTF-8 text. */
  readonly size: number;
  /** The SHA-256 of the entry's text, in hex. */
  readonly sha256: string;
  /** How many records the entry holds. */
  readonly records: number;
  /** The first and last period the entry covers, when it has periods. */
  readonly period?: { readonly from: string; readonly to: string };
}

/** The first file of a backup: what it holds and where it comes from. */
export interface Manifest {
  /** Names the file as a backup of this library. */
  readonly format: "shelveslabs-backup";
  /** The version of the backup format. */
  readonly formatVersion: 1;
  /** The id of the product that made the backup. */
  readonly product: string;
  /** A UTC instant, as ISO 8601 text. */
  readonly createdAt: string;
  /** Whose data the backup holds. */
  readonly scope: CaptureScope;
  /** `true`, or the ids of the essential datasets a partial capture is missing. */
  readonly complete: true | readonly string[];
  /** The commit count the capture was read at. */
  readonly watermark: number;
  /** One entry per dataset the backup carries. */
  readonly datasets: readonly ManifestEntry[];
}

/** A consistent read of a consumer's datasets: the manifest and each entry's text by path. */
export interface Capture {
  /** The manifest of the capture. */
  readonly manifest: Manifest;
  /** The text of each entry, by its path in the manifest. */
  readonly entries: Readonly<Record<string, string>>;
}

/** Which backup files a reader takes. */
export interface Accept {
  /** The products whose files it takes. */
  readonly products: readonly string[];
  /** Whether it takes a file of this scope; every scope when left out. */
  readonly scope?: (scope: CaptureScope) => boolean;
  /** The most bytes a file may have; 16 MiB when left out. */
  readonly maxBytes?: number;
}

/** The two forms of a backup file: a ZIP archive, or one JSON text for places that keep text only. */
export type Container = "archive" | "text";

export const MANIFEST = "manifest.json";

/** A backup file in the chosen container. */
export function writeBackup(capture: Capture, container: "archive"): Uint8Array;
export function writeBackup(capture: Capture, container: "text"): string;
export function writeBackup(capture: Capture, container: Container): Uint8Array | string;
export function writeBackup(capture: Capture, container: Container): Uint8Array | string {
  if (container === "text") return canonical(capture);
  const files = Object.entries(capture.entries).map(([path, text]) => [path, utf8(text)] as const);
  return writeZip([[MANIFEST, utf8(canonical(capture.manifest))], ...files]);
}

const isObject = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw);

function parsed(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

function fromText(text: string, limits: Limits): Outcome<Capture> {
  const raw = parsed(text);
  if (!isObject(raw) || !isObject(raw.entries)) return fail("bad-entry", { path: "" });
  const paths = Object.keys(raw.entries);
  if (paths.length > limits.entries) return fail("too-large", { entries: paths.length });
  const refusal = paths.map(badPath).find(Boolean);
  if (refusal) return refusal;
  const texts = Object.values(raw.entries).every((entry) => typeof entry === "string");
  return texts ? succeed(raw as unknown as Capture) : fail("bad-entry", { path: "" });
}

function fromFiles(files: readonly [string, Uint8Array][]): Outcome<Capture> {
  const [first, ...rest] = files;
  if (first?.[0] !== MANIFEST) return fail("bad-entry", { path: MANIFEST });
  const manifest = parsed(decodeUtf8(first[1]));
  const entries: Record<string, string> = {};
  for (const [path, bytes] of rest) {
    const text = decodeUtf8(bytes);
    if (text === undefined) return fail("bad-entry", { path });
    entries[path] = text;
  }
  return succeed({ manifest, entries } as Capture);
}

const ZIP_START = 0x50;
const TEXT_START = 0x7b;

async function fromBytes(bytes: Uint8Array, limits: Limits): Promise<Outcome<Capture>> {
  if (bytes[0] === TEXT_START) return fromText(decodeUtf8(bytes) ?? "", limits);
  if (bytes[0] !== ZIP_START) return fail("unknown-format");
  const files = await readZip(bytes, limits);
  return files.ok ? fromFiles(files.value) : files;
}

/** A backup file's capture, read within limits and told apart by its first byte; not yet verified. */
export function readContainer(
  file: Uint8Array | string,
  maxBytes = LIMITS.file,
): Promise<Outcome<Capture>> {
  const limits = { ...LIMITS, file: maxBytes };
  const size = typeof file === "string" ? byteLength(file) : file.length;
  if (size > limits.file) return Promise.resolve(fail("too-large", { size }));
  if (typeof file === "string") return Promise.resolve(fromText(file, limits));
  return fromBytes(file, limits);
}

const isEntry = (raw: unknown): raw is ManifestEntry =>
  isObject(raw) &&
  typeof raw.id === "string" &&
  typeof raw.path === "string" &&
  typeof raw.sha256 === "string" &&
  Number.isInteger(raw.version);

function versionError(version: unknown): Failure | undefined {
  if (typeof version === "number" && version > 1) return fail("newer-format", { version });
  return version === 1 ? undefined : fail("unknown-format");
}

function formatError(manifest: unknown): Failure | undefined {
  if (!isObject(manifest) || manifest.format !== "shelveslabs-backup")
    return fail("unknown-format");
  const listed = Array.isArray(manifest.datasets) && manifest.datasets.every(isEntry);
  return (
    versionError(manifest.formatVersion) ??
    (listed ? undefined : fail("bad-entry", { path: MANIFEST }))
  );
}

function originError(manifest: Manifest, accept: Accept): Failure | undefined {
  if (!accept.products.includes(manifest.product))
    return fail("wrong-product", { product: manifest.product });
  return accept.scope && !accept.scope(manifest.scope) ? fail("wrong-scope") : undefined;
}

function entryError(entry: ManifestEntry, text: string | undefined): Failure | undefined {
  if (text === undefined) return fail("bad-entry", { path: entry.path, reason: "missing" });
  const intact = byteLength(text) === entry.size && sha256(text) === entry.sha256;
  return intact ? undefined : fail("checksum", { path: entry.path });
}

function entriesError(capture: Capture): Failure | undefined {
  const listed = new Set(capture.manifest.datasets.map((entry) => entry.path));
  const unlisted = Object.keys(capture.entries).find((path) => !listed.has(path));
  if (unlisted !== undefined) return fail("bad-entry", { path: unlisted, reason: "unlisted" });
  const read = (entry: ManifestEntry) => entryError(entry, capture.entries[entry.path]);
  return capture.manifest.datasets.map(read).find(Boolean);
}

/** The capture when its manifest, origin and every entry check out, or why not. */
export function verified(capture: Capture, accept: Accept): Outcome<Capture> {
  const refusal =
    formatError(capture.manifest) ?? originError(capture.manifest, accept) ?? entriesError(capture);
  return refusal ?? succeed(capture);
}

/** A backup file read within limits and verified: its manifest, origin and every entry's checksum. */
export async function readBackup(
  file: Uint8Array | string,
  accept: Accept,
): Promise<Outcome<Capture>> {
  const read = await readContainer(file, accept.maxBytes);
  return read.ok ? verified(read.value, accept) : read;
}

/** A digest of what a capture holds, the same for two captures of the same data. */
export const contentDigest = (capture: Capture): string =>
  sha256(capture.manifest.datasets.map((entry) => `${entry.id}:${entry.sha256}`).join("\n"));
