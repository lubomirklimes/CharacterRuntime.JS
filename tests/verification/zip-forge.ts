// An archive generator for adversarial CharacterPack tests, written from CharacterPack.md (§5, §10) and APPNOTE.TXT alone, independent
// of the package's own test kit: every field of every header can be set, and DEFLATE streams can be written bit by bit.
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';

// ---------------------------------------------------------------- checksums

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(data: Uint8Array): number {
  let r = 0xffffffff;
  for (const b of data) r = CRC_TABLE[(r ^ b) & 0xff]! ^ (r >>> 8);
  return (r ^ 0xffffffff) >>> 0;
}

/** `data` followed by four bytes chosen so that the CRC-32 of the result is `target`. */
export function forceCrc(data: Uint8Array, target: number): Uint8Array {
  const topIndex = new Map<number, number>();
  CRC_TABLE.forEach((v, i) => topIndex.set(v >>> 24, i));
  const indexes: number[] = [];
  let r = ~target >>> 0;
  for (let k = 3; k >= 0; k--) {
    const j = topIndex.get(r >>> 24)!;
    indexes[k] = j;
    r = ((r ^ CRC_TABLE[j]!) << 8) >>> 0;
  }
  let s = ~crc32(data) >>> 0;
  const out = new Uint8Array(data.length + 4);
  out.set(data);
  for (let k = 0; k < 4; k++) {
    out[data.length + k] = (s ^ indexes[k]!) & 0xff;
    s = (CRC_TABLE[indexes[k]!]! ^ (s >>> 8)) >>> 0;
  }
  return out;
}

export const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
export const deflate = (data: Uint8Array, level = 6): Uint8Array => new Uint8Array(deflateRawSync(data, { level }));

// ---------------------------------------------------------------- archives

/** One entry as written: the content and any field the test wants to forge. */
export interface ForgeEntry {
  name: string | Uint8Array;
  /** The uncompressed content (CRC-32 and the uncompressed size are computed from it unless overridden). */
  data: Uint8Array;
  /** 0 stored, 8 deflate (default 8 for non-empty data, 0 for empty data), or any other method number. */
  method?: number;
  /** The compressed bytes written instead of compressing `data`. */
  compressed?: Uint8Array;
  /** General-purpose flags OR-ed in (bit 3 is set automatically when `descriptor` is given). */
  flags?: number;
  /** A data descriptor after the data: 12 bytes, 16 bytes (with signature) or a 24-byte ZIP64 descriptor. */
  descriptor?: 12 | 16 | 24;
  /** With a descriptor: write 0 in the local CRC-32 and size fields (default) or the real values. */
  zeroLocal?: boolean;
  versionNeeded?: number;
  madeBy?: number;
  external?: number;
  diskStart?: number;
  localExtra?: Uint8Array;
  centralExtra?: Uint8Array;
  centralComment?: Uint8Array;
  /** Overrides of the central record (and, unless the local override is given, of the local header). */
  crc?: number;
  csize?: number;
  usize?: number;
  localName?: Uint8Array;
  localMethod?: number;
  localFlags?: number;
  localCrc?: number;
  localCsize?: number;
  localUsize?: number;
  /** Bytes written after the entry's data and descriptor (a gap). */
  after?: Uint8Array;
}

export interface ForgeOptions {
  prefix?: Uint8Array;
  /** The order of the central records (indexes into the entries; default the written order). */
  order?: number[];
  /** Bytes between the central directory and the end record. */
  beforeEnd?: Uint8Array;
  comment?: Uint8Array;
  trailing?: Uint8Array;
  eocd?: { disk?: number; cdDisk?: number; onDisk?: number; total?: number; cdSize?: number; cdOffset?: number; commentLength?: number };
}

export interface Forged {
  bytes: Uint8Array;
  /** Offsets of the local headers and central records, by entry index. */
  local: number[];
  central: number[];
  cdStart: number;
  end: number;
}

class Writer {
  private chunks: number[] = [];
  get length(): number {
    return this.chunks.length;
  }
  u8(v: number): this {
    this.chunks.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >>> 8);
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16(Math.floor(v / 0x10000));
  }
  bytes(b: Uint8Array): this {
    for (const x of b) this.chunks.push(x);
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.chunks);
  }
}

const nameBytes = (name: string | Uint8Array): Uint8Array => (typeof name === 'string' ? utf8(name) : name);

export function forge(entries: readonly ForgeEntry[], options: ForgeOptions = {}): Forged {
  const w = new Writer();
  if (options.prefix) w.bytes(options.prefix);
  const local: number[] = [];
  const records: { e: ForgeEntry; crc: number; csize: number; usize: number; method: number; flags: number; offset: number }[] = [];
  for (const e of entries) {
    const method = e.method ?? (e.data.length > 0 ? 8 : 0);
    const compressed = e.compressed ?? (method === 8 ? deflate(e.data) : e.data);
    const crc = e.crc ?? crc32(e.data), csize = e.csize ?? compressed.length, usize = e.usize ?? e.data.length;
    const flags = (e.flags ?? 0) | (e.descriptor ? 8 : 0);
    const zero = e.descriptor !== undefined && e.zeroLocal !== false;
    const name = nameBytes(e.name), lname = e.localName ?? name, lextra = e.localExtra ?? new Uint8Array();
    local.push(w.length);
    records.push({ e, crc, csize, usize, method, flags, offset: w.length });
    w.u32(0x04034b50).u16(e.versionNeeded ?? 20).u16(e.localFlags ?? flags).u16(e.localMethod ?? method).u16(0).u16(0x21)
      .u32(e.localCrc ?? (zero ? 0 : crc)).u32(e.localCsize ?? (zero ? 0 : csize)).u32(e.localUsize ?? (zero ? 0 : usize))
      .u16(lname.length).u16(lextra.length).bytes(lname).bytes(lextra).bytes(compressed);
    if (e.descriptor === 16) w.u32(0x08074b50).u32(crc).u32(csize).u32(usize);
    else if (e.descriptor === 12) w.u32(crc).u32(csize).u32(usize);
    else if (e.descriptor === 24) w.u32(0x08074b50).u32(crc).u32(csize).u32(0).u32(usize).u32(0);
    if (e.after) w.bytes(e.after);
  }
  const cdStart = w.length;
  const central: number[] = new Array(entries.length);
  for (const i of options.order ?? entries.map((_, k) => k)) {
    const r = records[i]!, e = r.e, name = nameBytes(e.name), extra = e.centralExtra ?? new Uint8Array(), comment = e.centralComment ?? new Uint8Array();
    central[i] = w.length;
    w.u32(0x02014b50).u16(e.madeBy ?? 0x0314).u16(e.versionNeeded ?? 20).u16(r.flags).u16(r.method).u16(0).u16(0x21)
      .u32(r.crc).u32(r.csize).u32(r.usize).u16(name.length).u16(extra.length).u16(comment.length).u16(e.diskStart ?? 0).u16(0)
      .u32(e.external ?? 0).u32(r.offset).bytes(name).bytes(extra).bytes(comment);
  }
  const cdSize = w.length - cdStart;
  if (options.beforeEnd) w.bytes(options.beforeEnd);
  const end = w.length;
  const comment = options.comment ?? new Uint8Array();
  const o = options.eocd ?? {};
  w.u32(0x06054b50).u16(o.disk ?? 0).u16(o.cdDisk ?? 0).u16(o.onDisk ?? entries.length).u16(o.total ?? entries.length)
    .u32(o.cdSize ?? cdSize).u32(o.cdOffset ?? cdStart).u16(o.commentLength ?? comment.length).bytes(comment);
  if (options.trailing) w.bytes(options.trailing);
  return { bytes: w.done(), local, central, cdStart, end };
}

export function setU16(bytes: Uint8Array, at: number, v: number): void {
  bytes[at] = v & 0xff;
  bytes[at + 1] = (v >>> 8) & 0xff;
}
export function setU32(bytes: Uint8Array, at: number, v: number): void {
  for (let i = 0; i < 4; i++) bytes[at + i] = Math.floor(v / 2 ** (8 * i)) & 0xff;
}
export function getU32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)) + bytes[at + 3]! * 0x1000000;
}

/** Field offsets (APPNOTE 4.3.7, 4.3.12, 4.3.16). */
export const L = { flags: 6, method: 8, crc: 14, csize: 18, usize: 22, nameLength: 26, extraLength: 28, name: 30 } as const;
export const C = {
  madeBy: 4, flags: 8, method: 10, crc: 16, csize: 20, usize: 24, nameLength: 28, extraLength: 30, commentLength: 32, diskStart: 34,
  external: 38, offset: 42, name: 46,
} as const;
export const E = { disk: 4, cdDisk: 6, onDisk: 8, total: 10, cdSize: 12, cdOffset: 16, commentLength: 20 } as const;

// ---------------------------------------------------------------- packages

export interface PackFile {
  kind: 'character' | 'script' | 'resource';
  id: string;
  path: string;
  data: Uint8Array;
  type?: string;
  language?: string;
  durationMs?: number;
  /** The manifest's sha256 (default: the real one) and size (default: the real one). */
  sha256?: string;
  size?: number;
  /** Archive-level overrides of this entry. */
  entry?: Partial<ForgeEntry>;
}

export interface PackSpec {
  files: PackFile[];
  /** Extra manifest members, or replacements. */
  manifest?: Record<string, unknown>;
  /** The manifest text instead of the generated one. */
  manifestText?: string | Uint8Array;
  manifestEntry?: Partial<ForgeEntry>;
  /** Archive entries not declared in the manifest. */
  extra?: ForgeEntry[];
  options?: ForgeOptions;
}

export function manifestOf(spec: PackSpec): Record<string, unknown> {
  const item = (f: PackFile): Record<string, unknown> => {
    const o: Record<string, unknown> = { id: f.id };
    if (f.language !== undefined) o['language'] = f.language;
    if (f.type !== undefined) o['type'] = f.type;
    o['path'] = f.path;
    o['size'] = f.size ?? f.data.length;
    o['sha256'] = f.sha256 ?? sha256Hex(f.data);
    if (f.kind === 'script') o['entries'] = ['Main'];
    if (f.durationMs !== undefined) o['durationMs'] = f.durationMs;
    return o;
  };
  const scripts = spec.files.filter((f) => f.kind === 'script').map(item);
  const resources = spec.files.filter((f) => f.kind === 'resource').map(item);
  const languages = [...new Set(spec.files.map((f) => f.language).filter((l): l is string => l !== undefined))];
  const m: Record<string, unknown> = {
    characterpack: '1.0', id: 'org.example.verification', version: '1.0.0', name: 'Verification',
    ...(languages.length > 0 ? { languages } : {}),
    ...(scripts.length > 0 ? { requires: { characterScript: '1.0' } } : {}),
    characters: spec.files.filter((f) => f.kind === 'character').map(item),
    ...(scripts.length > 0 ? { scripts } : {}),
    ...(resources.length > 0 ? { resources } : {}),
  };
  return { ...m, ...spec.manifest };
}

export function forgePack(spec: PackSpec): Forged {
  const text = spec.manifestText ?? JSON.stringify(manifestOf(spec));
  const entries: ForgeEntry[] = [
    { name: 'characterpack.json', data: typeof text === 'string' ? utf8(text) : text, ...spec.manifestEntry },
    ...spec.files.map((f) => ({ name: f.path, data: f.data, ...f.entry })),
    ...(spec.extra ?? []),
  ];
  return forge(entries, spec.options);
}

// ---------------------------------------------------------------- DEFLATE bit streams (RFC 1951)

export class BitWriter {
  private out: number[] = [];
  private acc = 0;
  private n = 0;
  /** `count` bits of `value`, least significant first (header fields, extra bits). */
  bits(value: number, count: number): this {
    for (let i = 0; i < count; i++) {
      this.acc |= ((value >>> i) & 1) << this.n;
      if (++this.n === 8) this.flush();
    }
    return this;
  }
  /** A Huffman code of `length` bits, most significant bit first. */
  code(code: number, length: number): this {
    for (let i = length - 1; i >= 0; i--) this.bits((code >>> i) & 1, 1);
    return this;
  }
  /** The fixed-Huffman code of a literal/length symbol (RFC 1951 §3.2.6). */
  fixed(symbol: number): this {
    if (symbol < 144) return this.code(0x30 + symbol, 8);
    if (symbol < 256) return this.code(0x190 + symbol - 144, 9);
    if (symbol < 280) return this.code(symbol - 256, 7);
    return this.code(0xc0 + symbol - 280, 8);
  }
  /** A fixed-Huffman distance code (5 bits). */
  distance(symbol: number): this {
    return this.code(symbol, 5);
  }
  private flush(): void {
    this.out.push(this.acc);
    this.acc = 0;
    this.n = 0;
  }
  done(): Uint8Array {
    if (this.n > 0) this.flush();
    return Uint8Array.from(this.out);
  }
}

/** A deterministic generator (mulberry32) for fuzzing. */
export function random(seed: number): { next(): number; int(n: number): number } {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n) };
}
