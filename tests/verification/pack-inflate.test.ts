// Adversarial verification of entry reads (CharacterPack.md §10.2): DEFLATE bounded on both sides with zlib's outcome as the reference
// (window bits −15), size and CRC-32, SHA-256. Streams are crafted bit by bit or taken from zlib and mutated; every read goes through the
// public API, synchronously and asynchronously.
import { constants, deflateRawSync, inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { CharacterPack } from '../../src/pack/index.js';
import { BitWriter, crc32, deflate, forgePack, random, sha256Hex, utf8, type ForgeEntry } from './zip-forge.js';
import { character, script, text } from './pack-helpers.js';

interface Read {
  error: string | null;
  bytes: Uint8Array | null;
}

/** A package whose script entry is deflated as `compressed` and declares `data` (size, CRC-32, SHA-256) unless overridden. */
async function readScript(compressed: Uint8Array, data: Uint8Array, over: Partial<ForgeEntry> & { sha256?: string } = {}): Promise<Read> {
  const { sha256, ...entry } = over;
  const bytes = forgePack({
    files: [character(), script({ data, ...(sha256 ? { sha256 } : {}), ...(entry.usize !== undefined ? { size: entry.usize } : {}),
      entry: { method: 8, compressed, ...entry } })],
  }).bytes;
  const sync = CharacterPack.open(bytes);
  expect(sync.error).toBeNull();
  const s = sync.pack!.readScript('main');
  sync.pack!.close();
  const asyncOpen = await CharacterPack.openAsync({ length: bytes.length, read: async (o: number, n: number) => bytes.slice(o, o + n) });
  const a = await asyncOpen.pack!.readScriptAsync('main');
  asyncOpen.pack!.close();
  const result = { error: s.error?.code ?? null, bytes: s.bytes };
  expect({ error: a.error?.code ?? null, bytes: a.bytes }).toEqual(result);
  return result;
}

const fails = async (compressed: Uint8Array | number[], data: Uint8Array | number[] = []) =>
  (await readScript(Uint8Array.from(compressed), Uint8Array.from(data))).error;

const hex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

// ---------------------------------------------------------------- crafted dynamic blocks

/** Canonical Huffman codes for code lengths (RFC 1951 §3.2.2). */
function canonical(lengths: number[]): number[] {
  const count = new Array(16).fill(0);
  for (const l of lengths) if (l > 0) count[l]++;
  const next = new Array(16).fill(0);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    next[bits] = code;
    code = (code + count[bits]) << 1;
  }
  return lengths.map((l) => (l > 0 ? next[l]++ : -1));
}

/**
 * One final dynamic block. The code lengths are sent with a complete code-length code (symbols 0–15, 4 bits each, no repeats), so any
 * literal/length and distance code lengths can be described; `body` writes the data with the resulting codes.
 */
function dynamicBlock(lit: number[], dist: number[], body: (w: BitWriter, litCode: (s: number) => void, distCode: (s: number) => void) => void): Uint8Array {
  const w = new BitWriter().bits(1, 1).bits(2, 2).bits(lit.length - 257, 5).bits(dist.length - 1, 5).bits(19 - 4, 4);
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  for (const s of order) w.bits(s <= 15 ? 4 : 0, 3);
  for (const l of [...lit, ...dist]) w.code(l, 4); // code-length symbol l has the 4-bit code l
  const lc = canonical(lit), dc = canonical(dist);
  body(w, (s) => w.code(lc[s]!, lit[s]!), (s) => w.code(dc[s]!, dist[s]!));
  return w.done();
}

const lengths = (n: number, set: Record<number, number>) => Array.from({ length: n }, (_, i) => set[i] ?? 0);

describe('§10.2 step 1: DEFLATE bounded on both sides', () => {
  it('accepts the shortest valid streams and ignores padding bits after the final block', async () => {
    for (const last of [0x00, 0x04, 0xfc]) expect(await fails([0x03, last])).toBeNull();
    expect(await fails([0x01, 0x00, 0x00, 0xff, 0xff])).toBeNull();
    expect(await fails([0x03, 0x00], [])).toBeNull();
  });

  it('needs at least one final block: zero bytes and sync-flushed streams are truncated', async () => {
    expect(await fails([])).toBe('decompression');
    const data = utf8('flushed data flushed data');
    const flushed = new Uint8Array(deflateRawSync(data, { finishFlush: constants.Z_SYNC_FLUSH }));
    expect([...flushed.slice(-4)]).toEqual([0x00, 0x00, 0xff, 0xff]);
    expect(await fails(flushed, data)).toBe('decompression');
    expect(await fails([...flushed, 0x03, 0x00], data)).toBeNull();
    // Only non-final empty stored blocks.
    expect(await fails([0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00, 0x00, 0xff, 0xff])).toBe('decompression');
  });

  it('refuses every truncation of a stream, inside headers, codes, extra bits and stored data', async () => {
    const data = utf8('A stream with literals, lengths and distances: abcabcabcabc abcabcabcabc 0123456789 0123456789.');
    for (const level of [0, 1, 9]) {
      const full = deflate(data, level);
      expect(await fails(full, data)).toBeNull();
      for (let cut = 0; cut < full.length; cut++) expect(await fails(full.slice(0, cut), data), `level ${level}, ${cut} bytes`).toBe('decompression');
    }
  });

  it('refuses trailing data after the final block', async () => {
    const data = utf8('trailing');
    const full = deflate(data);
    for (const tail of [[0x00], [0x03, 0x00], [...deflate(utf8('x'))], [0xff, 0xff, 0xff, 0xff]])
      expect(await fails([...full, ...tail], data), JSON.stringify(tail)).toBe('decompression');
    expect(await fails([0x03, 0x00, 0x00])).toBe('decompression');
    expect(await fails([0x01, 0x00, 0x00, 0xff, 0xff, 0x00])).toBe('decompression');
  });

  it('refuses malformed blocks: type 3, stored NLEN, HLIT and HDIST above 29', async () => {
    expect(await fails([0x07, 0x00], utf8('payload'))).toBe('decompression');
    expect(await fails([0x01, 0x05, 0x00, 0x00, 0x00, 1, 2, 3, 4, 5], [1, 2, 3, 4, 5])).toBe('decompression');
    expect(await fails([0x01, 0x05, 0x00, 0xfa, 0xff, 1, 2, 3, 4, 5], [1, 2, 3, 4, 5])).toBeNull();
    for (const [hlit, hdist] of [[30, 0], [31, 0], [0, 30], [0, 31]]) {
      const w = new BitWriter().bits(1, 1).bits(2, 2).bits(hlit!, 5).bits(hdist!, 5).bits(15, 4);
      for (let i = 0; i < 19; i++) w.bits(4, 3);
      w.bits(0, 64);
      expect(await fails(w.done()), `HLIT ${hlit} HDIST ${hdist}`).toBe('decompression');
    }
  });

  it('refuses bad code-length codes and repeats', async () => {
    const header = () => new BitWriter().bits(1, 1).bits(2, 2).bits(0, 5).bits(0, 5);
    // Over-subscribed: four code-length symbols of length 1.
    expect(await fails(header().bits(0, 4).bits(1, 3).bits(1, 3).bits(1, 3).bits(1, 3).bits(0, 32).done())).toBe('decompression');
    // Incomplete: only symbol 18, of length 1 (the exception for one code of length 1 does not apply to the code-length code).
    expect(await fails(header().bits(0, 4).bits(0, 3).bits(0, 3).bits(1, 3).bits(0, 3).bits(0, 32).done())).toBe('decompression');
    // A repeat (16) with no previous length: code-length symbols 0 and 16 of length 1; 0 → code 0, 16 → code 1.
    expect(await fails(header().bits(0, 4).bits(1, 3).bits(0, 3).bits(0, 3).bits(1, 3).code(1, 1).bits(0, 2).bits(0, 32).done())).toBe('decompression');
    // A repeat beyond the declared count: symbols 1 (code 0) and 18 (code 1); 138 + 138 zeros exceed 257 + 1 lengths.
    const w = new BitWriter().bits(1, 1).bits(2, 2).bits(0, 5).bits(0, 5).bits(14, 4);
    const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1];
    for (const s of order) w.bits(s === 1 || s === 18 ? 1 : 0, 3);
    w.code(1, 1).bits(127, 7).code(1, 1).bits(127, 7).bits(0, 16);
    expect(await fails(w.done())).toBe('decompression');
  });

  it('follows zlib for complete, incomplete and over-subscribed literal/length and distance codes', async () => {
    const aba = (lit: Record<number, number>, dist: number[]) =>
      dynamicBlock(lengths(257, lit), dist, (_w, l) => {
        l(0x61); l(0x62); l(0x61); l(256);
      });
    const accepts = async (block: Uint8Array) => (await readScript(block, utf8('aba'))).error;
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [1, 1]))).toBeNull();
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [1]))).toBeNull(); // one distance code of length 1
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [0]))).toBeNull(); // no distance codes
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [1, 0]))).toBeNull();
    expect(await accepts(aba({ 0x61: 2, 0x62: 2, 256: 2 }, [1, 1]))).toBe('decompression'); // incomplete
    expect(await accepts(aba({ 0x61: 1, 0x62: 1, 256: 2 }, [1, 1]))).toBe('decompression'); // over-subscribed
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [2, 2]))).toBe('decompression'); // distances incomplete
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [2]))).toBe('decompression'); // one distance code of length 2
    expect(await accepts(aba({ 0x61: 1, 0x62: 2, 256: 2 }, [1, 1, 1]))).toBe('decompression'); // distances over-subscribed
    // Only the end-of-block code, of length 1 (allowed) or 2 (incomplete).
    expect((await readScript(dynamicBlock(lengths(257, { 256: 1 }), [0], (_w, l) => l(256)), new Uint8Array())).error).toBeNull();
    expect((await readScript(dynamicBlock(lengths(257, { 256: 2 }), [0], (_w, l) => l(256)), new Uint8Array())).error).toBe('decompression');
    // No code for the end-of-block symbol.
    expect((await readScript(dynamicBlock(lengths(257, { 0x61: 1, 0x62: 1 }), [0], (_w, l) => { l(0x61); l(0x62); }), utf8('ab'))).error).toBe('decompression');
    // A length/distance pair with a complete distance code: "aaaa" = 'a', then length 3 at distance 1.
    const pair = dynamicBlock(lengths(258, { 0x61: 1, 256: 2, 257: 2 }), [1, 1], (_w, l, d) => { l(0x61); l(257); d(0); l(256); });
    expect((await readScript(pair, utf8('aaaa'))).bytes).toEqual(utf8('aaaa'));
  });

  it('decodes the reference vectors of CharacterRuntime.NET (InflationTests.CodeSetsAndSymbolsFollowZlib) as zlib does', async () => {
    const vectors: [string, string, boolean][] = [
      ['05E1810900300CC330DC2AFF7F842519', 'aba', true], ['05E0810900300CC330DC2AFF7F842503', 'aba', true],
      ['05E0810900300CC330DC2AFF7F849101', 'aba', true], ['05E1810900300CC330DC2AFF7F84850C', 'aba', true],
      ['05E0810900300CC330FCFFB500', '', true], ['05E0810900300CC330DCAAFF9F1002', 'a', true],
      ['05E1810900300CC330DC6AFF7F842524', 'aba', false], ['05E0810900300CC330FCFFB501', '', false],
      ['05E1810900300CC330DC2AFD7F842405', 'aba', false], ['05E1810900300CC330DC2AFF7F846D19', 'aba', false],
      ['05E0810900300CC330DC2AFF7F842D03', 'aba', false], ['05E2810900300CC330DC2AFF7F8425C9', 'aba', false],
      ['4B040200', 'aaaa', true], ['030200', 'aaa', false], ['4B044200', 'aaaa', false], ['4B1C0300', 'a', false], ['4B043E00', 'aaaa', false],
    ];
    for (const [h, expected, valid] of vectors) {
      const zlibValid = (() => { try { return Buffer.from(inflateRawSync(hex(h))).toString() === expected; } catch { return false; } })();
      expect(zlibValid, `zlib on ${h}`).toBe(valid);
      expect((await readScript(hex(h), utf8(expected))).error, h).toBe(valid ? null : 'decompression');
    }
  });

  it('refuses fixed-Huffman symbols 286, 287 and distances 30, 31 and distances before the start of the output', async () => {
    const lit = (...s: number[]) => { const w = new BitWriter().bits(1, 1).bits(1, 2); for (const x of s) w.fixed(x); return w; };
    expect(await fails(lit(0x61, 286).done(), utf8('a'))).toBe('decompression');
    expect(await fails(lit(0x61, 287).done(), utf8('a'))).toBe('decompression');
    for (const d of [30, 31]) expect(await fails(lit(0x61, 257).distance(d).fixed(256).done(), utf8('aaaa'))).toBe('decompression');
    expect(await fails(lit(0x61, 257).distance(0).fixed(256).done(), utf8('aaaa'))).toBeNull();
    expect(await fails(lit(0x61, 257).distance(1).fixed(256).done(), utf8('aaaa'))).toBe('decompression'); // distance 2 > 1 byte
    expect(await fails(lit(257).distance(0).fixed(256).done(), utf8('aaa'))).toBe('decompression'); // no output yet
    // Distance 32,768 after exactly 32,767 and 32,768 bytes (distance code 29 with 13 extra bits of 8191).
    const prefix = new Uint8Array(32768).map((_, i) => (i * 7) & 0xff);
    for (const produced of [32767, 32768]) {
      const stored = deflateRawSync(prefix.subarray(0, produced), { level: 0, finishFlush: constants.Z_SYNC_FLUSH });
      const block = new BitWriter().bits(1, 1).bits(1, 2).fixed(257).distance(29).bits(8191, 13).fixed(256).done();
      const data = new Uint8Array(produced + 3);
      data.set(prefix.subarray(0, produced));
      if (produced === 32768) data.set(prefix.subarray(0, 3), produced);
      expect(await fails([...stored, ...block], data), String(produced)).toBe(produced === 32768 ? null : 'decompression');
    }
  });

  it('stops a stream at the declared size: more output or less output is a decompression error', async () => {
    const data = utf8('0123456789'.repeat(20));
    const full = deflate(data);
    const shorter = data.subarray(0, data.length - 1), longer = new Uint8Array([...data, 0x30]);
    expect((await readScript(full, shorter)).error).toBe('decompression');
    expect((await readScript(full, longer)).error).toBe('decompression');
    expect((await readScript(full, data)).bytes).toEqual(data);
  });

  it('stops bombs at the declared size without producing the rest', async () => {
    const bomb = deflate(new Uint8Array(64 * 1024 * 1024), 9);
    expect(bomb.length).toBeLessThan(100_000);
    const started = performance.now();
    expect((await readScript(bomb, new Uint8Array(1000))).error).toBe('decompression');
    expect(performance.now() - started).toBeLessThan(5000);
    // A declared size above the per-entry limit is refused at open, before anything is inflated.
    const f = forgePack({ files: [character(), script({ data: new Uint8Array(1000), entry: { method: 8, compressed: bomb, usize: 200 * 1024 * 1024 } })] });
    expect(CharacterPack.open(f.bytes).error?.code).toBe('size-limit');
  });
});

describe('§10.2 steps 2 and 3: CRC-32 and SHA-256', () => {
  it('reports a CRC-32 mismatch with the right size as decompression, deflated or stored', async () => {
    const data = utf8('checked twice');
    for (const method of [0, 8]) {
      const compressed = method === 8 ? deflate(data) : data;
      expect((await readScript(compressed, data, { method, crc: crc32(data) ^ 1 })).error).toBe('decompression');
      expect((await readScript(compressed, data, { method })).error).toBeNull();
    }
  });

  it('reports a SHA-256 mismatch as integrity, on every read', async () => {
    const data = utf8('hashed');
    expect((await readScript(deflate(data), data, { sha256: sha256Hex(utf8('other')) })).error).toBe('integrity');
    expect((await readScript(deflate(data), data, { sha256: '0'.repeat(64) })).error).toBe('integrity');
    // The resource path: integrity, then the content check.
    const bytes = forgePack({ files: [character(), text({ sha256: '1'.repeat(64) })] }).bytes;
    const pack = CharacterPack.open(bytes).pack!;
    expect(pack.readResource('readme').error?.code).toBe('integrity');
    expect(pack.readResource('readme').error?.code).toBe('integrity');
    pack.close();
  });

  it('makes only the failed entry unavailable', async () => {
    const bad = utf8('bad entry');
    const bytes = forgePack({ files: [character(), text({ data: bad, entry: { crc: 0 } }), text({ id: 'good', path: 'docs/good.txt' })] }).bytes;
    const pack = CharacterPack.open(bytes).pack!;
    expect(pack.readResource('readme').error?.code).toBe('decompression');
    expect(pack.readResource('good').error).toBeNull();
    expect(pack.openCharacter('robot').error).toBeNull();
    pack.close();
  });
});

describe('§10.2: differential fuzzing against zlib', () => {
  /** zlib's outcome for a raw stream that is the whole of an entry's compressed data (CharacterPack.md §10.2). */
  function zlib(buf: Uint8Array): { ok: true; out: Uint8Array } | { ok: false; partial: Uint8Array | null } {
    let out: Uint8Array;
    try {
      out = new Uint8Array(inflateRawSync(buf));
    } catch {
      let partial: Uint8Array | null = null;
      try { partial = new Uint8Array(inflateRawSync(buf, { finishFlush: constants.Z_SYNC_FLUSH })); } catch { /* malformed */ }
      return { ok: false, partial };
    }
    // The stream ended before the last byte: trailing data.
    if (buf.length > 0) {
      try {
        inflateRawSync(buf.subarray(0, buf.length - 1));
        return { ok: false, partial: out };
      } catch { /* the last byte was needed */ }
    }
    return { ok: true, out };
  }

  it('agrees with zlib on mutated streams of every block type (fixed seed)', async () => {
    const rng = random(20261204);
    const sources = [
      utf8('Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(8)),
      Uint8Array.from({ length: 700 }, (_, i) => (i * i) & 0xff),
      new Uint8Array(300),
      utf8('a'),
    ];
    const bases: Uint8Array[] = [];
    for (const s of sources) {
      for (const level of [0, 1, 6, 9]) bases.push(deflate(s, level));
      bases.push(new Uint8Array(deflateRawSync(s, { strategy: constants.Z_FIXED })));
      bases.push(new Uint8Array(deflateRawSync(s, { strategy: constants.Z_HUFFMAN_ONLY })));
    }
    let accepted = 0, refused = 0;
    for (let round = 0; round < 1500; round++) {
      const base = bases[rng.int(bases.length)]!;
      const buf = Array.from(base);
      const edits = 1 + rng.int(3);
      for (let e = 0; e < edits; e++) {
        const kind = rng.int(6), at = rng.int(buf.length);
        if (kind === 0) buf[at] = buf[at]! ^ (1 << rng.int(8));
        else if (kind === 1) buf[at] = rng.int(256);
        else if (kind === 2) buf.length = at;
        else if (kind === 3) buf.push(rng.int(256));
        else if (kind === 4) buf.splice(at, 1);
        else buf.splice(at, 0, rng.int(256));
      }
      const input = Uint8Array.from(buf);
      const reference = zlib(input);
      if (reference.ok) {
        const r = await readScript(input, reference.out);
        expect(r.error, `round ${round}: zlib accepts ${Buffer.from(input).toString('hex')}`).toBeNull();
        expect(r.bytes).toEqual(reference.out);
        accepted++;
      } else {
        // Declare what zlib produced before failing (or the source), so an inflater that wrongly accepts the stream is caught.
        const declared = reference.partial ?? sources[0]!;
        const r = await readScript(input, declared);
        expect(r.error, `round ${round}: zlib refuses ${Buffer.from(input).toString('hex')}`).toBe('decompression');
        refused++;
      }
    }
    expect(accepted).toBeGreaterThan(50);
    expect(refused).toBeGreaterThan(500);
  });
});
