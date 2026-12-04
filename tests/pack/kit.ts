// Test kit of the CharacterPack tests: a deterministic ZIP writer able to produce every legal layout of the profile and the illegal
// ones it refuses, a raw DEFLATE writer with exact control over blocks and bits, a package builder and a fake script checker. Everything
// here is independent of the implementation under test (compression, CRC-32 and SHA-256 come from Node.js).
import { createHash } from 'node:crypto';
import { crc32 as zlibCrc32, deflateRawSync } from 'node:zlib';
import { buildAcs, pcm16Sound, solid } from '../helpers/acs-builder.js';
import {
  CharacterPack, PackVersion, type PackOpenResult, type PackOptions, type PackScriptChecker, type ScriptCheckDiagnostic, type ScriptCheckParameter,
  type ScriptCheckProcedure, type ScriptCheckRequest, type ScriptCheckResult, type PackHostObject,
} from '../../src/pack/index.js';

export const enc = (s: string) => new TextEncoder().encode(s);
export const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
export const crc = (data: Uint8Array) => zlibCrc32(data) >>> 0;

export function concat(...parts: ArrayLike<number>[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Deflates with zlib; an empty input becomes one empty final fixed block (03 00). */
export function deflate(data: Uint8Array, level = 6): Uint8Array {
  const bytes = new Uint8Array(deflateRawSync(data, { level }));
  return bytes.length === 0 ? new Uint8Array([0x03, 0x00]) : bytes;
}

// ---------------------------------------------------------------- ZIP writer

export class ZipItem {
  nameBytes: Uint8Array | null = null;
  /** Raw compressed bytes (method 8) instead of compressing `data`; CRC and sizes still describe `data`. */
  compressed: Uint8Array | null = null;
  /** 0 (none), 12, 16 or 24 (ZIP64 form): a data descriptor after the data, with flag bit 3. */
  descriptor = 0;
  /** With a descriptor: write 0 for the local CRC-32 and sizes (the streaming form). */
  zeroLocalFields = true;
  extraFlags = 0;
  versionNeeded = 20;
  versionMadeBy = 20;
  externalAttributes = 0;
  localExtra: Uint8Array = new Uint8Array(0);
  centralExtra: Uint8Array = new Uint8Array(0);
  centralComment: Uint8Array = new Uint8Array(0);
  /** Bytes written after this entry's range (a gap or hidden data). */
  after: Uint8Array = new Uint8Array(0);
  constructor(public name: string, public data: Uint8Array, public deflate = true) {}
  get rawName(): Uint8Array {
    return this.nameBytes ?? enc(this.name);
  }
}

class Writer {
  private bytes: number[] = [];
  get position(): number {
    return this.bytes.length;
  }
  u16(v: number): this {
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff);
    return this;
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16(Math.floor(v / 0x10000) & 0xffff);
  }
  u64(v: number): this {
    return this.u32(v % 0x100000000).u32(Math.floor(v / 0x100000000));
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.bytes.push(b[i]!);
    return this;
  }
  toArray(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

/** Field offsets inside the records. */
export const L = {
  centralMadeBy: 4, centralNeeded: 6, centralFlags: 8, centralMethod: 10, centralCrc: 16, centralCompressed: 20, centralUncompressed: 24,
  centralDiskStart: 34, centralExternal: 38, centralLocalOffset: 42, centralName: 46,
  localFlags: 6, localMethod: 8, localCrc: 14, localCompressed: 18, localUncompressed: 22, localName: 30,
  endDisk: 4, endCentralDisk: 6, endOnDisk: 8, endTotal: 10, endCentralSize: 12, endCentralOffset: 16,
} as const;

/** The bytes of a {@link TestZip} and where its structures are. */
export class ZipLayout {
  constructor(readonly bytes: Uint8Array, readonly local: number[], readonly central: number[], readonly centralStart: number, readonly end: number) {}
  u16(offset: number, value: number): this {
    this.bytes[offset] = value & 0xff;
    this.bytes[offset + 1] = (value >>> 8) & 0xff;
    return this;
  }
  u32(offset: number, value: number): this {
    new DataView(this.bytes.buffer, this.bytes.byteOffset).setUint32(offset, value >>> 0, true);
    return this;
  }
  readU16(offset: number): number {
    return this.bytes[offset]! | (this.bytes[offset + 1]! << 8);
  }
  readU32(offset: number): number {
    return new DataView(this.bytes.buffer, this.bytes.byteOffset).getUint32(offset, true);
  }
}

export class TestZip {
  items: ZipItem[] = [];
  prefix: Uint8Array = new Uint8Array(0);
  comment: Uint8Array = new Uint8Array(0);
  trailing: Uint8Array = new Uint8Array(0);
  /** Bytes between the central directory and the end record (for example a ZIP64 locator). */
  beforeEnd: Uint8Array = new Uint8Array(0);

  add(name: string, data: Uint8Array, deflateIt = true, configure?: (item: ZipItem) => void): this {
    const item = new ZipItem(name, data, deflateIt);
    configure?.(item);
    this.items.push(item);
    return this;
  }

  build(): ZipLayout {
    const w = new Writer();
    w.raw(this.prefix);
    const local: number[] = [], central: number[] = [], compressedSizes: number[] = [];
    for (const item of this.items) {
      const stored = item.deflate ? item.compressed ?? deflate(item.data) : item.data;
      compressedSizes.push(stored.length);
      const c = crc(item.data);
      const flags = item.extraFlags | (item.descriptor !== 0 ? 8 : 0);
      const zero = item.descriptor !== 0 && item.zeroLocalFields;
      local.push(w.position);
      w.u32(0x04034b50).u16(item.versionNeeded).u16(flags).u16(item.deflate ? 8 : 0).u16(0).u16(0x21);
      w.u32(zero ? 0 : c).u32(zero ? 0 : stored.length).u32(zero ? 0 : item.data.length);
      w.u16(item.rawName.length).u16(item.localExtra.length).raw(item.rawName).raw(item.localExtra);
      w.raw(stored);
      if (item.descriptor === 16) w.u32(0x08074b50).u32(c).u32(stored.length).u32(item.data.length);
      else if (item.descriptor === 12) w.u32(c).u32(stored.length).u32(item.data.length);
      else if (item.descriptor === 24) w.u32(0x08074b50).u32(c).u64(stored.length).u64(item.data.length);
      w.raw(item.after);
    }
    const centralStart = w.position;
    this.items.forEach((item, i) => {
      central.push(w.position);
      const flags = item.extraFlags | (item.descriptor !== 0 ? 8 : 0);
      w.u32(0x02014b50).u16(item.versionMadeBy).u16(item.versionNeeded).u16(flags).u16(item.deflate ? 8 : 0).u16(0).u16(0x21);
      w.u32(crc(item.data)).u32(compressedSizes[i]!).u32(item.data.length);
      w.u16(item.rawName.length).u16(item.centralExtra.length).u16(item.centralComment.length).u16(0).u16(0).u32(item.externalAttributes).u32(local[i]!);
      w.raw(item.rawName).raw(item.centralExtra).raw(item.centralComment);
    });
    const centralSize = w.position - centralStart;
    w.raw(this.beforeEnd);
    const end = w.position;
    w.u32(0x06054b50).u16(0).u16(0).u16(this.items.length).u16(this.items.length).u32(centralSize).u32(centralStart).u16(this.comment.length).raw(this.comment);
    w.raw(this.trailing);
    return new ZipLayout(w.toArray(), local, central, centralStart, end);
  }
}

// ---------------------------------------------------------------- DEFLATE writer

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/**
 * A test-only RFC 1951 encoder with exact control over block types and bit positions: stored blocks, fixed-Huffman blocks (literals and
 * length/distance pairs) and dynamic-Huffman blocks (complete canonical codes, code-length run-length symbols 17/18).
 */
export class DeflateWriter {
  private readonly bytes: number[] = [];
  private bitBuffer = 0;
  private bitCount = 0;
  private readonly output: number[] = [];

  get bitLength(): number {
    return this.bytes.length * 8 + this.bitCount;
  }
  /** The uncompressed bytes the stream decodes to. */
  get expected(): Uint8Array {
    return Uint8Array.from(this.output);
  }

  bits(value: number, count: number): this {
    for (let i = 0; i < count; i++) {
      this.bitBuffer |= ((value >>> i) & 1) << this.bitCount;
      if (++this.bitCount === 8) {
        this.bytes.push(this.bitBuffer);
        this.bitBuffer = 0;
        this.bitCount = 0;
      }
    }
    return this;
  }

  /** A Huffman code: most significant bit first. */
  code(code: number, length: number): this {
    for (let i = length - 1; i >= 0; i--) this.bits((code >>> i) & 1, 1);
    return this;
  }

  alignToByte(): this {
    if (this.bitCount > 0) this.bits(0, 8 - this.bitCount);
    return this;
  }

  toArray(): Uint8Array {
    return Uint8Array.from(this.bitCount > 0 ? [...this.bytes, this.bitBuffer] : this.bytes);
  }

  stored(data: ArrayLike<number>, final: boolean): this {
    this.bits(final ? 1 : 0, 1).bits(0, 2).alignToByte();
    this.bits(data.length, 16).bits(~data.length & 0xffff, 16);
    for (let i = 0; i < data.length; i++) {
      this.bits(data[i]!, 8);
      this.output.push(data[i]!);
    }
    return this;
  }

  fixedSymbol(symbol: number): this {
    if (symbol < 144) return this.code(0x30 + symbol, 8);
    if (symbol < 256) return this.code(0x190 + symbol - 144, 9);
    if (symbol < 280) return this.code(symbol - 256, 7);
    return this.code(0xc0 + symbol - 280, 8);
  }

  /** A fixed-Huffman block of items: a literal byte, or a back-reference `[length 3–10, distance 1–4]`. */
  fixed(items: readonly (number | readonly [number, number])[], final: boolean): this {
    this.bits(final ? 1 : 0, 1).bits(1, 2);
    for (const item of items) {
      if (typeof item === 'number') {
        this.fixedSymbol(item);
        this.output.push(item);
        continue;
      }
      const [length, distance] = item;
      if (length < 3 || length > 10 || distance < 1 || distance > 4 || distance > this.output.length) throw new RangeError('fixed item');
      this.fixedSymbol(257 + length - 3);
      this.code(distance - 1, 5);
      for (let i = 0; i < length; i++) this.output.push(this.output[this.output.length - distance]!);
    }
    return this.fixedSymbol(256);
  }

  fixedLiterals(data: ArrayLike<number>, final: boolean): this {
    return this.fixed(Array.from(data), final);
  }

  /** Lengths of a complete prefix code over `count` symbols (two or more). */
  static completeLengths(count: number): number[] {
    let k = 1;
    while (1 << k < count) k++;
    const shorter = (1 << k) - count;
    return Array.from({ length: count }, (_, i) => (i < shorter ? k - 1 : k));
  }

  /** Canonical codes for code lengths (RFC 1951 §3.2.2). */
  static canonical(lengths: readonly number[]): number[] {
    const max = Math.max(...lengths);
    const counts = new Array(max + 1).fill(0);
    for (const l of lengths) if (l > 0) counts[l]++;
    const next = new Array(max + 2).fill(0);
    let code = 0;
    for (let bits = 1; bits <= max; bits++) {
      code = (code + counts[bits - 1]) << 1;
      next[bits] = code;
    }
    return lengths.map((l) => (l > 0 ? next[l]++ : 0));
  }

  /**
   * A dynamic-Huffman block of literals only: the literal/length code covers the distinct bytes of `data` and end-of-block with a
   * complete code; the distance code is one code of length 1; the code lengths are sent with symbols 0–15 and the zero runs 17 and 18.
   */
  dynamic(data: ArrayLike<number>, final: boolean): this {
    const used = [...new Set([...Array.from(data), 256])].sort((a, b) => a - b);
    const symbolLengths = DeflateWriter.completeLengths(Math.max(2, used.length));
    const literalLengths = new Array(257).fill(0);
    used.forEach((s, i) => (literalLengths[s] = symbolLengths[i]));
    if (used.length === 1) literalLengths[0] = 1;
    const all = [...literalLengths, 1];
    const sequence: [number, number, number][] = [];
    for (let i = 0; i < all.length;) {
      if (all[i] === 0) {
        let run = 0;
        while (i + run < all.length && all[i + run] === 0 && run < 138) run++;
        if (run >= 11) { sequence.push([18, run - 11, 7]); i += run; continue; }
        if (run >= 3) { sequence.push([17, run - 3, 3]); i += run; continue; }
      }
      sequence.push([all[i]!, 0, 0]);
      i++;
    }
    const clSymbols = [...new Set(sequence.map((x) => x[0]))].sort((a, b) => a - b);
    const clSymbolLengths = DeflateWriter.completeLengths(Math.max(2, clSymbols.length));
    const clLengths = new Array(19).fill(0);
    clSymbols.forEach((s, i) => (clLengths[s] = clSymbolLengths[i]));
    if (clSymbols.length === 1) clLengths[clSymbols[0] === 0 ? 1 : 0] = 1;
    let hclen = 19;
    while (hclen > 4 && clLengths[CODE_LENGTH_ORDER[hclen - 1]!] === 0) hclen--;
    const clCodes = DeflateWriter.canonical(clLengths);
    const literalCodes = DeflateWriter.canonical(literalLengths);
    this.bits(final ? 1 : 0, 1).bits(2, 2).bits(0, 5).bits(0, 5).bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) this.bits(clLengths[CODE_LENGTH_ORDER[i]!], 3);
    for (const [symbol, extra, extraBits] of sequence) this.code(clCodes[symbol]!, clLengths[symbol]).bits(extra, extraBits);
    for (let i = 0; i < data.length; i++) {
      this.code(literalCodes[data[i]!]!, literalLengths[data[i]!]);
      this.output.push(data[i]!);
    }
    return this.code(literalCodes[256]!, literalLengths[256]);
  }
}

// ---------------------------------------------------------------- packages

export type JsonObject = { [key: string]: unknown };

/** A synthetic ACS 2.1 character with two animations, an idle state and two images (GUID 11111111-1111-1111-1111-111111111111). */
export const ACS = buildAcs({
  images: [solid(4, 4, 1), solid(4, 4, 2)],
  animations: [
    { name: 'Wave', frames: [{ layers: [[0, 0, 0]] }, { layers: [[1, 0, 0]] }] },
    { name: 'Idle', frames: [{ layers: [[0, 0, 0]] }] },
  ],
  states: { Idling: ['Idle'] },
});
export const ACS_GUID = '11111111-1111-1111-1111-111111111111';
export const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3]);
export const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
export const WAV = pcm16Sound(50);
export { pcm16Sound };

/**
 * An MPEG audio stream of `frames` frames (MPEG-1 Layer III, 128 kbit/s, 44.1 kHz: 417-byte frames of 1,152 samples) with an optional
 * ID3v2 tag before and ID3v1 tag after; `header` replaces the frame header.
 */
export function mp3(frames: number, options: { id3v2?: boolean; id3v1?: boolean; header?: number[]; frameLength?: number } = {}): Uint8Array {
  const s: number[] = [];
  const frameLength = options.frameLength ?? 417;
  if (options.id3v2) s.push(0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 20, ...new Array(20).fill(0));
  for (let i = 0; i < frames; i++) s.push(...(options.header ?? [0xff, 0xfb, 0x90, 0x00]), ...new Array(frameLength - 4).fill(0));
  if (options.id3v1) s.push(0x54, 0x41, 0x47, ...new Array(125).fill(0));
  return Uint8Array.from(s);
}
/** Duration estimate of {@link mp3}: ⌊frames × 1152 × 1000 ÷ 44100⌋. */
export const mp3Ms = (frames: number) => Math.floor((frames * 1152 * 1000) / 44100);

export function entry(id: string, path: string, data: Uint8Array): JsonObject {
  return { id, path, size: data.length, sha256: sha(data) };
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'text/plain': 'txt', 'text/markdown': 'md', 'application/json': 'json',
};

/** Builds packages for tests: a manifest plus files, through {@link TestZip}. */
export class TestPack {
  files: { path: string; data: Uint8Array; deflate: boolean }[] = [];
  zip: ((zip: TestZip) => void) | null = null;
  /** Raw manifest bytes instead of serializing {@link manifest}. */
  manifestBytes: Uint8Array | null = null;
  constructor(public manifest: JsonObject) {}

  file(path: string, data: Uint8Array, deflateIt = true): this {
    this.files.push({ path, data, deflate: deflateIt });
    return this;
  }

  array(member: string): JsonObject[] {
    return (this.manifest[member] ??= []) as JsonObject[];
  }

  character(id: string, data: Uint8Array, path?: string, configure?: (e: JsonObject) => void): this {
    path ??= `characters/${id}.acs`;
    const e = entry(id, path, data);
    configure?.(e);
    this.array('characters').push(e);
    return this.file(path, data);
  }

  script(id: string, text: string, options: { language?: string; entries?: string[]; path?: string; configure?: (e: JsonObject) => void } = {}): this {
    const data = enc(text);
    const path = options.path ?? (options.language === undefined ? `scripts/${id}.charscript` : `scripts/${options.language.toLowerCase()}/${id}.charscript`);
    const e = entry(id, path, data);
    if (options.language !== undefined) e['language'] = options.language;
    e['entries'] = options.entries ?? ['Main'];
    options.configure?.(e);
    this.array('scripts').push(e);
    this.manifest['requires'] ??= { characterScript: '1.0' };
    return this.file(path, data);
  }

  resource(id: string, type: string, data: Uint8Array, options: { language?: string; path?: string; durationMs?: number; configure?: (e: JsonObject) => void } = {}): this {
    const extension = EXTENSIONS[type] ?? 'bin';
    const path = options.path ?? (options.language === undefined ? `res/${id}.${extension}` : `res/${options.language.toLowerCase()}/${id}.${extension}`);
    const e = entry(id, path, data);
    if (options.language !== undefined) e['language'] = options.language;
    e['type'] = type;
    if (options.durationMs !== undefined) e['durationMs'] = options.durationMs;
    options.configure?.(e);
    this.array('resources').push(e);
    return this.file(path, data);
  }

  static baseManifest(languages: string | null = 'en'): JsonObject {
    const m: JsonObject = { characterpack: '1.0', id: 'org.example.test', version: '1.0.0', name: 'Test' };
    if (languages !== null) m['languages'] = languages.split(',');
    m['characters'] = [];
    return m;
  }

  /** One character only. */
  static minimal(): TestPack {
    return new TestPack(TestPack.baseManifest()).character('robot', ACS, undefined, (e) => (e['guid'] = ACS_GUID));
  }

  static readonly mainScript = 'Version 1.0\nPublic Sub Main()\n    LoadCharacter("robot")\n    LoadResource("hello")\nEnd Sub\n';

  /** A package with every kind of entry: a character, two script variants, resources of every media type with language variants. */
  static valid(): TestPack {
    const p = new TestPack(TestPack.baseManifest('en,cs'));
    Object.assign(p.manifest, { defaultCharacter: 'robot', defaultScript: 'intro', preview: 'preview', licenseText: 'license', description: { en: 'A test', cs: 'Zkouška' } });
    p.character('robot', ACS, undefined, (e) => Object.assign(e, { guid: ACS_GUID, icon: 'preview' }));
    p.script('intro', TestPack.mainScript, { language: 'en' });
    p.script('intro', TestPack.mainScript.replace('Main()', 'MAIN()'), { language: 'cs' });
    p.resource('preview', 'image/png', PNG, { path: 'images/preview.png' });
    p.resource('photo', 'image/jpeg', JPEG);
    p.resource('hello', 'audio/wav', WAV, { language: 'en' });
    p.resource('hello', 'audio/wav', pcm16Sound(60), { language: 'cs' });
    p.resource('speech', 'audio/mpeg', mp3(20, { id3v2: true, id3v1: true }), { durationMs: mp3Ms(20) });
    p.resource('license', 'text/markdown', enc('# License\nČeština'));
    p.resource('words', 'text/plain', enc('hello'), { language: 'en' });
    p.resource('data', 'application/json', enc('{"a":[1,2.5e3,{"b":null}]}'));
    return p;
  }

  manifestJson(): Uint8Array {
    return this.manifestBytes ?? enc(JSON.stringify(this.manifest));
  }

  toZip(): TestZip {
    const zip = new TestZip();
    zip.add('characterpack.json', this.manifestJson());
    for (const f of this.files) zip.add(f.path, f.data, f.deflate);
    this.zip?.(zip);
    return zip;
  }

  build(): Uint8Array {
    return this.toZip().build().bytes;
  }

  open(options?: PackOptions): PackOpenResult {
    return CharacterPack.open(this.build(), options);
  }

  openValid(options?: PackOptions): CharacterPack {
    const result = this.open(options);
    if (!result.pack) throw new Error('Expected the package to open: ' + JSON.stringify(result.error));
    return result.pack;
  }
}

// ---------------------------------------------------------------- fake script checker

/**
 * A script checker for the port tests (§12.2). It understands a tiny line language instead of CharacterScript: `Version 1.0`;
 * `Public Sub Name(ByVal A As Long, Optional B As String)`; calls `LoadCharacter("id")`, `LoadResource("id")`, `LoadResString("id")`,
 * `HostCharacter("name")`, `HostObject("name", Interface)`; and `Error code` / `Warning code` lines that report a diagnostic. At the
 * deep level it resolves ids against the environment and reports `unchecked-member` for a host object whose interface has no
 * description. A script containing `NoFacts` has no facts.
 */
export class FakeChecker implements PackScriptChecker {
  readonly requests: ScriptCheckRequest[] = [];
  constructor(readonly supportedVersion: PackVersion = PackVersion.of(1, 0)) {}

  check(request: ScriptCheckRequest): ScriptCheckResult {
    this.requests.push(request);
    const diagnostics: ScriptCheckDiagnostic[] = [];
    let version: PackVersion | null = null;
    const subs: ScriptCheckProcedure[] = [];
    const characters: string[] = [], resources: string[] = [], strings: string[] = [], hostCharacters: string[] = [];
    const hostObjects: PackHostObject[] = [];
    request.text.split('\n').forEach((raw, i) => {
      const line = raw.trim(), number = i + 1;
      const v = /^Version (\d+\.\d+)$/.exec(line);
      if (v) version = PackVersion.parse(v[1]!);
      const sub = /^Public Sub (\w+)\((.*)\)$/.exec(line);
      if (sub) subs.push({ name: sub[1]!, parameters: sub[2]!.split(',').map((p) => p.trim()).filter((p) => p.length > 0).map(parameter) });
      for (const call of line.matchAll(/(LoadCharacter|LoadResource|LoadResString|HostCharacter|HostObject)\("([^"]*)"(?:, (\w+))?\)/g)) {
        const kind = call[1]!, name = call[2]!;
        if (kind === 'LoadCharacter') characters.push(name);
        else if (kind === 'LoadResource') resources.push(name);
        else if (kind === 'LoadResString') strings.push(name);
        else if (kind === 'HostCharacter') hostCharacters.push(name);
        else hostObjects.push({ name, interface: call[3]! });
        const env = request.environment;
        if (env) {
          const unresolved = kind === 'LoadCharacter' ? env.characters.every((c) => c.id !== name)
            : kind === 'LoadResource' || kind === 'LoadResString' ? env.resources.every((r) => r.id !== name) : false;
          if (unresolved)
            diagnostics.push({ code: kind === 'LoadCharacter' ? 'character-unresolved' : 'resource-unresolved', severity: 'error', line: number, column: call.index! + 1, message: `${name} is not in the package.` });
          if (kind === 'HostObject' && !env.interfaceDescriptions.some((d) => d.includes(`"interface":"${call[3]}"`) || d.includes(`"interface": "${call[3]}"`)))
            diagnostics.push({ code: 'unchecked-member', severity: 'warning', line: number, column: call.index! + 1, message: 'No interface description.' });
        }
      }
      const report = /^(Error|Warning) ([\w-]+)$/.exec(line);
      if (report) diagnostics.push({ code: report[2]!, severity: report[1] === 'Error' ? 'error' : 'warning', line: number, column: 1, message: 'reported' });
    });
    const facts = {
      version, publicSubs: subs, loadCharacterIds: characters, loadResourceIds: resources, loadResStringIds: strings, hostCharacters, hostObjects,
    };
    return { diagnostics, facts: request.text.includes('NoFacts') ? null : facts };
  }
}

function parameter(text: string): ScriptCheckParameter {
  const words = text.split(' ').filter((w) => w.length > 0);
  const remove = (w: string) => {
    const i = words.indexOf(w);
    if (i >= 0) words.splice(i, 1);
    return i >= 0;
  };
  const optional = remove('Optional');
  const byRef = !remove('ByVal');
  remove('ByRef');
  const name = words[0]!;
  const isArray = name.endsWith('()');
  return { name: isArray ? name.slice(0, -2) : name, type: words.length > 2 ? words[2]! : 'Variant', byRef, optional, isArray };
}
