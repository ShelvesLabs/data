// ZIP files built by hand, to give the reader what a writer of ours never would.
import { deflateRawSync } from "node:zlib";

export interface Member {
  readonly path: string;
  readonly data: Uint8Array | string;
  readonly deflate?: boolean;
  /** Bytes to store as the compressed stream instead of compressing `data`. */
  readonly packed?: Uint8Array;
  /** The size the headers claim, when it is not the real one. */
  readonly claimed?: number;
  readonly unixMode?: number;
  readonly flags?: number;
}

const le = (value: number, size: number) =>
  Array.from({ length: size }, (_, at) => (value >>> (8 * at)) & 0xff);

const bytes = (data: Uint8Array | string) =>
  typeof data === "string" ? new TextEncoder().encode(data) : data;

const packedOf = (member: Member, raw: Uint8Array) =>
  member.packed ?? (member.deflate ? deflateRawSync(raw) : raw);

function fields(member: Member, name: Uint8Array) {
  const raw = bytes(member.data);
  const packed = packedOf(member, raw);
  const head = [
    ...le(member.flags ?? 0x0800, 2),
    ...le(member.deflate || member.packed ? 8 : 0, 2),
    ...le(0, 4),
    ...le(0, 4),
    ...le(packed.length, 4),
    ...le(member.claimed ?? raw.length, 4),
    ...le(name.length, 2),
    ...le(0, 2),
  ];
  return { head, packed };
}

export function zipOf(members: readonly Member[]): Uint8Array {
  const parts: number[] = [];
  const central: number[] = [];
  for (const member of members) {
    const name = new TextEncoder().encode(member.path);
    const { head, packed } = fields(member, name);
    const offset = parts.length;
    parts.push(...le(0x04034b50, 4), ...le(20, 2), ...head, ...name, ...packed);
    const host = member.unixMode === undefined ? 0 : 3;
    const external = (member.unixMode ?? 0) * 0x10000;
    central.push(...le(0x02014b50, 4), 20, host, ...le(20, 2), ...head);
    central.push(...le(0, 2), ...le(0, 2), ...le(0, 2), ...le(external, 4), ...le(offset, 4));
    central.push(...name);
  }
  const start = parts.length;
  const count = le(members.length, 2);
  const end = [...le(0x06054b50, 4), 0, 0, 0, 0, ...count, ...count];
  return Uint8Array.from([
    ...parts,
    ...central,
    ...end,
    ...le(central.length, 4),
    ...le(start, 4),
    0,
    0,
  ]);
}
