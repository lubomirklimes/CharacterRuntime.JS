// Deterministic fuzzing: mutated packages, archive structures, manifests and JSON never make the module throw (problems are diagnostics),
// never hang, and every accepted package stays usable.
import { describe, expect, it } from 'vitest';
import { ALL_PACK_CODES, CharacterPack } from '../../src/pack/index.js';
import { checkContent, PACK_MEDIA_TYPES, walkMp3Frames } from '../../src/pack/content-checks.js';
import { isRfc8259Json, JsonSyntaxError, parseStrictJson } from '../../src/pack/json.js';
import { concat, enc, FakeChecker, mp3, PNG, TestPack, WAV } from './kit.js';

const VALID = TestPack.valid().build();
const CODES = new Set<string>(ALL_PACK_CODES);
/** The slowest single exercise allowed: a hang or a complexity regression fails the test. */
const MAX_EXERCISE_MS = 2000;

/** A deterministic generator (xorshift32). */
function random(seed: number) {
  let s = seed >>> 0 || 1;
  const next = (n: number) => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s % n;
  };
  return next;
}

/** Opens, reads everything and validates deeply; any exception fails the test. Returns whether the package opened. */
function exercise(bytes: Uint8Array): boolean {
  const started = performance.now();
  const result = CharacterPack.open(bytes);
  expect(result.succeeded).toBe(result.error === null);
  for (const d of result.diagnostics) expect(CODES.has(d.code), d.code).toBe(true);
  const pack = result.pack;
  if (!pack) {
    expect(result.validate('deep').result).toBe('invalid');
    expect(performance.now() - started).toBeLessThan(MAX_EXERCISE_MS);
    return false;
  }
  for (const c of pack.characters) {
    const r = pack.openCharacter(c.id);
    expect(r.succeeded).toBe(r.error === null);
  }
  for (const s of pack.scripts) pack.readScript(s.id, s.language === null ? [] : [s.language]);
  for (const r of pack.resources) pack.readResource(r.id, r.language === null ? [] : [r.language]);
  const report = pack.validate('deep', new FakeChecker());
  if (report.diagnostics.some((d) => d.severity === 'error')) expect(report.result).toBe('invalid');
  for (const d of report.diagnostics) expect(d.message.length).toBeGreaterThan(0);
  pack.close();
  expect(performance.now() - started).toBeLessThan(MAX_EXERCISE_MS);
  return true;
}

describe('fuzzing', () => {
  it('survives random byte mutations of a valid package', () => {
    const next = random(20261202);
    let opened = 0;
    for (let round = 0; round < 3000; round++) {
      const bytes = VALID.slice();
      for (let m = 1 + next(3); m > 0; m--) {
        const at = next(bytes.length);
        switch (next(4)) {
          case 0: bytes[at]! ^= 1 << next(8); break;
          case 1: bytes[at] = next(256); break;
          case 2: bytes[at] = next(2) === 0 ? 0 : 0xff; break;
          default: bytes[at] = (bytes[at]! + next(5) - 2) & 0xff;
        }
      }
      if (exercise(bytes)) opened++;
    }
    // Mutations of entry data leave the archive readable: both paths were exercised.
    expect(opened).toBeGreaterThan(100);
    expect(opened).toBeLessThan(2900);
  }, 120_000);

  it('survives mutations of the archive structures', () => {
    const layout = TestPack.valid().toZip().build();
    for (let at = layout.centralStart; at < layout.bytes.length; at++)
      for (const value of [0x00, 0xff, (layout.bytes[at]! + 1) & 0xff, (layout.bytes[at]! - 1) & 0xff, 0x80]) {
        const bytes = layout.bytes.slice();
        bytes[at] = value;
        exercise(bytes);
      }
    for (const start of layout.local.slice(0, 2))
      for (let at = start; at < start + 50; at++) {
        const bytes = layout.bytes.slice();
        bytes[at]! ^= 0x41;
        exercise(bytes);
      }
  }, 120_000);

  it('refuses truncations and survives extensions', () => {
    for (let cut = 0; cut < VALID.length; cut += Math.max(1, Math.floor(cut / 20))) expect(CharacterPack.open(VALID.subarray(0, cut)).succeeded).toBe(false);
    for (const extra of [1, 2, 21, 22, 23, 100, 65_557, 70_000]) {
      exercise(concat(VALID, new Uint8Array(extra)));
      exercise(concat(new Uint8Array(extra), VALID));
    }
  });

  it('survives random inputs', () => {
    const next = random(7);
    for (let round = 0; round < 500; round++) {
      const bytes = Uint8Array.from({ length: next(300) }, () => next(256));
      if (round % 3 === 0 && bytes.length > 22) {
        bytes.set([0x50, 0x4b, 0x05, 0x06], bytes.length - 22);
        bytes[bytes.length - 2] = 0;
        bytes[bytes.length - 1] = 0;
      }
      exercise(bytes);
    }
  });

  it('survives mutated manifests', () => {
    const manifest = TestPack.valid().manifestJson();
    const next = random(99);
    const alphabet = enc('{}[]",:0123456789-.eE \\u"truefalsenull/abcz\u00e9');
    for (let round = 0; round < 1500; round++) {
      const text = Array.from(manifest);
      for (let e = 1 + next(3); e > 0; e--) {
        const at = next(text.length);
        switch (next(3)) {
          case 0: text.splice(at, 1); break;
          case 1: text.splice(at, 0, alphabet[next(alphabet.length)]!); break;
          default: text[at] = alphabet[next(alphabet.length)]!;
        }
      }
      const p = TestPack.valid();
      p.manifestBytes = Uint8Array.from(text);
      exercise(p.build());
    }
  }, 120_000);

  it('keeps the strict reader and the RFC 8259 grammar in agreement with JSON.parse', () => {
    const next = random(3);
    const generate = (depth: number): string => {
      switch (depth >= 5 ? next(5) : next(7)) {
        case 0: return 'null';
        case 1: return next(2) === 0 ? 'true' : 'false';
        case 2: return ['0', '-12', '1.5', '2e3', '-0', String(next(1_000_000_000) * 1000 + next(1000))][next(6)]!;
        case 3: return '"' + 'a'.repeat(next(3)) + (next(5) === 0 ? '\\n\\"é' : '') + '"';
        case 4: return ' ';
        case 5: return '[' + Array.from({ length: next(4) }, () => generate(depth + 1)).join(',') + ']';
        default: return '{' + Array.from({ length: next(4) }, () => `"${String.fromCharCode(0x61 + next(3))}":${generate(depth + 1)}`).join(',') + '}';
      }
    };
    let both = 0;
    for (let round = 0; round < 4000; round++) {
      let json = generate(0);
      if (next(4) === 0) {
        const chars = [...json];
        chars[next(chars.length)] = '{}[],:"0-. x'[next(12)]!;
        json = chars.join('');
      }
      const bytes = enc(json);
      let ok = true;
      try {
        JSON.parse(json);
      } catch {
        ok = false;
      }
      expect(isRfc8259Json(bytes), json).toBe(ok);
      let refusal: string | null = null;
      try {
        parseStrictJson(bytes, 16);
      } catch (e) {
        expect(e).toBeInstanceOf(JsonSyntaxError);
        refusal = (e as Error).message;
      }
      if (refusal === null) {
        expect(ok, json).toBe(true);
        both++;
      } else if (ok) {
        // Grammatical JSON the manifest profile refuses: duplicate keys and numbers that are not integers only.
        expect(refusal, json).toMatch(/Duplicate key|fraction or exponent/);
      }
    }
    expect(both).toBeGreaterThan(1000);
  });

  it('never throws from the content checks', () => {
    const next = random(17);
    const seeds = [WAV, mp3(5, { id3v2: true, id3v1: true }), PNG, enc('{"a":[1]}')];
    for (let round = 0; round < 3000; round++) {
      let bytes = seeds[next(seeds.length)]!.slice();
      for (let m = 1 + next(5); m > 0; m--) bytes[next(bytes.length)] = next(256);
      if (next(5) === 0) bytes = bytes.subarray(0, next(bytes.length));
      for (const type of PACK_MEDIA_TYPES) checkContent(type, bytes);
      walkMp3Frames(bytes);
    }
  });

  it('keeps memory bounded over many malformed packages', () => {
    const next = random(55);
    const gc = (globalThis as { gc?: () => void }).gc;
    gc?.();
    const before = process.memoryUsage().heapUsed;
    for (let round = 0; round < 2000; round++) {
      const bytes = VALID.slice();
      bytes[next(bytes.length)] = next(256);
      exercise(bytes);
    }
    gc?.();
    // Nothing accumulates: the heap grows by far less than the data processed (2,000 packages, every entry read twice).
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(64 * 1024 * 1024);
  }, 120_000);
});
