import { AcsFormatError } from './errors.js';

/** Largest output of one LZ stream (CharacterRuntime policy, ACS.md §8). */
export const MAX_DECODED_BYTES = 16 * 1024 * 1024;

function lzError(message: string): AcsFormatError {
  return new AcsFormatError('compression', message);
}

/** LSB-first bit reader over an LZ stream; reading past the end is an error. */
class BitReader {
  private bit = 8; // bits are read from byte 1 on
  private readonly total: number;
  constructor(private readonly source: Uint8Array) {
    this.total = source.length * 8;
  }
  get remaining(): number {
    return this.total - this.bit;
  }
  /** Reads `count` (0–24) bits as an unsigned value, least significant bit first. */
  read(count: number): number {
    if (this.bit + count > this.total) throw lzError('Truncated compressed bitstream.');
    if (count === 0) return 0;
    const s = this.source;
    const at = this.bit >>> 3;
    const word = (s[at]! | ((s[at + 1] ?? 0) << 8) | ((s[at + 2] ?? 0) << 16) | ((s[at + 3] ?? 0) << 24)) >>> 0;
    const value = (word >>> (this.bit & 7)) & (count === 32 ? 0xffffffff : (1 << count) - 1);
    this.bit += count;
    return value >>> 0;
  }
  /** Complete-stream check after the end marker: the rest of the byte is 1 bits and every following byte is 0xFF. */
  requireOnes(): void {
    while ((this.bit & 7) !== 0 && this.remaining > 0) if (this.read(1) !== 1) throw lzError('Unknown bits after compressed end marker.');
    for (let at = this.bit >>> 3; at < this.source.length; at++) {
      if (this.source[at] !== 0xff) throw lzError('Unknown bytes after compressed end marker.');
    }
    this.bit = this.total;
  }
}

/**
 * Decodes an ACS LZ stream (ACS.md §8) to exactly `size` bytes. With `requireComplete`, the stream must end with the end marker, 1-bit
 * padding and only 0xFF bytes (region suffix mode). Every failure is an {@link AcsFormatError} with code `compression`.
 */
export function decodeLz(source: Uint8Array, size: number, requireComplete = false): Uint8Array {
  if (!(size >= 0) || size > MAX_DECODED_BYTES) throw lzError('Decoded size exceeds policy.');
  if (source.length < 8 || source[0] !== 0) throw lzError('Missing compressed stream header/trailer.');
  for (let i = source.length - 5; i < source.length; i++) if (source[i] !== 0xff) throw lzError('Missing compressed stream header/trailer.');
  const bits = new BitReader(source);
  const output = new Uint8Array(size);
  let position = 0;
  while (position < size) {
    if (bits.read(1) === 0) {
      output[position++] = bits.read(8);
      continue;
    }
    let distance: number;
    let bias = 1;
    if (bits.read(1) === 0) distance = bits.read(6) + 1;
    else if (bits.read(1) === 0) distance = bits.read(9) + 65;
    else if (bits.read(1) === 0) distance = bits.read(12) + 577;
    else {
      const value = bits.read(20);
      if (value === 0xfffff) throw lzError('End marker before expected output length.');
      distance = value + 4673;
      bias = 2;
    }
    let k = 0;
    while (bits.read(1) !== 0) if (++k > 11) throw lzError('Run length prefix exceeds supported limit.');
    const length = (1 << k) + bits.read(k) + bias;
    if (distance > position || length > size - position) throw lzError('Invalid back-reference distance or length.');
    if (distance >= length) {
      output.copyWithin(position, position - distance, position - distance + length);
      position += length;
    } else {
      // Overlapping copies repeat data: byte by byte.
      for (let i = 0; i < length; i++, position++) output[position] = output[position - distance]!;
    }
  }
  if (requireComplete) {
    if (bits.read(24) !== 0xffffff) throw lzError('Missing final compressed end marker.');
    bits.requireOnes();
  }
  return output;
}
