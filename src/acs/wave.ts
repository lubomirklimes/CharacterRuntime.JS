import { equalBytes, fourCC, i16, u16, u32, writeU16, writeU32 } from './binary.js';
import { InvalidArgumentError, NotSupportedError } from './errors.js';

/** Largest sound record (16 MiB). */
export const MAX_SOUND_BYTES = 16 * 1024 * 1024;
/** Longest sound (60 s). */
export const MAX_SOUND_MS = 60_000;

/** WAVE format tags of the codecs CharacterRuntime reads (ACS.md §9). */
export const WaveCodec = { pcm: 1, msAdpcm: 2, ieeeFloat: 3, aLaw: 6, muLaw: 7, imaAdpcm: 0x11, mpegLayer3: 0x55 } as const;

const RIFF = fourCC('RIFF'), WAVE = fourCC('WAVE'), FMT = fourCC('fmt '), DATA = fourCC('data'), FACT = fourCC('fact');
const PLAYABLE = new Set<number>(Object.values(WaveCodec));

/**
 * A decoded RIFF/WAVE sound. PCM is kept as stored; Microsoft ADPCM, IMA ADPCM, G.711 and IEEE float are decoded to 16-bit PCM;
 * MPEG Layer-3 is validated by its frame headers and kept as its MPEG stream (decoding it is a platform service).
 */
export class WaveAudio {
  private constructor(
    /** WAVE format tag of the source. */
    readonly sourceCodec: number,
    readonly channels: number,
    readonly sampleRate: number,
    /** Bits per sample of the playable PCM (8 or 16); 0 for an MPEG stream. */
    readonly bitsPerSample: number,
    readonly durationMs: number,
    /** `pcm` (PCM samples available through {@link samples}) or `mpeg-layer3` (the MPEG stream in {@link mpegStream}). */
    readonly playableFormat: 'pcm' | 'mpeg-layer3',
    private readonly pcmData: Uint8Array | null,
    private readonly decoded: Int16Array | null,
    private readonly mpeg: Uint8Array | null,
    /** Bytes the sound occupies in memory (cache accounting). */
    readonly byteLength: number,
  ) {}

  /** The playable samples as interleaved signed 16-bit PCM (8-bit PCM widened as (s − 128) × 256). Null for an MPEG stream. */
  samples(): Int16Array | null {
    if (this.decoded) return this.decoded;
    if (!this.pcmData) return null;
    const data = this.pcmData;
    if (this.bitsPerSample === 16) {
      const n = data.length >> 1, out = new Int16Array(n);
      for (let i = 0; i < n; i++) out[i] = i16(data, i * 2);
      return out;
    }
    const out = new Int16Array(data.length);
    for (let i = 0; i < data.length; i++) out[i] = (data[i]! - 128) * 256;
    return out;
  }
  /** The MPEG Layer-3 elementary stream (source data chunk), or null for PCM. */
  get mpegStream(): Uint8Array | null {
    return this.mpeg;
  }
  /** Sample frames of the playable audio. */
  get frames(): number {
    if (this.playableFormat !== 'pcm') return Math.round((this.durationMs * this.sampleRate) / 1000);
    const samples = this.decoded ? this.decoded.length : this.bitsPerSample === 16 ? this.pcmData!.length >> 1 : this.pcmData!.length;
    return Math.floor(samples / this.channels);
  }
  /** A canonical 16-bit PCM RIFF/WAVE file of the playable samples (null for MPEG). */
  toWav(): Uint8Array | null {
    const samples = this.samples();
    if (!samples) return null;
    return pcm16Wave(samples, this.channels, this.sampleRate);
  }

  /** Reads a RIFF/WAVE record (ACS.md §9.1 check order). Throws {@link NotSupportedError} or {@link InvalidArgumentError}. */
  static read(data: Uint8Array): WaveAudio {
    if (data.length < 12 || data.length > MAX_SOUND_BYTES || !equalBytes(data, 0, RIFF) || !equalBytes(data, 8, WAVE))
      throw new NotSupportedError('Expected bounded RIFF/WAVE audio.');
    const end = 8 + u32(data, 4);
    if (end > data.length || end < 12) throw new InvalidArgumentError('Truncated RIFF payload.');
    let channels = 0, rate = 0, bits = 0, align = 0, byteRate = 0, tag = 0, dataStart = -1, length = -1, factSamples = -1;
    let fmt: Uint8Array | null = null;
    for (let p = 12; p < end;) {
      if (p + 8 > end) throw new InvalidArgumentError('Truncated WAVE chunk header.');
      const size = u32(data, p + 4);
      const next = p + 8 + size + (size & 1);
      if (next > end) throw new InvalidArgumentError('Truncated WAVE chunk.');
      const body = data.subarray(p + 8, p + 8 + size);
      if (equalBytes(data, p, FMT)) {
        if (fmt !== null || size < 16) throw new InvalidArgumentError('Invalid WAVE format chunk.');
        fmt = body;
        tag = u16(body, 0);
        if (!PLAYABLE.has(tag)) throw new NotSupportedError(`WAVE codec ${tag} is preserved but not decoded.`);
        channels = u16(body, 2);
        const rawRate = u32(body, 4), rawByteRate = u32(body, 8);
        if (rawRate > 192000 || rawByteRate > 768000) throw new InvalidArgumentError('Sample/byte rate exceeds policy.');
        rate = rawRate;
        byteRate = rawByteRate;
        align = u16(body, 12);
        bits = u16(body, 14);
      } else if (equalBytes(data, p, DATA)) {
        if (length >= 0) throw new InvalidArgumentError('Duplicate WAVE data.');
        length = size;
        dataStart = p + 8;
      } else if (equalBytes(data, p, FACT) && size >= 4) {
        factSamples = u32(body, 0);
      }
      p = next;
    }
    if (fmt === null) throw new InvalidArgumentError('Missing WAVE format chunk.');
    if (tag === WaveCodec.pcm) {
      if (channels < 1 || channels > 2 || rate < 8000 || rate > 192000 || (bits !== 8 && bits !== 16) || align !== channels * (bits / 8) ||
        byteRate !== rate * align || length <= 0 || length % align !== 0)
        throw new InvalidArgumentError('Unsupported or malformed PCM format/data.');
      const duration = (length * 1000) / byteRate;
      if (duration > MAX_SOUND_MS) throw new NotSupportedError('Sound exceeds 60 second policy.');
      return new WaveAudio(tag, channels, rate, bits, duration, 'pcm', data.subarray(dataStart, dataStart + length), null, null, end);
    }
    if (tag === WaveCodec.aLaw || tag === WaveCodec.muLaw || tag === WaveCodec.ieeeFloat) {
      const g711 = tag !== WaveCodec.ieeeFloat;
      if (channels < 1 || channels > 2 || rate < 4000 || rate > 192000 || (g711 ? bits !== 8 : bits !== 32 && bits !== 64) ||
        align !== channels * (bits / 8) || byteRate !== rate * align || length <= 0)
        throw new InvalidArgumentError('Unsupported or malformed sample format/data.');
      let count = Math.floor(length / align);
      if (count <= 0) throw new InvalidArgumentError('Sound has no complete sample frame.');
      if (factSamples > 0 && factSamples < count) count = factSamples;
      const duration = (count * 1000) / rate;
      if (duration > MAX_SOUND_MS) throw new NotSupportedError('Sound exceeds 60 second policy.');
      const samples = decodeSampleCodec(tag, bits, data.subarray(dataStart, dataStart + count * align));
      return new WaveAudio(tag, channels, rate, 16, duration, 'pcm', null, samples, null, 44 + samples.length * 2);
    }
    if (tag === WaveCodec.mpegLayer3) {
      if (channels < 1 || channels > 2 || length <= 0) throw new InvalidArgumentError('Malformed MPEG Layer-3 format/data.');
      const stream = data.subarray(dataStart, dataStart + length);
      const walk = readMpegFrames(stream, Math.floor((MAX_SOUND_MS * 48000) / 1000 / 576) + 1);
      if (walk.sampleRate !== rate || walk.channels !== channels) throw new InvalidArgumentError('MPEG Layer-3 frames disagree with the format chunk.');
      const duration = (walk.samples * 1000) / walk.sampleRate;
      if (duration > MAX_SOUND_MS) throw new NotSupportedError('Sound exceeds 60 second policy.');
      return new WaveAudio(tag, channels, rate, 0, duration, 'mpeg-layer3', null, null, stream, stream.length);
    }
    const format = readAdpcmFormat(tag, fmt);
    if (length <= 0) throw new InvalidArgumentError('ADPCM sound has no data chunk.');
    let samples = decodeAdpcm(format, data.subarray(dataStart, dataStart + length), Math.trunc((format.sampleRate * MAX_SOUND_MS) / 1000));
    let frames = Math.floor(samples.length / format.channels);
    if (factSamples > 0 && factSamples < frames) frames = factSamples;
    if (frames <= 0) throw new InvalidArgumentError('ADPCM sound decodes to no samples.');
    samples = samples.subarray(0, frames * format.channels);
    return new WaveAudio(tag, format.channels, format.sampleRate, 16, (frames * 1000) / format.sampleRate, 'pcm', null, samples, null, 44 + samples.length * 2);
  }
}

/** A canonical 44-byte-header 16-bit PCM RIFF/WAVE file. */
export function pcm16Wave(samples: Int16Array, channels: number, rate: number): Uint8Array {
  const dataBytes = samples.length * 2;
  const s = new Uint8Array(44 + dataBytes);
  s.set(RIFF, 0);
  writeU32(s, 4, 36 + dataBytes);
  s.set([...WAVE, ...FMT], 8);
  writeU32(s, 16, 16);
  writeU16(s, 20, 1);
  writeU16(s, 22, channels);
  writeU32(s, 24, rate);
  writeU32(s, 28, rate * channels * 2);
  writeU16(s, 32, channels * 2);
  writeU16(s, 34, 16);
  s.set(DATA, 36);
  writeU32(s, 40, dataBytes);
  for (let i = 0; i < samples.length; i++) writeU16(s, 44 + i * 2, samples[i]! & 0xffff);
  return s;
}

// ---------------------------------------------------------------- G.711 and IEEE float (ACS.md §9.4)

/** One µ-law code to 16-bit PCM. */
export function muLawToPcm(code: number): number {
  const u = ~code & 0xff;
  const magnitude = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
  return (u & 0x80) !== 0 ? 0x84 - magnitude : magnitude - 0x84;
}

/** One A-law code to 16-bit PCM. */
export function aLawToPcm(code: number): number {
  const a = code ^ 0x55;
  let magnitude = (a & 0x0f) << 4;
  const segment = (a & 0x70) >> 4;
  magnitude = segment === 0 ? magnitude + 8 : segment === 1 ? magnitude + 0x108 : (magnitude + 0x108) << (segment - 1);
  return (a & 0x80) !== 0 ? magnitude : -magnitude;
}

/** One float sample to 16-bit PCM: x × 32768 rounded half to even, clipped; NaN → 0. */
export function floatToPcm(sample: number): number {
  if (Number.isNaN(sample)) return 0;
  const v = sample * 32768;
  if (!Number.isFinite(v)) return v > 0 ? 32767 : -32768;
  const floor = Math.floor(v), diff = v - floor;
  const rounded = diff > 0.5 ? floor + 1 : diff < 0.5 ? floor : floor % 2 === 0 ? floor : floor + 1;
  return Math.min(32767, Math.max(-32768, rounded));
}

function decodeSampleCodec(tag: number, bits: number, data: Uint8Array): Int16Array {
  if (tag === WaveCodec.muLaw || tag === WaveCodec.aLaw) {
    const out = new Int16Array(data.length), f = tag === WaveCodec.muLaw ? muLawToPcm : aLawToPcm;
    for (let i = 0; i < data.length; i++) out[i] = f(data[i]!);
    return out;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const size = bits / 8, out = new Int16Array(Math.floor(data.length / size));
  for (let i = 0; i < out.length; i++) out[i] = floatToPcm(size === 4 ? view.getFloat32(i * 4, true) : view.getFloat64(i * 8, true));
  return out;
}

// ---------------------------------------------------------------- ADPCM (ACS.md §9.2, §9.3)

const MS_ADAPTATION = [230, 230, 230, 230, 307, 409, 512, 614, 768, 614, 512, 409, 307, 230, 230, 230];
const MS_STANDARD = [[256, 0], [512, -256], [0, 0], [192, 64], [240, 0], [460, -208], [392, -232]] as const;
const IMA_INDEX = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const IMA_STEP = [7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143,
  157, 173, 190, 209, 230, 253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878,
  2066, 2272, 2499, 2749, 3024, 3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289,
  16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767];

interface AdpcmFormat {
  readonly tag: number;
  readonly channels: number;
  readonly sampleRate: number;
  readonly blockAlign: number;
  readonly samplesPerBlock: number;
  readonly coefficients: readonly (readonly [number, number])[];
}

function readAdpcmFormat(tag: number, fmt: Uint8Array): AdpcmFormat {
  if (fmt.length < 20) throw new InvalidArgumentError('ADPCM format chunk lacks the cbSize/wSamplesPerBlock extension.');
  const channels = u16(fmt, 2), rate = u32(fmt, 4), align = u16(fmt, 12), bits = u16(fmt, 14), extra = u16(fmt, 16);
  if (channels < 1 || channels > 2 || rate < 4000 || rate > 96000 || bits !== 4) throw new InvalidArgumentError('ADPCM requires 4-bit mono/stereo at 4..96 kHz.');
  if (18 + extra > fmt.length || extra < 2) throw new InvalidArgumentError('ADPCM cbSize exceeds its format chunk.');
  const perBlock = u16(fmt, 18);
  if (tag === WaveCodec.msAdpcm) {
    if (extra < 4) throw new InvalidArgumentError('Microsoft ADPCM requires wNumCoef.');
    const count = u16(fmt, 20);
    if (count < 7 || count > 256 || extra < 4 + count * 4) throw new InvalidArgumentError('Microsoft ADPCM coefficient table is missing or truncated.');
    const coefficients: [number, number][] = [];
    for (let i = 0; i < count; i++) coefficients.push([i16(fmt, 22 + i * 4), i16(fmt, 24 + i * 4)]);
    for (let i = 0; i < 7; i++)
      if (coefficients[i]![0] !== MS_STANDARD[i]![0] || coefficients[i]![1] !== MS_STANDARD[i]![1])
        throw new NotSupportedError('Microsoft ADPCM with nonstandard predictor coefficients is preserved but not decoded.');
    const header = 7 * channels;
    if (align <= header || perBlock !== 2 + Math.trunc(((align - header) * 2) / channels))
      throw new InvalidArgumentError('Microsoft ADPCM block alignment and samples-per-block disagree.');
    return { tag, channels, sampleRate: rate, blockAlign: align, samplesPerBlock: perBlock, coefficients };
  }
  const header = 4 * channels;
  if (align <= header || (align - header) % (4 * channels) !== 0 || perBlock !== 1 + Math.trunc(((align - header) * 2) / channels))
    throw new InvalidArgumentError('IMA ADPCM block alignment and samples-per-block disagree.');
  return { tag, channels, sampleRate: rate, blockAlign: align, samplesPerBlock: perBlock, coefficients: [] };
}

function adpcmHeaderBytes(f: AdpcmFormat): number {
  return f.tag === WaveCodec.msAdpcm ? 7 * f.channels : 4 * f.channels;
}

function decodeAdpcm(format: AdpcmFormat, data: Uint8Array, maxSamplesPerChannel: number): Int16Array {
  const blocks = Math.floor(data.length / format.blockAlign), rest = data.length % format.blockAlign;
  const header = adpcmHeaderBytes(format);
  const partial = rest > 0 && rest >= header && format.tag === WaveCodec.msAdpcm ? 2 + Math.trunc(((rest - header) * 2) / format.channels) : 0;
  const frames = blocks * format.samplesPerBlock + partial;
  if (frames <= 0) throw new InvalidArgumentError('ADPCM data chunk contains no complete block header.');
  if (frames > maxSamplesPerChannel) throw new NotSupportedError('Decoded ADPCM exceeds the sound duration policy.');
  const output = new Int16Array(frames * format.channels);
  let written = 0;
  for (let offset = 0; offset < data.length; offset += format.blockAlign) {
    const block = data.subarray(offset, offset + Math.min(format.blockAlign, data.length - offset));
    if (block.length < header || (format.tag === WaveCodec.imaAdpcm && block.length < format.blockAlign)) break;
    written += format.tag === WaveCodec.msAdpcm ? decodeMsBlock(format, block, output, written) : decodeImaBlock(format, block, output, written);
  }
  return written === output.length ? output : output.subarray(0, written);
}

const clamp16 = (v: number) => (v < -32768 ? -32768 : v > 32767 ? 32767 : v);

function decodeMsBlock(f: AdpcmFormat, block: Uint8Array, output: Int16Array, at: number): number {
  const ch = f.channels, predictor = [0, 0], delta = [0, 0], s1 = [0, 0], s2 = [0, 0];
  let p = 0;
  for (let c = 0; c < ch; c++) {
    predictor[c] = block[p++]!;
    if (predictor[c]! >= f.coefficients.length) throw new InvalidArgumentError('Microsoft ADPCM block predictor is outside the coefficient table.');
  }
  for (let c = 0; c < ch; c++) { delta[c] = i16(block, p); p += 2; }
  for (let c = 0; c < ch; c++) { s1[c] = i16(block, p); p += 2; }
  for (let c = 0; c < ch; c++) { s2[c] = i16(block, p); p += 2; }
  let o = at;
  for (let c = 0; c < ch; c++) output[o++] = s2[c]!;
  for (let c = 0; c < ch; c++) output[o++] = s1[c]!;
  let channel = 0;
  for (; p < block.length; p++) {
    for (let half = 0; half < 2; half++) {
      const nibble = half === 0 ? block[p]! >> 4 : block[p]! & 15;
      const signed = nibble >= 8 ? nibble - 16 : nibble;
      const [c1, c2] = f.coefficients[predictor[channel]!]!;
      const prediction = (s1[channel]! * c1 + s2[channel]! * c2) >> 8;
      const sample = clamp16(prediction + signed * delta[channel]!);
      s2[channel] = s1[channel]!;
      s1[channel] = sample;
      delta[channel] = Math.max(16, Math.trunc((MS_ADAPTATION[nibble]! * delta[channel]!) / 256));
      output[o++] = sample;
      channel = (channel + 1) % ch;
    }
  }
  return o - at;
}

function decodeImaBlock(f: AdpcmFormat, block: Uint8Array, output: Int16Array, at: number): number {
  const ch = f.channels, predictor = [0, 0], index = [0, 0];
  for (let c = 0; c < ch; c++) {
    predictor[c] = i16(block, c * 4);
    index[c] = block[c * 4 + 2]!;
    if (index[c]! > 88 || block[c * 4 + 3] !== 0) throw new InvalidArgumentError('IMA ADPCM block header has an invalid step index or reserved byte.');
    output[at + c] = predictor[c]!;
  }
  const o = at + ch, groups = Math.floor((block.length - 4 * ch) / (4 * ch));
  for (let g = 0; g < groups; g++) {
    for (let c = 0; c < ch; c++) {
      const base = 4 * ch + (g * ch + c) * 4;
      for (let n = 0; n < 8; n++) {
        const byte = block[base + (n >> 1)]!;
        const nibble = (n & 1) === 0 ? byte & 15 : byte >> 4;
        const step = IMA_STEP[index[c]!]!;
        let diff = step >> 3;
        if ((nibble & 4) !== 0) diff += step;
        if ((nibble & 2) !== 0) diff += step >> 1;
        if ((nibble & 1) !== 0) diff += step >> 2;
        predictor[c] = clamp16((nibble & 8) !== 0 ? predictor[c]! - diff : predictor[c]! + diff);
        index[c] = Math.min(88, Math.max(0, index[c]! + IMA_INDEX[nibble]!));
        output[o + (g * 8 + n) * ch + c] = predictor[c]!;
      }
    }
  }
  return ch + groups * 8 * ch;
}

// ---------------------------------------------------------------- MPEG Layer-3 frame headers (no decoding)

const MPEG1_RATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG2_RATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const MAX_JUNK_BYTES = 4096;

interface MpegHeader {
  readonly version: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly length: number;
  readonly samplesPerFrame: number;
}

function mpegHeader(data: Uint8Array, at: number): MpegHeader | null {
  if (data.length - at < 4) return null;
  const h = ((data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!) >>> 0;
  if (((h >>> 21) & 0x7ff) !== 0x7ff) return null;
  const versionBits = (h >>> 19) & 3, layer = (h >>> 17) & 3, rateIndex = (h >>> 12) & 15, sampleIndex = (h >>> 10) & 3;
  const padding = (h >>> 9) & 1, mode = (h >>> 6) & 3;
  if (versionBits === 1 || layer !== 1 || rateIndex === 0 || rateIndex === 15 || sampleIndex === 3) return null;
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 25;
  const base = sampleIndex === 0 ? 44100 : sampleIndex === 1 ? 48000 : 32000;
  const sampleRate = version === 1 ? base : version === 2 ? base / 2 : base / 4;
  const kbps = version === 1 ? MPEG1_RATES[rateIndex]! : MPEG2_RATES[rateIndex]!;
  const samplesPerFrame = version === 1 ? 1152 : 576;
  const length = Math.trunc(((samplesPerFrame / 8) * kbps * 1000) / sampleRate) + padding;
  return { version, sampleRate, channels: mode === 3 ? 1 : 2, length, samplesPerFrame };
}

function readMpegFrames(data: Uint8Array, maxFrames: number): { sampleRate: number; channels: number; samples: number } {
  let p = 0, junk = 0, frames = 0, first = -1, samples = 0;
  let reference: MpegHeader | null = null;
  while (p < data.length) {
    const h = mpegHeader(data, p);
    if (h && (reference === null || (h.version === reference.version && h.sampleRate === reference.sampleRate && h.channels === reference.channels))) {
      if (p + h.length > data.length) break;
      if (first < 0) first = p;
      reference ??= h;
      frames++;
      samples += h.samplesPerFrame;
      if (frames > maxFrames) throw new NotSupportedError('MPEG audio exceeds the sound duration policy.');
      p += h.length;
      continue;
    }
    if (data.length - p < 4 && first >= 0) break;
    if (++junk > MAX_JUNK_BYTES) throw new InvalidArgumentError('No MPEG Layer III frame sequence in the data chunk.');
    p++;
  }
  if (reference === null || frames === 0) throw new InvalidArgumentError('MPEG Layer III data chunk contains no complete frame.');
  return { sampleRate: reference.sampleRate, channels: reference.channels, samples };
}
