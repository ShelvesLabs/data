import { sha256 } from "./checksum";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { byteLength, canonicalJson, isObject, parseJson, utf8 } from "./text";
import { checkPath, decodeUtf8, LIMITS, type Limits, readZip, writeZip } from "./zip";

export type CaptureScope = "all" | { readonly account: string };

export interface ManifestEntry {
  readonly id: string;
  readonly version: number;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly records: number;
  readonly period?: { readonly from: string; readonly to: string };
}

export interface Manifest {
  readonly format: "shelveslabs-backup";
  readonly formatVersion: 1;
  readonly product: string;
  readonly createdAt: string;
  readonly scope: CaptureScope;
  readonly complete: true | readonly string[];
  readonly watermark: number;
  readonly datasets: readonly ManifestEntry[];
}

export interface Capture {
  readonly manifest: Manifest;
  readonly entries: Readonly<Record<string, string>>;
}

export interface Accept {
  readonly products: readonly string[];
  readonly scope?: (scope: CaptureScope) => boolean;
  readonly maxBytes?: number;
}

export type Container = "archive" | "text";

const MANIFEST = "manifest.json";

export function writeBackup(capture: Capture, container: "archive"): Uint8Array;
export function writeBackup(capture: Capture, container: "text"): string;
export function writeBackup(capture: Capture, container: Container): Uint8Array | string;
export function writeBackup(capture: Capture, container: Container): Uint8Array | string {
  if (container === "text") return canonicalJson(capture);
  const files = Object.entries(capture.entries).map(([path, text]) => [path, utf8(text)] as const);
  return writeZip([[MANIFEST, utf8(canonicalJson(capture.manifest))], ...files]);
}

function parseTextBackup(text: string, limits: Limits): Outcome<Capture> {
  const raw = parseJson(text);
  if (!isObject(raw) || !isObject(raw.entries)) return fail("bad-entry", { path: "" });
  const paths = Object.keys(raw.entries);
  if (paths.length > limits.entries) return fail("too-large", { entries: paths.length });
  const refusal = paths.map(checkPath).find(Boolean);
  if (refusal) return refusal;
  const texts = Object.values(raw.entries).every((entry) => typeof entry === "string");
  return texts ? succeed(raw as unknown as Capture) : fail("bad-entry", { path: "" });
}

function parseFiles(files: readonly [string, Uint8Array][]): Outcome<Capture> {
  const [first, ...rest] = files;
  if (first?.[0] !== MANIFEST) return fail("bad-entry", { path: MANIFEST });
  const manifest = parseJson(decodeUtf8(first[1]));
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

async function readBytes(bytes: Uint8Array, limits: Limits): Promise<Outcome<Capture>> {
  if (bytes[0] === TEXT_START) return parseTextBackup(decodeUtf8(bytes) ?? "", limits);
  if (bytes[0] !== ZIP_START) return fail("unknown-format");
  const files = await readZip(bytes, limits);
  return files.ok ? parseFiles(files.value) : files;
}

const isEntry = (raw: unknown): raw is ManifestEntry =>
  isObject(raw) &&
  typeof raw.id === "string" &&
  typeof raw.path === "string" &&
  typeof raw.sha256 === "string" &&
  Number.isInteger(raw.version);

function checkFormat(manifest: unknown): Failure | undefined {
  if (!isObject(manifest) || manifest.format !== "shelveslabs-backup")
    return fail("unknown-format");
  const { formatVersion: version, datasets } = manifest;
  if (typeof version === "number" && version > 1) return fail("newer-format", { version });
  if (version !== 1) return fail("unknown-format");
  const listed = Array.isArray(datasets) && datasets.every(isEntry);
  return listed ? undefined : fail("bad-entry", { path: MANIFEST });
}

function checkOrigin(manifest: Manifest, accept: Accept): Failure | undefined {
  if (!accept.products.includes(manifest.product))
    return fail("wrong-product", { product: manifest.product });
  return accept.scope && !accept.scope(manifest.scope) ? fail("wrong-scope") : undefined;
}

function checkEntries(capture: Capture): Failure | undefined {
  const listed = new Set(capture.manifest.datasets.map((entry) => entry.path));
  const unlisted = Object.keys(capture.entries).find((path) => !listed.has(path));
  if (unlisted !== undefined) return fail("bad-entry", { path: unlisted, reason: "unlisted" });
  for (const { path, size, sha256: sum } of capture.manifest.datasets) {
    const text = capture.entries[path];
    if (text === undefined) return fail("bad-entry", { path, reason: "missing" });
    if (byteLength(text) !== size || sha256(text) !== sum) return fail("checksum", { path });
  }
  return undefined;
}

export function verifyBackup(capture: Capture, accept: Accept): Outcome<Capture> {
  const refusal =
    checkFormat(capture.manifest) ?? checkOrigin(capture.manifest, accept) ?? checkEntries(capture);
  return refusal ?? succeed(capture);
}

export async function readBackup(
  file: Uint8Array | string,
  accept: Accept,
): Promise<Outcome<Capture>> {
  const limits = { ...LIMITS, file: accept.maxBytes ?? LIMITS.file };
  const size = typeof file === "string" ? byteLength(file) : file.length;
  if (size > limits.file) return fail("too-large", { size });
  const read =
    typeof file === "string" ? parseTextBackup(file, limits) : await readBytes(file, limits);
  return read.ok ? verifyBackup(read.value, accept) : read;
}

export const digestCapture = (capture: Capture): string =>
  sha256(capture.manifest.datasets.map((entry) => `${entry.id}:${entry.sha256}`).join("\n"));
