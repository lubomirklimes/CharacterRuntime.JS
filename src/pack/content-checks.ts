// The content checks of CharacterPack.md §8 (step 4 of every entry read, §10.2) and the MP3 frame walk of §8.1.
import { WaveAudio } from '../acs/wave.js';
import { isRfc8259Json, isValidUtf8 } from './json.js';

/** The media types of §8. */
export const PACK_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'audio/wav', 'audio/mpeg', 'text/plain', 'text/markdown', 'application/json',
]);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function startsWith(bytes: Uint8Array, prefix: readonly number[], at = 0): boolean {
  if (bytes.length - at < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) if (bytes[at + i] !== prefix[i]) return false;
  return true;
}

/** Null when `bytes` pass the content check of `mediaType` (one of §8), otherwise the reason. */
export function checkContent(mediaType: string, bytes: Uint8Array): string | null {
  switch (mediaType) {
    case 'image/png': return startsWith(bytes, PNG_SIGNATURE) ? null : 'The data does not start with the PNG signature.';
    case 'image/jpeg': return startsWith(bytes, [0xff, 0xd8, 0xff]) ? null : 'The data does not start with the JPEG SOI marker FF D8 FF.';
    case 'audio/wav': return checkWave(bytes);
    case 'audio/mpeg': return checkMp3(bytes);
    case 'text/plain':
    case 'text/markdown': return isValidUtf8(bytes) ? null : 'The text is not valid UTF-8.';
    case 'application/json': return isRfc8259Json(bytes) ? null : 'The data is not valid UTF-8 JSON (RFC 8259).';
    default: throw new RangeError(`'${mediaType}' is not a media type of CharacterPack.md §8.`);
  }
}

/** The runtime's portable WAVE decoder must read the data (its codecs and policies). It faces untrusted bytes: any failure is a mismatch. */
function checkWave(bytes: Uint8Array): string | null {
  try {
    WaveAudio.read(bytes);
    return null;
  } catch (e) {
    return 'The portable WAVE decoder cannot read the data: ' + (e instanceof Error ? e.message : String(e));
  }
}

/** One MPEG audio Layer III frame header. `version` is 1 (MPEG-1) or 2 (MPEG-2). */
export interface Mp3FrameHeader {
  readonly version: number;
  readonly sampleRate: number;
  readonly bitrateKbps: number;
  readonly channels: number;
  readonly length: number;
  readonly samplesPerFrame: number;
}

const MPEG1_RATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_RATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

/**
 * The Layer III frame header at `at`, or null: free-format and reserved bit rates, reserved sample rates, other layers, MPEG-2.5 (not
 * part of the profile) and the reserved emphasis value 2 are not frame headers here.
 */
export function mp3FrameHeader(data: Uint8Array, at: number): Mp3FrameHeader | null {
  if (at < 0 || data.length - at < 4) return null;
  const h = ((data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!) >>> 0;
  if (((h >>> 21) & 0x7ff) !== 0x7ff) return null;
  const versionBits = (h >>> 19) & 3, layer = (h >>> 17) & 3, rateIndex = (h >>> 12) & 15, sampleIndex = (h >>> 10) & 3;
  const padding = (h >>> 9) & 1, mode = (h >>> 6) & 3, emphasis = h & 3;
  if (versionBits === 1 || layer !== 1 || rateIndex === 0 || rateIndex === 15 || sampleIndex === 3) return null;
  if (versionBits === 0 || emphasis === 2) return null;
  const version = versionBits === 3 ? 1 : 2;
  const base = sampleIndex === 0 ? 44100 : sampleIndex === 1 ? 48000 : 32000;
  const sampleRate = version === 1 ? base : base / 2;
  const kbps = version === 1 ? MPEG1_RATES[rateIndex]! : MPEG2_RATES[rateIndex]!;
  const samplesPerFrame = version === 1 ? 1152 : 576;
  const length = Math.floor(((samplesPerFrame / 8) * kbps * 1000) / sampleRate) + padding;
  return { version, sampleRate, bitrateKbps: kbps, channels: mode === 3 ? 1 : 2, length, samplesPerFrame };
}

/** Length of an ID3v2 tag at the start (10-byte header, synchsafe size, optional 10-byte footer of version 4), 0 when there is none,
 * −1 when the tag header is malformed or the tag runs past the data. */
export function id3v2Length(bytes: Uint8Array): number {
  if (!startsWith(bytes, [0x49, 0x44, 0x33])) return 0;
  if (bytes.length < 10 || bytes[3]! < 2 || bytes[3]! > 4 || bytes[4] === 0xff || (bytes[6]! | bytes[7]! | bytes[8]! | bytes[9]!) >= 0x80) return -1;
  const size = (bytes[6]! << 21) | (bytes[7]! << 14) | (bytes[8]! << 7) | bytes[9]!;
  const length = 10 + size + (bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0);
  return length <= bytes.length ? length : -1;
}

/**
 * The content check of `audio/mpeg` (§8): a valid frame header at offset 0 or after one ID3v2 tag at offset 0, and the next frame
 * header (same MPEG version and sample rate) where the first frame's length says.
 */
export function checkMp3(bytes: Uint8Array): string | null {
  const start = id3v2Length(bytes);
  if (start < 0) return 'The ID3v2 tag at offset 0 is malformed.';
  const first = mp3FrameHeader(bytes, start);
  if (!first) return start === 0 ? 'No MPEG-1/2 Layer III frame header at offset 0.' : 'No MPEG-1/2 Layer III frame header after the ID3v2 tag.';
  const second = mp3FrameHeader(bytes, start + first.length);
  if (!second || second.version !== first.version || second.sampleRate !== first.sampleRate)
    return "No matching frame header where the first frame's length says the next frame starts.";
  return null;
}

/** The result of the frame walk of §8.1. */
export interface Mp3Walk {
  readonly frames: number;
  readonly samplesPerFrame: number;
  readonly sampleRate: number;
  /** ⌊frames × samplesPerFrame × 1000 ÷ sampleRate⌋. */
  readonly estimateMs: number;
}

/**
 * The frame walk of §8.1 from the first frame to the end of the data (an ID3v1 tag of 128 bytes at the end is skipped): every frame has
 * a valid header of the first frame's version and sample rate and lies inside the data, and the walk ends exactly at the end (or at the
 * ID3v1 tag). Returns the walk or the problem.
 */
export function walkMp3Frames(bytes: Uint8Array): Mp3Walk | string {
  const problem = checkMp3(bytes);
  if (problem !== null) return problem;
  let p = id3v2Length(bytes);
  const end = bytes.length;
  const tag = end - 128 >= p && startsWith(bytes, [0x54, 0x41, 0x47], end - 128) ? end - 128 : -1;
  const first = mp3FrameHeader(bytes, p)!;
  let frames = 0;
  while (p !== end && p !== tag) {
    const h = mp3FrameHeader(bytes, p);
    if (!h || h.version !== first.version || h.sampleRate !== first.sampleRate) return `The frame walk finds no matching frame header at offset ${p}.`;
    if (p + h.length > end) return `The frame at offset ${p} extends past the end of the data.`;
    p += h.length;
    frames++;
  }
  // frames × samples × 1000 stays far below 2^53 (frames < 2^27 for a 128 MiB entry).
  const estimateMs = Math.floor((frames * first.samplesPerFrame * 1000) / first.sampleRate);
  return { frames, samplesPerFrame: first.samplesPerFrame, sampleRate: first.sampleRate, estimateMs };
}

/** True when the estimate differs from the declared duration by more than max(500, durationMs ÷ 20) ms (§8.1). */
export function isMp3DurationMismatch(estimateMs: number, durationMs: number): boolean {
  return Math.abs(estimateMs - durationMs) > Math.max(500, Math.floor(durationMs / 20));
}
