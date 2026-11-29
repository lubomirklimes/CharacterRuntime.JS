import { foldCase, guidText, i16, i32, u16, u32, utf16 } from './binary.js';
import { CompoundFile, hasCompoundFileSignature } from './compound-file.js';
import { AcsFormatError } from './errors.js';
import { MAX_FILE_BYTES, ordinal } from './acs2-reader.js';
import { BlockWriter } from './metadata.js';
import { decodeLz, MAX_DECODED_BYTES } from './lz.js';
import { MAX_IMAGES } from './image.js';
import type { Animation, Character, Frame, MouthRecord, RetainedBlock } from './model.js';

const HEADER_SIGNATURE = 0xabcdabc1;
const HEADER_STREAM = 'char.acf';
const MAX_STRING = 65536;
const NO_IMAGE = 0xffff;
/** Default budget of decoded ACS 1.5 animation streams kept for image and sound reads. */
export const ACS15_STREAM_CACHE_BYTES = 8 * 1024 * 1024;

class ParseError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** A strict cursor over a decoded payload: every failure is `legacy-structure` (or `unsupported-string`). */
class Cursor {
  pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get remaining(): number {
    return this.bytes.length - this.pos;
  }
  take(count: number, what: string): number {
    if (count < 0 || count > this.remaining) throw new ParseError('legacy-structure', `Truncated ${what} at 0x${this.pos.toString(16)}.`);
    const at = this.pos;
    this.pos += count;
    return at;
  }
  u8(what: string): number {
    return this.bytes[this.take(1, what)]!;
  }
  u16(what: string): number {
    return u16(this.bytes, this.take(2, what));
  }
  i16(what: string): number {
    return i16(this.bytes, this.take(2, what));
  }
  u32(what: string): number {
    return u32(this.bytes, this.take(4, what));
  }
  i32(what: string): number {
    return i32(this.bytes, this.take(4, what));
  }
  length(what: string): number {
    const n = this.u32(what);
    if (n > this.remaining) throw new ParseError('legacy-structure', `${what} ${n} exceeds the ${this.remaining} remaining bytes.`);
    return n;
  }
  string(what: string): string {
    const n = this.u32(`${what} length`);
    if (n === 0) return '';
    if (n > MAX_STRING) throw new ParseError('legacy-structure', `${what} declares ${n} UTF-16 units (policy ${MAX_STRING}).`);
    const at = this.take(n * 2, what);
    const value = utf16(this.bytes, at, n);
    if (value === null) throw new ParseError('unsupported-string', `${what} contains unpaired UTF-16 code units.`);
    return value;
  }
}

interface AnimationEntry {
  readonly name: string;
  readonly streamName: string;
  readonly returnName: string;
  readonly checksum: number;
}

interface Header {
  readonly versionWord: number;
  readonly minor: number;
  readonly animations: AnimationEntry[];
  readonly guid: string;
  readonly name: string;
  readonly description: string;
  readonly extra: string;
  readonly width: number;
  readonly height: number;
  readonly transparentIndex: number;
  readonly style: number;
  readonly tts: Uint8Array | null;
  readonly balloon: Uint8Array | null;
  readonly palette: Uint32Array;
  readonly states: Map<string, readonly string[]>;
}

interface StreamImage { readonly pixelOffset: number; readonly pixelLength: number; readonly regionLength: number }
interface StreamSound { readonly dataOffset: number; readonly length: number }
interface StreamMouth { readonly shape: number; readonly size: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly pixelOffset: number }
interface StreamFrame { readonly image: number; readonly sound: number; readonly duration: number; readonly branches: number[]; readonly mouths: StreamMouth[] }
interface AnimationLayout { readonly sounds: StreamSound[]; readonly images: StreamImage[]; readonly frames: StreamFrame[] }

/** @internal Where a runtime image index comes from. */
export interface Acs15ImageOrigin {
  readonly animation: number;
  readonly pixelOffset: number;
  readonly pixelLength: number;
  readonly width: number;
  readonly height: number;
}
/** @internal Where a runtime sound index comes from. */
export interface Acs15SoundOrigin {
  readonly animation: number;
  readonly dataOffset: number;
  readonly length: number;
}
/** An animation whose stream cannot be loaded, with a diagnostic category (`missing-stream`, `envelope`, `compression`, `structure`). */
export interface UnavailableAnimation {
  readonly name: string;
  readonly streamName: string;
  readonly category: string;
  readonly message: string;
}

function parseHeader(d: Uint8Array): Header {
  const r = new Cursor(d);
  const versionWord = r.u32('version');
  const major = versionWord >>> 16, minor = versionWord & 0xffff;
  if (major !== 1 || (minor !== 30 && minor !== 31)) throw new ParseError('legacy-version', `Decoded version ${major}.${minor} is not 1.30 or 1.31.`);
  const count = r.u16('animation count');
  const animations: AnimationEntry[] = [];
  const names = new Set<string>();
  for (let i = 0; i < count; i++) {
    const entry = { name: r.string('animation name'), streamName: r.string('stream name'), returnName: r.string('return name'), checksum: r.u32('checksum') };
    if (entry.name.length === 0) throw new ParseError('legacy-structure', `Animation ${i} has an empty name.`);
    const key = foldCase(entry.name);
    if (names.has(key)) throw new ParseError('legacy-structure', `Duplicate animation name '${entry.name}'.`);
    names.add(key);
    animations.push(entry);
  }
  const guid = guidText(d, r.take(16, 'GUID'));
  const name = r.string('name'), description = r.string('description'), extra = r.string('extra description');
  const width = r.u16('width'), height = r.u16('height');
  if (width === 0 || width > 2048 || height === 0 || height > 2048) throw new ParseError('legacy-structure', `Character frame ${width}x${height} is outside 1..2048.`);
  const transparentIndex = r.u8('transparent index');
  const style = r.u32('style');
  let tts: Uint8Array | null = null, balloon: Uint8Array | null = null;
  if ((style & 0x20) !== 0) {
    // Re-serialized in the ACS 2.1 layout without the optional voice part (ACS15.md §6).
    const at = r.take(38, 'TTS block');
    const w = new BlockWriter();
    w.raw(d.subarray(at, at + 38));
    w.u8(0);
    tts = w.toArray();
  }
  if ((style & 0x200) !== 0) {
    const head = r.take(14, 'balloon block');
    const fontLength = r.u32('balloon font length');
    if (fontLength > MAX_STRING) throw new ParseError('legacy-structure', 'Balloon font name exceeds the string policy.');
    const fontAt = r.take(fontLength * 2, 'balloon font');
    if (fontLength > 0 && utf16(d, fontAt, fontLength) === null) throw new ParseError('unsupported-string', 'Balloon font name contains unpaired UTF-16 code units.');
    const metrics = r.take(6, 'balloon font metrics');
    const tail = r.take(minor >= 31 ? 4 : 3, 'balloon tail');
    const w = new BlockWriter();
    w.raw(d.subarray(head, head + 14));
    w.string(d.subarray(fontAt, fontAt + fontLength * 2), fontLength);
    w.raw(d.subarray(metrics, metrics + 6));
    const words = new Uint8Array(4);
    words.set(d.subarray(tail, tail + (minor >= 31 ? 4 : 3)));
    w.raw(words);
    balloon = w.toArray();
  }
  const paletteCount = r.u32('palette count');
  if (paletteCount === 0 || paletteCount > 256) throw new ParseError('legacy-structure', `Palette count ${paletteCount} is outside 1..256.`);
  const palette = new Uint32Array(paletteCount);
  for (let i = 0; i < paletteCount; i++) palette[i] = r.u32('palette entry');
  const stateCount = r.u16('state count');
  const states = new Map<string, readonly string[]>();
  for (let i = 0; i < stateCount; i++) {
    const state = r.string('state name');
    const members = r.u16('state member count');
    const list: string[] = [];
    for (let j = 0; j < members; j++) list.push(r.string('state member'));
    if (states.has(state)) throw new ParseError('legacy-structure', `Duplicate state name '${state}'.`);
    states.set(state, list);
  }
  if (r.remaining !== 0) throw new ParseError('legacy-structure', `${r.remaining} trailing bytes after the states.`);
  return { versionWord, minor, animations, guid, name, description, extra, width, height, transparentIndex, style, tts, balloon, palette, states };
}

function parseAnimation(d: Uint8Array, width: number, height: number): AnimationLayout {
  const r = new Cursor(d);
  const framePixels = ((width + 3) & ~3) * height;
  const soundCount = r.u16('sound count');
  const sounds: StreamSound[] = [];
  for (let i = 0; i < soundCount; i++) {
    const length = r.length('sound size');
    sounds.push({ dataOffset: r.pos, length });
    r.take(length, 'sound data');
  }
  const imageCount = r.u16('image count');
  const images: StreamImage[] = [];
  for (let i = 0; i < imageCount; i++) {
    const length = r.length('image size');
    if (length !== framePixels) throw new ParseError('legacy-structure', `Image ${i} declares ${length} pixel bytes; the frame needs ${framePixels}.`);
    const flag = r.u8('image flag');
    if (flag !== 0) throw new ParseError('legacy-structure', `Image ${i} has flag ${flag}; only 0 is supported.`);
    const pixelOffset = r.take(length, 'image pixels');
    const regionLength = r.length('region size');
    r.take(regionLength, 'region');
    images.push({ pixelOffset, pixelLength: length, regionLength });
  }
  const frameCount = r.u16('frame count');
  const frames: StreamFrame[] = [];
  for (let i = 0; i < frameCount; i++) {
    const image = r.u16('frame image'), sound = r.i16('frame sound'), duration = r.u16('frame duration');
    r.u16('frame word +6');
    r.u16('frame word +8');
    if (image !== NO_IMAGE && image >= imageCount) throw new ParseError('legacy-structure', `Frame ${i} references image ${image} of ${imageCount}.`);
    if (sound < -1 || sound >= soundCount) throw new ParseError('legacy-structure', `Frame ${i} references sound ${sound} of ${soundCount}.`);
    const branchCount = r.u8('branch count');
    const branches: number[] = [];
    for (let b = 0; b < branchCount; b++) branches.push(r.u32('branch'));
    const overlayCount = r.u8('mouth overlay count');
    const mouths: StreamMouth[] = [];
    for (let m = 0; m < overlayCount; m++) {
      const shape = r.u8('mouth shape'), size = r.u32('mouth size');
      if (size === 0) { mouths.push({ shape, size: 0, x: 0, y: 0, width: 0, height: 0, pixelOffset: 0 }); continue; }
      r.u8('mouth flag'); // not interpreted: converted records use Replace 0
      const x = r.i16('mouth x'), y = r.i16('mouth y'), w = r.i16('mouth width'), h = r.i16('mouth height');
      if (w < 1 || h < 1 || size !== ((w + 3) & ~3) * h) throw new ParseError('legacy-structure', `Frame ${i} mouth ${m}: ${size} bytes do not match a ${w}x${h} bitmap.`);
      const pixelOffset = r.take(size, 'mouth pixels');
      mouths.push({ shape, size, x, y, width: w, height: h, pixelOffset });
    }
    frames.push({ image, sound, duration, branches, mouths });
  }
  if (r.remaining !== 0) throw new ParseError('legacy-structure', `${r.remaining} trailing bytes after the frames.`);
  return { sounds, images, frames };
}

/**
 * @internal An ACS 1.5 character opened for direct playback (ACS15.md): the compound file, the header and an ACS 2.x-shaped character
 * model, with images and sounds decoded on demand from a byte-bounded cache of expanded animation streams. Damaged animation streams
 * make only their own animation unavailable.
 */
export class Acs15File {
  readonly character: Character;
  readonly unavailable: readonly UnavailableAnimation[];
  readonly images: readonly Acs15ImageOrigin[];
  readonly sounds: readonly Acs15SoundOrigin[];
  private readonly container: CompoundFile;
  private readonly entries: readonly AnimationEntry[];
  private readonly versionWord: number;
  private readonly width: number;
  private readonly height: number;
  private readonly cache = new Map<number, Uint8Array>(); // insertion order = least recently used first
  private cachedBytes = 0;

  constructor(bytes: Uint8Array, private readonly streamBudget = ACS15_STREAM_CACHE_BYTES) {
    if (bytes.length > MAX_FILE_BYTES) throw new AcsFormatError('limit', 'File exceeds 256 MiB policy.');
    if (!hasCompoundFileSignature(bytes)) throw new AcsFormatError('signature', 'Not a compound file.');
    this.container = new CompoundFile(bytes);
    const headerStream = this.container.find(HEADER_STREAM);
    if (!headerStream) throw new AcsFormatError('unsupported-format', 'Compound file has no char.acf stream; it is not an ACS 1.5 character.');
    const raw = this.container.read(headerStream);
    if (raw.length < 12 || u32(raw, 0) !== HEADER_SIGNATURE) throw new AcsFormatError('unsupported-format', 'char.acf does not start with the ACS 1.5 signature.');
    const decodedSize = u32(raw, 4), encodedSize = u32(raw, 8);
    if (encodedSize + 12 !== raw.length) throw new AcsFormatError('legacy-envelope', 'char.acf encoded size does not match its stream.');
    if (decodedSize > MAX_DECODED_BYTES) throw new AcsFormatError('limit', 'char.acf decoded size exceeds the decompressor policy.');
    let data: Uint8Array;
    try {
      data = decodeLz(raw.subarray(12), decodedSize);
    } catch (e) {
      throw new AcsFormatError('legacy-compression', `char.acf: ${(e as Error).message}`);
    }
    let h: Header;
    try {
      h = parseHeader(data);
    } catch (e) {
      if (e instanceof ParseError) throw new AcsFormatError(e.code, `char.acf: ${e.message}`);
      throw e;
    }
    this.entries = h.animations;
    this.versionWord = h.versionWord;
    this.width = h.width;
    this.height = h.height;

    const unavailable: UnavailableAnimation[] = [];
    const images: Acs15ImageOrigin[] = [], sounds: Acs15SoundOrigin[] = [];
    const animations: Animation[] = [];
    for (let a = 0; a < h.animations.length; a++) {
      const entry = h.animations[a]!;
      const loaded = this.load(a);
      if ('category' in loaded) { unavailable.push(loaded); continue; }
      const layout = loaded.layout;
      const imageBase = images.length, soundBase = sounds.length;
      for (const im of layout.images) images.push({ animation: a, pixelOffset: im.pixelOffset, pixelLength: im.pixelLength, width: h.width, height: h.height });
      for (const so of layout.sounds) sounds.push({ animation: a, dataOffset: so.dataOffset, length: so.length });
      const frames: Frame[] = layout.frames.map((fr) => {
        const mouths: MouthRecord[] = [];
        for (const mo of fr.mouths) {
          if (mo.size === 0) continue; // empty records are dropped
          const global = images.length;
          if (global > 0xffff) throw new AcsFormatError('limit', 'More than 65,536 images cannot be referenced by mouth records.');
          images.push({ animation: a, pixelOffset: mo.pixelOffset, pixelLength: mo.size, width: mo.width, height: mo.height });
          mouths.push({ shape: mo.shape, replace: 0, image: global, x: mo.x, y: mo.y, anchorX: 0, anchorY: 0 });
        }
        return {
          layers: fr.image === NO_IMAGE ? [] : [{ image: imageBase + fr.image, x: 0, y: 0 }],
          sound: fr.sound < 0 ? fr.sound : soundBase + fr.sound,
          durationTicks: fr.duration,
          exitFrame: -1,
          branches: fr.branches.map((w) => ({ target: w & 0xffff, percent: w >>> 16 })),
          mouths,
        };
      });
      animations.push({ name: entry.name, storedName: entry.name, returnType: entry.returnName.length > 0 ? 0 : 2, returnName: entry.returnName, frames, trailingBytes: new Uint8Array(0) });
    }
    if (images.length > MAX_IMAGES) throw new AcsFormatError('image-limit', 'Image count exceeds decode policy.');
    const retained: RetainedBlock[] = [];
    if (h.tts) retained.push({ kind: 'tts', offset: 0, bytes: h.tts });
    if (h.balloon) retained.push({ kind: 'balloon', offset: 0, bytes: h.balloon });
    this.images = images;
    this.sounds = sounds;
    this.unavailable = unavailable;
    this.character = {
      format: 'acs15', major: 1, minor: h.minor, guid: h.guid, width: h.width, height: h.height, transparentIndex: h.transparentIndex,
      style: h.style, headerWord: 0, names: [{ language: 0x0409, name: h.name, description: h.description, extra: h.extra }],
      palette: h.palette, states: h.states, animations, imageCount: images.length, soundCount: sounds.length, retained, warnings: [],
    };
  }

  /** Names of the unavailable animations in ordinal order. */
  get unavailableNames(): string[] {
    return this.unavailable.map((u) => u.name).sort(ordinal);
  }

  /** The decoded payload of a loaded legacy animation stream, from the bounded cache. */
  decodedStream(animation: number): Uint8Array {
    const hit = this.cache.get(animation);
    if (hit) {
      this.cache.delete(animation);
      this.cache.set(animation, hit);
      return hit;
    }
    const loaded = this.load(animation);
    if ('category' in loaded) throw new AcsFormatError('animation-index', 'Missing or unavailable legacy animation.');
    this.cache.set(animation, loaded.data);
    this.cachedBytes += loaded.data.length;
    // The stream just used stays, even when it alone exceeds the budget.
    for (const [key, value] of this.cache) {
      if (this.cachedBytes <= this.streamBudget || key === animation) break;
      this.cache.delete(key);
      this.cachedBytes -= value.length;
    }
    return loaded.data;
  }

  /** Drops every cached decoded stream. */
  clearCache(): void {
    this.cache.clear();
    this.cachedBytes = 0;
  }

  private load(index: number): { layout: AnimationLayout; data: Uint8Array } | UnavailableAnimation {
    const entry = this.entries[index]!;
    const unavailable = (category: string, message: string): UnavailableAnimation => ({ name: entry.name, streamName: entry.streamName, category, message });
    const stream = this.container.find(entry.streamName);
    if (!stream) return unavailable('missing-stream', `Stream '${entry.streamName}' does not exist.`);
    const raw = this.container.read(stream);
    if (raw.length < 17) return unavailable('envelope', 'Animation stream is shorter than its 17-byte envelope.');
    if (u32(raw, 0) !== this.versionWord) return unavailable('envelope', 'Stream version word differs from char.acf.');
    if (raw[8] !== 1) return unavailable('envelope', `Stream flag byte ${raw[8]} is not 1.`);
    const decodedSize = u32(raw, 9), encodedSize = u32(raw, 13);
    if (encodedSize + 17 !== raw.length) return unavailable('envelope', 'Encoded size does not match the stream.');
    if (decodedSize > MAX_DECODED_BYTES) return unavailable('envelope', 'Decoded size exceeds the decompressor policy.');
    let data: Uint8Array;
    try {
      data = decodeLz(raw.subarray(17), decodedSize);
    } catch (e) {
      return unavailable('compression', (e as Error).message);
    }
    try {
      return { layout: parseAnimation(data, this.width, this.height), data };
    } catch (e) {
      if (e instanceof ParseError) return unavailable('structure', e.message);
      throw e;
    }
  }
}
