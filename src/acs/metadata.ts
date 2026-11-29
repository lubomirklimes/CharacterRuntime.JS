import { guidText, i16, i32, u16, u32, utf16, writeU16, writeU32 } from './binary.js';
import type { BalloonMetadata, Character, TtsMetadata } from './model.js';

const MAX_STRING = 65536;

/** A strict reader of one retained metadata block: false on any problem (the block then stays opaque). */
class BlockReader {
  private pos = 0;
  constructor(private readonly data: Uint8Array) {}
  get end(): boolean {
    return this.pos === this.data.length;
  }
  private take(count: number): number | null {
    if (count < 0 || count > this.data.length - this.pos) return null;
    const at = this.pos;
    this.pos += count;
    return at;
  }
  u8(): number | null {
    const at = this.take(1);
    return at === null ? null : this.data[at]!;
  }
  u16(): number | null {
    const at = this.take(2);
    return at === null ? null : u16(this.data, at);
  }
  i16(): number | null {
    const at = this.take(2);
    return at === null ? null : i16(this.data, at);
  }
  u32(): number | null {
    const at = this.take(4);
    return at === null ? null : u32(this.data, at);
  }
  i32(): number | null {
    const at = this.take(4);
    return at === null ? null : i32(this.data, at);
  }
  guid(): string | null {
    const at = this.take(16);
    return at === null ? null : guidText(this.data, at);
  }
  string(): string | null {
    const count = this.u32();
    if (count === null) return null;
    if (count === 0) return '';
    if (count > MAX_STRING) return null;
    const at = this.take(count * 2);
    const terminator = this.u16();
    if (at === null || terminator === null || terminator !== 0) return null;
    return utf16(this.data, at, count);
  }
}

/** Parses a TTS block (ACS.md §3.2); null when it is not well formed. */
export function parseTtsBlock(block: Uint8Array): TtsMetadata | null {
  const r = new BlockReader(block);
  const engine = r.guid(), mode = r.guid(), speed = r.i32(), pitch = r.i16(), flag = r.u8();
  if (engine === null || mode === null || speed === null || pitch === null || flag === null || flag > 1) return null;
  let voice: TtsMetadata['voice'] = null;
  if (flag === 1) {
    const language = r.u16(), languageText = r.string(), gender = r.u16(), age = r.u16(), style = r.string();
    if (language === null || languageText === null || gender === null || age === null || style === null) return null;
    voice = { language, languageText, gender, age, style };
  }
  return r.end ? { engine, mode, speed, pitch, voice } : null;
}

/** Parses a balloon block (ACS.md §3.3); null when it is not well formed. */
export function parseBalloonBlock(block: Uint8Array): BalloonMetadata | null {
  const r = new BlockReader(block);
  const lines = r.u8(), charsPerLine = r.u8(), foreColor = r.u32(), backColor = r.u32(), borderColor = r.u32();
  if (lines === null || charsPerLine === null || foreColor === null || backColor === null || borderColor === null) return null;
  const fontName = r.string();
  if (fontName === null) return null;
  const fontHeight = r.i32(), fontWeight = r.u16(), unknownWord1 = r.u16(), unknownWord2 = r.u16();
  if (fontHeight === null || fontWeight === null || unknownWord1 === null || unknownWord2 === null || !r.end) return null;
  return { lines, charsPerLine, foreColor, backColor, borderColor, fontName, fontHeight, fontWeight, unknownWord1, unknownWord2 };
}

/** The metadata blocks of a character: typed views and whether a present block is malformed. */
export interface CharacterMetadata {
  readonly tts: TtsMetadata | null;
  readonly ttsMalformed: boolean;
  readonly balloon: BalloonMetadata | null;
  readonly balloonMalformed: boolean;
}

/** The typed TTS and balloon views of a character's retained blocks. */
export function characterMetadata(character: Character): CharacterMetadata {
  const ttsBlock = character.retained.find((b) => b.kind === 'tts');
  const balloonBlock = character.retained.find((b) => b.kind === 'balloon');
  const tts = ttsBlock ? parseTtsBlock(ttsBlock.bytes) : null;
  const balloon = balloonBlock ? parseBalloonBlock(balloonBlock.bytes) : null;
  return { tts, ttsMalformed: !!ttsBlock && tts === null, balloon, balloonMalformed: !!balloonBlock && balloon === null };
}

/** @internal A growable little-endian writer for re-serialized blocks. */
export class BlockWriter {
  private bytes: number[] = [];
  raw(values: ArrayLike<number>): void {
    for (let i = 0; i < values.length; i++) this.bytes.push(values[i]! & 0xff);
  }
  u8(v: number): void {
    this.bytes.push(v & 0xff);
  }
  u16(v: number): void {
    const b = new Uint8Array(2);
    writeU16(b, 0, v);
    this.raw(b);
  }
  u32(v: number): void {
    const b = new Uint8Array(4);
    writeU32(b, 0, v);
    this.raw(b);
  }
  string(units: Uint8Array, count: number): void {
    this.u32(count);
    if (count > 0) {
      this.raw(units);
      this.u16(0);
    }
  }
  toArray(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}
