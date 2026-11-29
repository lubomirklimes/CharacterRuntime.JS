import { guidText, u16, u32, i16, utf16 } from './binary.js';
import { AcsFormatError } from './errors.js';
import type { Animation, Character, Frame, FrameBranch, FrameLayer, LocalizedName, MouthRecord, RetainedBlock } from './model.js';

/** Largest character file (256 MiB, ACS.md §10). */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_RECORDS = 100_000;
const MAX_STRING_UNITS = 65536;
const MAX_TOTAL_STRING_UNITS = 16 * 1024 * 1024;

/** @internal */
export interface Locator {
  readonly offset: number;
  readonly size: number;
}

/** @internal The parsed file: the character model and the record locators of its images and sounds. */
export interface Acs2File {
  readonly character: Character;
  readonly images: readonly Locator[];
  readonly sounds: readonly Locator[];
}

function fail(code: string, message: string): never {
  throw new AcsFormatError(code, message);
}

interface Budget {
  retained: number;
  stringUnits: number;
}

/** A bounded reader restricted to one block of the file. */
class Cursor {
  constructor(private readonly bytes: Uint8Array, private pos: number, private readonly end: number, private readonly budget: Budget) {}
  get position(): number {
    return this.pos;
  }
  get remaining(): number {
    return this.end - this.pos;
  }
  take(count: number): number {
    if (count < 0 || count > this.remaining) fail('bounds', `Truncated block at ${this.pos}, need ${count}, remaining ${this.remaining}.`);
    const at = this.pos;
    this.pos += count;
    return at;
  }
  skip(count: number): void {
    if (count > 0x7fffffff) fail('limit', 'Skip exceeds limit.');
    this.take(count);
  }
  u8(): number {
    return this.bytes[this.take(1)]!;
  }
  u16(): number {
    return u16(this.bytes, this.take(2));
  }
  i16(): number {
    return i16(this.bytes, this.take(2));
  }
  u32(): number {
    return u32(this.bytes, this.take(4));
  }
  count(minimumBytes: number, maximum = MAX_RECORDS): number {
    const count = this.u32();
    if (count > maximum || count > Math.floor(this.remaining / minimumBytes)) fail('limit', 'Invalid/excessive record count.');
    return count;
  }
  string(): string {
    const length = this.u32();
    if (length === 0) return '';
    if (length > MAX_STRING_UNITS) fail('limit', 'String exceeds 65536 UTF-16 units.');
    this.budget.stringUnits += length;
    if (this.budget.stringUnits > MAX_TOTAL_STRING_UNITS) fail('limit', 'Aggregate parsed strings exceed 16 million UTF-16 units.');
    const at = this.take(length * 2);
    const value = utf16(this.bytes, at, length);
    if (value === null) fail('unsupported-string', 'Unpaired UTF-16 code units cannot be represented losslessly.');
    if (this.u16() !== 0) fail('string-terminator', 'Expected UTF-16 NUL terminator.');
    return value;
  }
}

function validate(bytes: Uint8Array, loc: Locator): void {
  if (loc.offset > bytes.length || loc.size > bytes.length - loc.offset || (loc.size > 0 && loc.offset < 36))
    fail('bounds', `Invalid block ${loc.offset}+${loc.size} in ${bytes.length} bytes.`);
}

function section(bytes: Uint8Array, loc: Locator, budget: Budget): Cursor {
  validate(bytes, loc);
  return new Cursor(bytes, loc.offset, loc.offset + loc.size, budget);
}

function readAssets(bytes: Uint8Array, loc: Locator, budget: Budget): Locator[] {
  if (loc.size === 0) return [];
  const r = section(bytes, loc, budget);
  const count = r.count(12);
  const result = new Array<Locator>(count);
  for (let i = 0; i < count; i++) {
    const block = { offset: r.u32(), size: r.u32() };
    validate(bytes, block);
    r.u32(); // word3: preserved in the file, not interpreted
    result[i] = block;
  }
  return result;
}

/** @internal Reads an ACS 2.x file (ACS.md §2–§11). Loading is all-or-nothing; the first failing check gives the error code. */
export function readAcs2(bytes: Uint8Array): Acs2File {
  if (bytes.length > MAX_FILE_BYTES) fail('limit', 'File exceeds 256 MiB policy.');
  const budget: Budget = { retained: 0, stringUnits: 0 };
  let r = new Cursor(bytes, 0, bytes.length, budget);
  const signature = r.u32();
  if (signature === 0xabcdabc1 || signature === 0xe011cfd0) fail('unsupported-version', 'Legacy ACS or structured-storage candidate; not an ACS 2 file.');
  if (signature === 0xabcdabc4) fail('unsupported-format', 'ACF is not ACS.');
  if (signature !== 0xabcdabc3) fail('signature', 'Expected ACS signature C3 AB CD AB.');
  const sections: Locator[] = [];
  for (let i = 0; i < 4; i++) sections.push({ offset: r.u32(), size: r.u32() });
  for (const loc of sections) validate(bytes, loc);

  const retained: RetainedBlock[] = [];
  const retain = (start: number, end: number): Uint8Array => {
    budget.retained += end - start;
    if (budget.retained > MAX_FILE_BYTES) fail('limit', 'Aggregate opaque retention exceeds 256 MiB policy (possibly overlapping blocks).');
    return bytes.subarray(start, end);
  };
  const keep = (kind: string, start: number, end: number) => {
    if (end > start) retained.push({ kind, offset: start, bytes: retain(start, end) });
  };

  r = section(bytes, sections[0]!, budget);
  const minor = r.u16(), major = r.u16();
  if (major !== 2) fail('unsupported-version', `Header version ${major}.${minor} is not ACS 2.`);
  const namesLoc: Locator = { offset: r.u32(), size: r.u32() };
  validate(bytes, namesLoc);
  const guid = guidText(bytes, r.take(16));
  const width = r.u16(), height = r.u16();
  const transparentIndex = r.u8();
  const style = r.u32(), headerWord = r.u32();
  if ((style & 0x20) !== 0) {
    const start = r.position;
    r.skip(38);
    if (r.u8() !== 0) {
      r.u16();
      r.string();
      r.skip(4);
      r.string();
    }
    keep('tts', start, r.position);
  }
  if ((style & 0x200) !== 0) {
    const start = r.position;
    r.skip(14);
    r.string();
    r.skip(10);
    keep('balloon', start, r.position);
  }
  const paletteCount = r.count(4, 256);
  const palette = new Uint32Array(paletteCount);
  for (let i = 0; i < paletteCount; i++) palette[i] = r.u32();
  const iconStart = r.position;
  if (r.u8() !== 0) {
    r.skip(r.u32());
    r.skip(r.u32());
  }
  keep('icon', iconStart, r.position);
  const states = new Map<string, readonly string[]>();
  const stateCount = r.u16();
  for (let i = 0; i < stateCount; i++) {
    const name = r.string();
    const count = r.u16();
    const members: string[] = [];
    for (let j = 0; j < count; j++) members.push(r.string());
    if (states.has(name)) fail('duplicate-state', 'Duplicate state name.');
    states.set(name, members);
  }
  keep('header-tail', r.position, r.position + r.remaining);

  const names: LocalizedName[] = [];
  if (namesLoc.size !== 0) {
    const n = section(bytes, namesLoc, budget);
    const count = n.u16();
    for (let i = 0; i < count; i++) names.push({ language: n.u16(), name: n.string(), description: n.string(), extra: n.string() });
    keep('names-tail', n.position, n.position + n.remaining);
  }

  const images = readAssets(bytes, sections[2]!, budget);
  const sounds = readAssets(bytes, sections[3]!, budget);
  const a = section(bytes, sections[1]!, budget);
  const animationCount = a.count(12);
  const entries: { name: string; block: Locator }[] = [];
  for (let i = 0; i < animationCount; i++) {
    const name = a.string();
    const block = { offset: a.u32(), size: a.u32() };
    validate(bytes, block);
    entries.push({ name, block });
  }
  keep('animation-index-tail', a.position, a.position + a.remaining);
  const indexTails: [Locator, string, number][] = [[sections[2]!, 'image-index-tail', images.length], [sections[3]!, 'sound-index-tail', sounds.length]];
  for (const [loc, kind, count] of indexTails) if (loc.size > 0) keep(kind, loc.offset + 4 + count * 12, loc.offset + loc.size);

  let frameBudget = MAX_RECORDS, layerBudget = 1_000_000;
  const warnings = new Set<string>();
  const animations: Animation[] = [];
  for (const entry of entries) {
    const f = section(bytes, entry.block, budget);
    const storedName = f.string();
    const returnType = f.u8();
    const returnName = f.string();
    const count = f.u16();
    frameBudget -= count;
    if (frameBudget < 0) fail('limit', 'Total frame budget exceeded.');
    const frames: Frame[] = new Array(count);
    for (let j = 0; j < count; j++) {
      const layerCount = f.u16();
      layerBudget -= layerCount;
      if (layerBudget < 0) fail('limit', 'Total layer budget exceeded.');
      const layers: FrameLayer[] = new Array(layerCount);
      for (let k = 0; k < layerCount; k++) layers[k] = { image: f.u32(), x: f.i16(), y: f.i16() };
      const sound = f.i16(), durationTicks = f.u16(), exitFrame = f.i16();
      const branchCount = f.u8();
      const branches: FrameBranch[] = new Array(branchCount);
      for (let k = 0; k < branchCount; k++) {
        const word = f.u32();
        branches[k] = { target: word & 0xffff, percent: word >>> 16 };
      }
      const mouthCount = f.u8();
      const mouthAt = f.take(mouthCount * 14);
      const mouths = readMouthRecords(bytes, mouthAt, mouthCount);
      if (sound < -1) warnings.add(`Unrecognized negative sound sentinel ${sound}; preserved verbatim, playback semantics unknown.`);
      if (layers.some((l) => l.image >= images.length) || sound >= sounds.length)
        fail('asset-reference', `Animation '${entry.name}', frame ${j}: image or sound reference outside the index.`);
      frames[j] = { layers, sound, durationTicks, exitFrame, branches, mouths };
    }
    const trailing = f.remaining;
    const trailingBytes = retain(f.position, f.position + trailing);
    f.take(trailing);
    animations.push({ name: entry.name, storedName, returnType, returnName, frames, trailingBytes });
  }

  // Gaps outside all known blocks (never a hidden copy of the whole file).
  const coverage = [...sections, namesLoc, ...entries.map((e) => e.block), ...images, ...sounds]
    .filter((x) => x.size > 0)
    .map((x, i) => ({ x, i }))
    .sort((p, q) => p.x.offset - q.x.offset || p.i - q.i)
    .map((p) => p.x);
  let covered = 36;
  for (const block of coverage) {
    if (block.offset > covered) keep('file-gap', covered, block.offset);
    covered = Math.max(covered, block.offset + block.size);
  }
  keep('file-trailer', covered, bytes.length);

  const character: Character = {
    format: 'acs2', major, minor, guid, width, height, transparentIndex, style, headerWord, names, palette, states, animations,
    imageCount: images.length, soundCount: sounds.length, retained,
    warnings: [...warnings].sort(ordinal),
  };
  return { character, images, sounds };
}

/** @internal Reads `count` 14-byte mouth records at `at`. */
export function readMouthRecords(bytes: Uint8Array, at: number, count: number): MouthRecord[] {
  const records: MouthRecord[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const p = at + i * 14;
    records[i] = { shape: bytes[p]!, replace: bytes[p + 1]!, image: u32(bytes, p + 2), x: i16(bytes, p + 6), y: i16(bytes, p + 8), anchorX: i16(bytes, p + 10), anchorY: i16(bytes, p + 12) };
  }
  return records;
}

/** Ordinal (UTF-16 code unit) string order. @internal */
export function ordinal(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
