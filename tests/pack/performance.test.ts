// Bounded cost: packages at the entry limit, decompression bombs, large entries and repeated reads stay fast, and validation holds one
// entry at a time. The bounds are generous (an order of magnitude above the measured times) so that only a change of complexity fails
// them; the measured numbers are printed.
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { CharacterPack, DEFAULT_PACK_LIMITS, PackVersion, type PackScriptChecker, type ScriptCheckRequest } from '../../src/pack/index.js';
import { inflateRaw } from '../../src/pack/inflate.js';
import { ACS, deflate, enc, FakeChecker, L, TestPack } from './kit.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/** Live bytes: the JavaScript heap plus array buffers, after a full collection. */
function live(): number {
  gc();
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}
const MiB = 1024 * 1024;
const report = (label: string, value: string) => console.log(`[pack performance] ${label}: ${value}`);
const ms = (start: number) => performance.now() - start;

describe('performance', () => {
  it('opens and validates a package at the entry limit quickly', () => {
    const p = TestPack.minimal();
    for (let i = 0; i < DEFAULT_PACK_LIMITS.maxEntries - 2; i++)
      p.resource(`r${i}`, 'text/plain', enc(`resource ${i}`), { path: `res/${Math.floor(i / 100)}/r${i}.txt` });
    const bytes = p.build();
    let t = performance.now();
    const result = CharacterPack.open(bytes);
    const open = ms(t);
    expect(result.error).toBeNull();
    const pack = result.pack!;
    expect(pack.directory.entries).toHaveLength(DEFAULT_PACK_LIMITS.maxEntries);
    expect(open).toBeLessThan(2000);
    t = performance.now();
    expect(pack.validate('content').result).toBe('valid');
    const content = ms(t);
    expect(content).toBeLessThan(5000);
    t = performance.now();
    for (let i = 0; i < 2046; i += 7) expect(pack.readResource(`r${i}`).succeeded).toBe(true);
    const reads = ms(t);
    expect(reads).toBeLessThan(2000);
    report('2,048 entries', `open ${open.toFixed(1)} ms, content validation ${content.toFixed(1)} ms, 293 reads ${reads.toFixed(1)} ms (${bytes.length} bytes)`);
    p.resource('extra', 'text/plain', enc('x'));
    expect(p.open().error?.code).toBe('entry-limit');
  });

  it('opens a typical package and reads an entry quickly', () => {
    const bytes = TestPack.valid().build();
    const runs = 200;
    let t = performance.now();
    for (let i = 0; i < runs; i++) CharacterPack.open(bytes);
    const open = ms(t) / runs;
    const pack = CharacterPack.open(bytes).pack!;
    t = performance.now();
    for (let i = 0; i < runs; i++) pack.readResource('speech');
    const read = ms(t) / runs;
    t = performance.now();
    for (let i = 0; i < runs; i++) pack.openCharacter('robot');
    const character = ms(t) / runs;
    report('typical package', `open ${(open * 1000).toFixed(0)} µs, read an 8 KiB MP3 ${(read * 1000).toFixed(0)} µs, open the character ${(character * 1000).toFixed(0)} µs`);
    expect(open).toBeLessThan(20);
  });

  it('stops a bomb declaring a small size at that size', () => {
    const compressed = deflate(new Uint8Array(256 * MiB), 9);
    const p = TestPack.minimal();
    p.resource('bomb', 'text/plain', new Uint8Array(1024));
    p.zip = (z) => (z.items[z.items.length - 1]!.compressed = compressed);
    const pack = p.openValid();
    const t = performance.now();
    expect(pack.readResource('bomb').error?.code).toBe('decompression');
    const elapsed = ms(t);
    expect(elapsed).toBeLessThan(1000);
    report('256 MiB bomb declared as 1 KiB', `refused in ${elapsed.toFixed(2)} ms (${compressed.length} compressed bytes)`);
  });

  it('refuses a bomb declaring its true size by the limits before inflation', () => {
    const compressed = deflate(new Uint8Array(200 * MiB), 9);
    const p = TestPack.minimal();
    p.resource('bomb', 'text/plain', Uint8Array.from([0]));
    p.zip = (z) => (z.items[z.items.length - 1]!.compressed = compressed);
    const layout = p.toZip().build();
    layout.u32(layout.central[layout.central.length - 1]! + L.centralUncompressed, 200 * MiB);
    layout.u32(layout.local[layout.local.length - 1]! + L.localUncompressed, 200 * MiB);
    const t = performance.now();
    expect(CharacterPack.open(layout.bytes).error?.code).toBe('size-limit');
    expect(ms(t)).toBeLessThan(500);
  });

  it('refuses entries summing past the total limit before inflation', () => {
    const p = TestPack.minimal();
    for (let i = 0; i < 9; i++) p.resource(`b${i}`, 'text/plain', new Uint8Array(1024));
    const layout = p.toZip().build();
    for (let i = 2; i < layout.central.length; i++) {
      layout.u32(layout.central[i]! + L.centralUncompressed, DEFAULT_PACK_LIMITS.maxEntryBytes);
      layout.u32(layout.local[i]! + L.localUncompressed, DEFAULT_PACK_LIMITS.maxEntryBytes);
    }
    const error = CharacterPack.open(layout.bytes).error;
    expect(error?.code).toBe('size-limit');
    expect(error?.message).toContain('total');
  });

  it('inflates the largest permitted entry in bounded time', () => {
    for (const size of [64 * MiB, DEFAULT_PACK_LIMITS.maxEntryBytes]) {
      const data = new Uint8Array(size);
      for (let i = 0; i < data.length; i += 4096) data[i] = 0x61 + ((i >> 12) % 26);
      const p = TestPack.minimal();
      p.resource('big', 'text/plain', data);
      const pack = p.openValid();
      const before = live();
      const t = performance.now();
      const read = pack.readResource('big');
      const elapsed = ms(t);
      expect(read.error).toBeNull();
      expect(read.bytes!.length).toBe(size);
      const held = live() - before;
      expect(elapsed).toBeLessThan(10_000);
      report(`${size / MiB} MiB entry`, `inflated and verified in ${elapsed.toFixed(0)} ms (${((size / MiB) / (elapsed / 1000)).toFixed(0)} MiB/s incl. CRC-32, SHA-256, UTF-8), result ${(held / MiB).toFixed(0)} MiB live`);
    }
  }, 120_000);

  it('does not accumulate over repeated reads', () => {
    const pack = TestPack.valid().openValid();
    const t = performance.now();
    const before = live();
    for (let i = 0; i < 2000; i++) expect(pack.readResource('speech').succeeded).toBe(true);
    const after = live();
    expect(ms(t)).toBeLessThan(5000);
    expect(after - before).toBeLessThan(4 * MiB);
  });

  it('bounds the end record search', () => {
    let s = 1;
    const noise = Uint8Array.from({ length: 16 * MiB }, () => ((s = (s * 1103515245 + 12345) >>> 0), s >>> 24));
    const t = performance.now();
    expect(CharacterPack.open(noise).error?.code).toBe('archive-structure');
    expect(ms(t)).toBeLessThan(500);
  });

  it('holds one entry at a time while validating', () => {
    // CharacterPack.md §13: six 40 MiB resources compress to a small archive; the validator must not keep their bytes (or the
    // characters' bytes) while it goes on to the next entry and to the scripts.
    const size = 40 * MiB;
    const p = TestPack.minimal();
    const text = new Uint8Array(size).fill(0x61);
    for (let i = 0; i < 6; i++) p.resource('r' + i, 'text/plain', text);
    p.script('main', 'Version 1.0\nPublic Sub Main()\nEnd Sub\n');
    const bytes = p.build();
    expect(bytes.length).toBeLessThan(2 * MiB);
    const pack = CharacterPack.open(bytes).pack!;
    const before = live();
    let during = 0;
    const checker: PackScriptChecker = {
      supportedVersion: PackVersion.of(1, 0),
      check: (request: ScriptCheckRequest) => {
        during = live();
        return new FakeChecker().check(request);
      },
    };
    let peak = 0;
    const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().arrayBuffers)), 1);
    const t = performance.now();
    const result = pack.validate('deep', checker);
    const elapsed = ms(t);
    clearInterval(sampler);
    expect(result.result).toBe('valid');
    expect(during - before).toBeLessThan(2 * size);
    report('deep validation of 6 × 40 MiB + character + script', `${elapsed.toFixed(0)} ms, ${((during - before) / MiB).toFixed(1)} MiB live while the script is checked`);
  }, 120_000);

  it('grows the output buffer with the output', () => {
    // A 2-byte stream (an empty final block) declaring 128 MiB: the output buffer is not allocated for the declared size.
    const before = process.memoryUsage().arrayBuffers;
    const results = Array.from({ length: 4 }, () => inflateRaw(Uint8Array.from([0x03, 0x00]), 128 * MiB));
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(16 * MiB);
    for (const r of results) expect(r.problem).toContain('smaller');
    const data = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 31) % 253);
    const compressed = deflate(data);
    expect(inflateRaw(compressed, data.length).output).toEqual(data);
    expect(inflateRaw(compressed, data.length + 1).output).toBeNull();
    expect(inflateRaw(compressed, data.length - 1).output).toBeNull();
  });

  it('builds deep environments in linear time', () => {
    // 700 scripts and 1,347 resource variants (2,048 entries); every variant with a language sees one variant of each of 449 ids.
    const p = new TestPack(TestPack.baseManifest('en,cs,de,en-gb'));
    const text = 'Public Sub Main()\nEnd Sub';
    for (let i = 0; i < 700; i++) p.script(`s${i}`, text, { language: 'en', path: `scripts/s${i}.charscript` });
    for (let i = 0; i < 449; i++)
      for (const language of ['en', 'cs', undefined]) p.resource(`r${i}`, 'text/plain', enc(`r${i} ${language}`), { language, path: `docs/${language ?? 'neutral'}/r${i}.txt` });
    p.files.forEach((f) => (f.deflate = false));
    const pack = p.openValid();
    const sizes: number[] = [];
    const checker: PackScriptChecker = {
      supportedVersion: PackVersion.of(1, 0),
      check: (request) => (sizes.push(request.environment!.resources.length), { diagnostics: [], facts: null }),
    };
    const t = performance.now();
    expect(pack.validate('deep', checker).result).toBe('valid');
    const elapsed = ms(t);
    expect(sizes).toEqual(new Array(700).fill(449));
    expect(elapsed).toBeLessThan(5000);
    // Each environment is §9's per-id selection for the script's language.
    const env = new Map<string, string | null>();
    pack.validate('deep', { supportedVersion: PackVersion.of(1, 0), check: (r) => (r.environment!.resources.forEach((x) => env.set(x.id, x.language)), { diagnostics: [], facts: null }) });
    for (let i = 0; i < 449; i++) expect(env.get(`r${i}`)).toBe(pack.selectResource(`r${i}`, ['en'])!.language);
    report('deep validation of 700 scripts × 449 resource ids', `${elapsed.toFixed(0)} ms`);
  }, 60_000);

  it('decodes characters at the deep level in bounded time', () => {
    const p = TestPack.minimal();
    for (let i = 0; i < 50; i++) p.character(`c${i}`, ACS);
    const pack = p.openValid();
    const t = performance.now();
    expect(pack.validate('deep').result).toBe('valid');
    const elapsed = ms(t);
    expect(elapsed).toBeLessThan(5000);
    report('deep validation of 51 characters', `${elapsed.toFixed(1)} ms`);
  });
});
