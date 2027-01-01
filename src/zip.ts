import { concatBytes, inflate } from "./deflate";
import { type Failure, fail, type Outcome, succeed } from "./errors";
import { utf8 } from "./text";

export interface Limits {
  readonly file: number;
  readonly unpacked: number;
  readonly entries: number;
  readonly ratio: number;
}

export const LIMITS: Limits = { file: 16 << 20, unpacked: 64 << 20, entries: 1000, ratio: 100 };

interface Platform {
  TextDecoder: new (
    label: string,
    options: { fatal: boolean },
  ) => { decode(bytes: Uint8Array): string };
}

const platform = globalThis as unknown as Platform;

export function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return new platform.TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const littleEndian = (value: number, size: 2 | 4): number[] =>
  Array.from({ length: size }, (_, i) => (value >>> (8 * i)) & 0xff);

// Entries are stored and dated alike, so one capture always gives the same bytes.
const UTF8_NAMES = 0x0800;
const DOS_DATE = 0x21;

const buildSharedFields = (name: Uint8Array, data: Uint8Array) => [
  ...littleEndian(20, 2),
  ...littleEndian(UTF8_NAMES, 2),
  ...littleEndian(0, 2),
  ...littleEndian(0, 2),
  ...littleEndian(DOS_DATE, 2),
  ...littleEndian(crc32(data), 4),
  ...littleEndian(data.length, 4),
  ...littleEndian(data.length, 4),
  ...littleEndian(name.length, 2),
  ...littleEndian(0, 2),
];

export function writeZip(files: readonly (readonly [string, Uint8Array])[]): Uint8Array {
  const local: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [path, data] of files) {
    const name = utf8(path);
    const head = Uint8Array.from([
      ...littleEndian(0x04034b50, 4),
      ...buildSharedFields(name, data),
    ]);
    local.push(head, name, data);
    const rest = [
      ...littleEndian(0, 2),
      ...littleEndian(0, 2),
      ...littleEndian(0, 2),
      ...littleEndian(0, 4),
      ...littleEndian(offset, 4),
    ];
    central.push(
      Uint8Array.from([
        ...littleEndian(0x02014b50, 4),
        ...littleEndian(20, 2),
        ...buildSharedFields(name, data),
        ...rest,
      ]),
      name,
    );
    offset += head.length + name.length + data.length;
  }
  const directory = concatBytes(central);
  const end = [
    ...littleEndian(0x06054b50, 4),
    0,
    0,
    0,
    0,
    ...littleEndian(files.length, 2),
    ...littleEndian(files.length, 2),
  ];
  const tail = Uint8Array.from([
    ...end,
    ...littleEndian(directory.length, 4),
    ...littleEndian(offset, 4),
    0,
    0,
  ]);
  return concatBytes([...local, directory, tail]);
}

interface Member {
  readonly path: string;
  readonly method: number;
  readonly flags: number;
  readonly packed: number;
  readonly size: number;
  readonly offset: number;
  readonly unixMode: number;
}

function findEnd(view: DataView): number {
  const last = Math.max(0, view.byteLength - 65_557);
  for (let at = view.byteLength - 22; at >= last; at--) {
    if (view.getUint32(at, true) === 0x06054b50) return at;
  }
  return -1;
}

function readMember(view: DataView, bytes: Uint8Array, at: number): [Member | undefined, number] {
  if (at + 46 > view.byteLength || view.getUint32(at, true) !== 0x02014b50) return [undefined, at];
  const nameLength = view.getUint16(at + 28, true);
  const next = at + 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  const madeOnUnix = view.getUint8(at + 5) === 3;
  const member = {
    path: decodeUtf8(bytes.subarray(at + 46, at + 46 + nameLength)) ?? "\u0000",
    method: view.getUint16(at + 10, true),
    flags: view.getUint16(at + 8, true),
    packed: view.getUint32(at + 20, true),
    size: view.getUint32(at + 24, true),
    offset: view.getUint32(at + 42, true),
    unixMode: madeOnUnix ? view.getUint32(at + 38, true) >>> 16 : 0,
  };
  return [member, next];
}

function readMembers(view: DataView, bytes: Uint8Array, limits: Limits): Outcome<Member[]> {
  const end = findEnd(view);
  if (end < 0) return fail("unknown-format");
  const count = view.getUint16(end + 10, true);
  if (count > limits.entries) return fail("too-large", { entries: count });
  const found: Member[] = [];
  let at = view.getUint32(end + 16, true);
  for (let n = 0; n < count; n++) {
    const [member, next] = readMember(view, bytes, at);
    if (!member) return fail("bad-entry", { at });
    found.push(member);
    at = next;
  }
  return succeed(found);
}

export function checkPath(path: string): Failure | undefined {
  const parts = path.split("/");
  const wrong = path.includes("\\") || /^[A-Za-z]:/.test(path) || path.includes("\u0000");
  return wrong || parts.some((part) => part === "" || part === "..")
    ? fail("bad-path", { path })
    : undefined;
}

const SYMLINK = 0o120000;

function checkMember(member: Member, limits: Limits): Failure | undefined {
  if ((member.unixMode & 0o170000) === SYMLINK) return fail("bad-path", { path: member.path });
  if (member.flags & 1) return fail("bad-entry", { path: member.path });
  if (member.packed > 0 && member.size / member.packed > limits.ratio) {
    return fail("too-large", { path: member.path });
  }
  return checkPath(member.path);
}

function checkMembers(found: readonly Member[], limits: Limits): Failure | undefined {
  const paths = new Set(found.map((member) => member.path));
  if (paths.size !== found.length) return fail("bad-entry", { reason: "duplicate" });
  const unpacked = found.reduce((sum, member) => sum + member.size, 0);
  if (unpacked > limits.unpacked) return fail("too-large", { unpacked });
  return found.map((member) => checkMember(member, limits)).find(Boolean);
}

async function readContents(
  view: DataView,
  bytes: Uint8Array,
  member: Member,
): Promise<Outcome<Uint8Array>> {
  const at = member.offset;
  if (at + 30 > view.byteLength || view.getUint32(at, true) !== 0x04034b50) {
    return fail("bad-entry", { path: member.path });
  }
  const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
  const data = bytes.subarray(start, start + member.packed);
  if (member.method === 8) return inflate(data, member.size, "deflate-raw");
  const whole = member.method === 0 && data.length === member.size;
  return whole ? succeed(data) : fail("bad-entry", { path: member.path });
}

export async function readZip(
  bytes: Uint8Array,
  limits: Limits,
): Promise<Outcome<[string, Uint8Array][]>> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found = readMembers(view, bytes, limits);
  if (!found.ok) return found;
  const refusal = checkMembers(found.value, limits);
  if (refusal) return refusal;
  const files: [string, Uint8Array][] = [];
  for (const member of found.value) {
    const data = await readContents(view, bytes, member);
    if (!data.ok) return data;
    files.push([member.path, data.value]);
  }
  return succeed(files);
}
