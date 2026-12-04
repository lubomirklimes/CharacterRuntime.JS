// CharacterPack.md §10.2 step 1 (V-5): the bounded inflater accepts exactly the streams zlib's `inflate` (window bits −15) accepts
// that end exactly at the entry's last compressed byte with exactly the declared size; every truncation, trailing byte, size bound and
// malformed stream is `decompression`. Crafted (stored, fixed, dynamic, multi-block, empty, byte-aligned and mid-byte endings) and
// compressor-made streams, plus a differential comparison with zlib on random and mutated streams.
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { crc32, crc32Append } from '../../src/pack/crc32.js';
import { readEntryData } from '../../src/pack/entry-inflater.js';
import { inflateRaw } from '../../src/pack/inflate.js';
import { packInputFromBytes, runSync, type PackInput } from '../../src/pack/pack-input.js';
import type { PackDiagnostic } from '../../src/pack/pack-diagnostic.js';
import type { ZipEntry } from '../../src/pack/zip-reader.js';
import { concat, crc, deflate, DeflateWriter, enc } from './kit.js';

function zipEntry(fields: Partial<ZipEntry>): ZipEntry {
  return {
    name: 'e', index: 0, isDirectory: false, method: 8, flags: 0, crc: 0, compressedSize: 0, uncompressedSize: 0, localOffset: 0, dataOffset: 0,
    end: 0, descriptorLength: 0, versionMadeBy: 20, versionNeeded: 20, externalAttributes: 0, ...fields,
  };
}

/** Inflates `compressed` as one deflated entry declaring `data` (its size and CRC-32); the entry sits between unrelated bytes. */
function inflate(compressed: Uint8Array, data: Uint8Array, declaredSize?: number): PackDiagnostic | null {
  const entry = zipEntry({ crc: crc(data), compressedSize: compressed.length, uncompressedSize: declaredSize ?? data.length, dataOffset: 3, end: 3 + compressed.length });
  const archive = concat([0xaa, 0xbb, 0xcc], compressed, [0x03, 0x00, 0xff, 0x50, 0x4b]);
  const result = runSync(readEntryData(entry), packInputFromBytes(archive));
  if (result instanceof Uint8Array) {
    expect(Buffer.compare(result, data), 'inflated bytes').toBe(0);
    return null;
  }
  return result;
}

/** zlib's outcome: the output when the stream is complete and ends exactly at the last byte, otherwise null. */
function zlibExact(compressed: Uint8Array): Uint8Array | null {
  try {
    const r = inflateRawSync(compressed, { info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } };
    return r.engine.bytesWritten === compressed.length ? new Uint8Array(r.buffer) : null;
  } catch {
    return null;
  }
}

const TAILS = [[0x00], [0xff], [0x03, 0x00], [0x03], [0x01, 0x00, 0x00, 0xff, 0xff], [0, 0, 0, 0, 0, 0, 0]];

function assertProfile(compressed: Uint8Array, expected: Uint8Array, label: string): void {
  expect(inflate(compressed, expected), `${label}: the exact stream is refused`).toBeNull();
  for (let cut = 0; cut < compressed.length; cut++)
    expect(inflate(compressed.subarray(0, cut), expected)?.code, `${label}: truncation to ${cut}`).toBe('decompression');
  for (const tail of [...TAILS, Array.from(compressed.subarray(0, 4))])
    expect(inflate(concat(compressed, tail), expected)?.code, `${label}: ${tail.length} trailing byte(s)`).toBe('decompression');
  for (let n = 1; n <= 9; n++)
    expect(inflate(concat(compressed, Array.from({ length: n }, (_, i) => 0x5a + i)), expected)?.code, `${label}: ${n} trailing`).toBe('decompression');
  if (expected.length > 0) {
    expect(inflate(compressed, expected, expected.length - 1)?.code, `${label}: beyond the declared size`).toBe('decompression');
    expect(inflate(compressed, expected, 0)?.code, `${label}: beyond a zero declared size`).toBe('decompression');
  }
  expect(inflate(compressed, concat(expected, [0]), expected.length + 1)?.code, `${label}: a short output`).toBe('decompression');
}

function assertZlibDecodes(compressed: Uint8Array, expected: Uint8Array): void {
  expect(zlibExact(compressed)).toEqual(expected);
}

/** A deterministic generator (xorshift32). */
function random(seed: number): (n: number) => number {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s % n;
  };
}

describe('the bounded inflater', () => {
  it('handles crafted single blocks of every type and empty streams', () => {
    const cases: [string, DeflateWriter][] = [
      ['empty stored', new DeflateWriter().stored([], true)],
      ['empty fixed', new DeflateWriter().fixedLiterals([], true)],
      ['empty dynamic', new DeflateWriter().dynamic([], true)],
      ['stored', new DeflateWriter().stored([1, 2, 3, 4, 5], true)],
      ['fixed literals', new DeflateWriter().fixedLiterals(enc('hello, world'), true)],
      ['fixed high literals', new DeflateWriter().fixedLiterals([200, 201, 255, 144, 143, 0], true)],
      ['fixed matches', new DeflateWriter().fixed([0x61, 0x62, [10, 2], [3, 1], 0x63, [7, 4]], true)],
      ['dynamic', new DeflateWriter().dynamic(enc('the quick brown fox jumps over the lazy dog'), true)],
      ['dynamic one symbol', new DeflateWriter().dynamic([7, 7, 7, 7], true)],
      ['dynamic all bytes', new DeflateWriter().dynamic(Array.from({ length: 256 }, (_, i) => i), true)],
    ];
    for (const [label, writer] of cases) {
      const compressed = writer.toArray();
      assertZlibDecodes(compressed, writer.expected);
      assertProfile(compressed, writer.expected, label);
    }
  });

  it('handles multi-block streams ending on and between byte boundaries', () => {
    let aligned = 0, midByte = 0;
    for (let lows = 0; lows < 8; lows++)
      for (let highs = 0; highs < 8; highs++) {
        const data = [...new Array(lows).fill(0x78), ...new Array(highs).fill(200)];
        const writer = new DeflateWriter().stored([9, 8, 7], false).fixedLiterals(data, false).dynamic(data, false).fixedLiterals(data, true);
        if (writer.bitLength % 8 === 0) aligned++;
        else midByte++;
        const compressed = writer.toArray();
        assertZlibDecodes(compressed, writer.expected);
        assertProfile(compressed, writer.expected, `multi-block ${lows}/${highs}`);
      }
    expect(aligned).toBeGreaterThan(0);
    expect(midByte).toBeGreaterThan(0);
  });

  it('handles random crafted streams', () => {
    const next = random(5);
    let aligned = 0;
    for (let round = 0; round < 250; round++) {
      const writer = new DeflateWriter();
      const blocks = 1 + next(4);
      for (let b = 0; b < blocks; b++) {
        const final = b === blocks - 1;
        let data = Array.from({ length: next(40) }, () => next(256));
        if (next(3) === 0) data = data.map((x) => 0x61 + (x % 4));
        switch (next(4)) {
          case 0: writer.stored(data, final); break;
          case 1: writer.fixedLiterals(data, final); break;
          case 2: writer.dynamic(data, final); break;
          default: {
            const items: (number | [number, number])[] = [data.length > 0 ? data[0]! : 1];
            data.forEach((x, i) => items.push(i % 3 === 0 ? [3 + (x % 8), 1] : x));
            writer.fixed(items, final);
          }
        }
      }
      if (writer.bitLength % 8 === 0) aligned++;
      const compressed = writer.toArray();
      assertZlibDecodes(compressed, writer.expected);
      assertProfile(compressed, writer.expected, `random ${round}`);
    }
    expect(aligned).toBeGreaterThan(5);
  });

  it('handles compressor streams of every level and kind of data', () => {
    const next = random(11);
    const noise = Uint8Array.from({ length: 100_000 }, () => next(256));
    const inputs = [
      new Uint8Array(0), Uint8Array.from([42]), new Uint8Array(70_000), Uint8Array.from({ length: 70_000 }, (_, i) => i % 251),
      enc(Array.from({ length: 3000 }, (_, i) => `line ${i} of text; `).join('')), noise,
    ];
    for (const data of inputs)
      for (const level of [1, 6, 9, 0]) {
        const compressed = deflate(data, level);
        expect(inflate(compressed, data)).toBeNull();
        const cuts = compressed.length <= 4096 ? Array.from({ length: compressed.length }, (_, i) => i)
          : [...Array.from({ length: 64 }, (_, i) => Math.floor((i * compressed.length) / 64)), ...Array.from({ length: 300 }, (_, i) => compressed.length - 300 + i)];
        for (const cut of cuts) expect(inflate(compressed.subarray(0, cut), data)?.code).toBe('decompression');
        for (let n = 1; n <= 5; n++) expect(inflate(concat(compressed, new Uint8Array(n)), data)?.code).toBe('decompression');
        expect(inflate(concat(compressed, deflate(Uint8Array.from([1, 2, 3]))), data)?.code).toBe('decompression');
      }
  });

  it('stops bombs at the declared size without producing more', () => {
    const zeros = new Uint8Array(64 * 1024 * 1024);
    const compressed = deflate(zeros, 9);
    expect(compressed.length).toBeLessThan(100_000);
    const declared = new Uint8Array(1024 * 1024);
    const started = performance.now();
    const error = inflate(compressed, declared);
    expect(error?.code).toBe('decompression');
    expect(error?.message).toContain('exceed');
    expect(performance.now() - started).toBeLessThan(5000);
    // The complete bomb with its true size is accepted (the bound is the declared size, not a ratio).
    expect(inflate(compressed, zeros)).toBeNull();
  });

  it('never allocates more than the declared size', () => {
    const compressed = deflate(new Uint8Array(3 * 1024 * 1024));
    for (const declared of [0, 1, 65_536, 65_537, 1_000_000]) {
      const r = inflateRaw(compressed, declared);
      expect(r.output).toBeNull();
      expect(r.problem).toContain('exceed');
    }
    // A forged large declared size reserves nothing up front: the output buffer grows with the data.
    const small = deflate(enc('tiny'));
    expect(inflateRaw(small, 128 * 1024 * 1024).problem).toContain('smaller');
  });

  it('copies and checks stored entries', () => {
    const data = Uint8Array.from([1, 2, 3]);
    const entry = zipEntry({ method: 0, crc: crc(data), compressedSize: 3, uncompressedSize: 3, dataOffset: 1, end: 4 });
    const archive = Uint8Array.from([9, 1, 2, 3, 9]);
    const output = runSync(readEntryData(entry), packInputFromBytes(archive));
    expect(output).toEqual(data);
    // The result owns its bytes: it is not a view of the archive.
    (output as Uint8Array)[0] = 77;
    expect(archive[1]).toBe(1);
    const bad = runSync(readEntryData(entry), packInputFromBytes(Uint8Array.from([9, 1, 2, 4, 9]))) as PackDiagnostic;
    expect(bad.code).toBe('decompression');
    expect(bad.message).toContain('CRC-32');
  });

  it('reports malformed data and a wrong CRC-32 as decompression', () => {
    const data = enc('payload');
    expect(inflate(Uint8Array.from([0x07, 0x00]), data)?.code).toBe('decompression');
    expect(inflate(Uint8Array.from([0x01, 0x05, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5]), Uint8Array.from([1, 2, 3, 4, 5]))?.code).toBe('decompression');
    expect(inflate(new Uint8Array(0), data)?.code).toBe('decompression');
    const good = deflate(data);
    const entry = zipEntry({ crc: 1, compressedSize: good.length, uncompressedSize: data.length });
    const error = runSync(readEntryData(entry), packInputFromBytes(good)) as PackDiagnostic;
    expect(error.message).toContain('CRC-32');
  });

  // The code-set and symbol rules of zlib's inflate (§10.2 exact terms). Dynamic blocks: HLIT 0; the lengths given for 'a', 'b' and
  // 256, and the distance code lengths.
  it.each([
    ['05E1810900300CC330DC2AFF7F842519', 'aba', true], // a 1, b 2, 256 2; distances 1, 1 (complete)
    ['05E0810900300CC330DC2AFF7F842503', 'aba', true], // distances: one code of length 1 (allowed incomplete)
    ['05E0810900300CC330DC2AFF7F849101', 'aba', true], // distances: no codes
    ['05E1810900300CC330DC2AFF7F84850C', 'aba', true], // distances 1, 0
    ['05E0810900300CC330FCFFB500', '', true], // only 256, length 1 (allowed incomplete)
    ['05E0810900300CC330DCAAFF9F1002', 'a', true], // a 1, 256 1
    ['05E1810900300CC330DC6AFF7F842524', 'aba', false], // literal/length code incomplete: a 2, b 2, 256 2
    ['05E0810900300CC330FCFFB501', '', false], // only 256, length 2 (incomplete)
    ['05E1810900300CC330DC2AFD7F842405', 'aba', false], // literal/length code over-subscribed
    ['05E1810900300CC330DC2AFF7F846D19', 'aba', false], // distances 2, 2 (incomplete)
    ['05E0810900300CC330DC2AFF7F842D03', 'aba', false], // distances: one code of length 2 (incomplete)
    ['05E2810900300CC330DC2AFF7F8425C9', 'aba', false], // distances 1, 1, 1 (over-subscribed)
    ['4B040200', 'aaaa', true], // fixed: 'a', then length 3 at distance 1
    ['030200', 'aaa', false], // fixed: a match before any output (distance too far back)
    ['4B044200', 'aaaa', false], // fixed: 'a', then distance 2 (too far back)
    ['4B1C0300', 'a', false], // fixed: literal/length symbol 286
    ['4B043E00', 'aaaa', false], // fixed: distance symbol 30
  ])('follows zlib on code sets and symbols: %s', (hex, expected, valid) => {
    const bytes = Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
    const error = inflate(bytes, enc(expected));
    if (valid) expect(error).toBeNull();
    else expect(error?.code).toBe('decompression');
    expect(zlibExact(bytes) !== null).toBe(valid);
  });

  it('ignores padding bits after the final block and does not take a sync flush for an end', () => {
    for (const last of [0x00, 0x04, 0xfc]) expect(inflate(Uint8Array.from([0x03, last]), new Uint8Array(0))).toBeNull();
    const data = enc('flushed');
    const flushed = new DeflateWriter().fixedLiterals(data, false).stored([], false).toArray();
    expect(Array.from(flushed.subarray(flushed.length - 4))).toEqual([0x00, 0x00, 0xff, 0xff]);
    expect(inflate(flushed, data)?.message).toContain('truncated');
    expect(inflate(concat(flushed, [0x03, 0x00]), data)).toBeNull();
  });

  it('requires a final block in a deflated entry', () => {
    expect(inflate(new Uint8Array(0), new Uint8Array(0))?.code).toBe('decompression');
    expect(inflate(Uint8Array.from([0x03, 0x00]), new Uint8Array(0))).toBeNull();
    expect(inflate(Uint8Array.from([0x01, 0x00, 0x00, 0xff, 0xff]), new Uint8Array(0))).toBeNull();
  });

  it('accepts length 258 encoded as symbol 284 with extra bits 31, as zlib does', () => {
    // Fixed block: 'a', symbol 284 (8-bit code 0xC4) + 5 extra bits 31, distance code 0 (distance 1), end of block.
    const w = new DeflateWriter().bits(1, 1).bits(1, 2).fixedSymbol(0x61).fixedSymbol(284).bits(31, 5).code(0, 5).fixedSymbol(256);
    const bytes = w.toArray();
    const expected = new Uint8Array(259).fill(0x61);
    expect(zlibExact(bytes)).toEqual(expected);
    expect(inflate(bytes, expected)).toBeNull();
  });

  it('does not mistake input failures for decompression errors', () => {
    const input: PackInput = { length: 5, read: () => { throw new Error('device lost'); } };
    const entry = zipEntry({ compressedSize: 5, uncompressedSize: 3 });
    expect(() => runSync(readEntryData(entry), input)).toThrow('device lost');
  });

  it('computes the standard CRC-32 check value', () => {
    expect(crc32(enc('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
    expect(crc32Append(crc32(enc('1234')), enc('56789'))).toBe(0xcbf43926);
    const data = Uint8Array.from({ length: 10_007 }, (_, i) => (i * 31) & 0xff);
    expect(crc32(data)).toBe(crc(data));
  });
});

describe('differential comparison with zlib', () => {
  /** Our outcome equals zlib's on `compressed` declared with zlib's output size (or 64 when zlib refuses it). */
  function compare(compressed: Uint8Array, label: string): boolean {
    const reference = zlibExact(compressed);
    const ours = inflateRaw(compressed, reference?.length ?? 64);
    if (reference === null) {
      // zlib refuses it or it does not end exactly at the last byte: ours must refuse it too, at any declared size up to 64 KiB.
      expect(ours.output, label).toBeNull();
      expect(inflateRaw(compressed, 65_536).output, label).toBeNull();
      return false;
    }
    expect(ours.output, label).toEqual(reference);
    return true;
  }

  it('agrees on random byte strings', () => {
    const next = random(1234);
    let accepted = 0;
    for (let round = 0; round < 20_000; round++) {
      // Short strings, half of them starting with a final fixed-Huffman block header, so that some are complete streams.
      const bytes = Uint8Array.from({ length: 1 + (round % 2 ? next(24) : next(6)) }, () => next(256));
      if (next(2)) bytes[0] = (bytes[0]! & 0xf8) | 0x03;
      if (compare(bytes, `random ${round}: ${Buffer.from(bytes).toString('hex')}`)) accepted++;
    }
    expect(accepted).toBeGreaterThan(10);
  });

  it('agrees on mutated valid streams', () => {
    const next = random(99);
    const sources = [
      deflate(enc('the quick brown fox jumps over the lazy dog '.repeat(20)), 9),
      deflate(Uint8Array.from({ length: 2000 }, (_, i) => (i * 7) % 13), 1),
      new DeflateWriter().dynamic(enc('abracadabra'), false).fixed([0x61, [5, 1], 0x62], true).toArray(),
      new DeflateWriter().stored(enc('stored data'), false).dynamic(enc('dynamic'), true).toArray(),
    ];
    let accepted = 0, refused = 0;
    for (let round = 0; round < 6000; round++) {
      const source = sources[round % sources.length]!;
      const bytes = source.slice();
      const flips = 1 + next(3);
      for (let f = 0; f < flips; f++) bytes[next(bytes.length)]! ^= 1 << next(8);
      const cut = next(4) === 0 ? bytes.subarray(0, next(bytes.length + 1)) : bytes;
      if (compare(cut, `mutation ${round}`)) accepted++;
      else refused++;
    }
    expect(accepted).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(50);
  });
});
