// Deterministic fuzzing (fixed seeds) of the public CharacterPack API, plus regression cases of the reference implementations' own test
// suites (CharacterRuntime.NET Pack.Tests FuzzTests, CharacterRuntime.Swift PackRegressionTests): problems are diagnostics, never
// exceptions or hangs, and the synchronous and asynchronous APIs agree.
import { describe, expect, it } from 'vitest';
import {
  ALL_PACK_CODES, CharacterPack, PackVersion, type PackScriptChecker, type ScriptCheckRequest, type ScriptCheckResource,
} from '../../src/pack/index.js';
import { forge, forgePack, manifestOf, random, setU32, utf8, type PackFile, type PackSpec } from './zip-forge.js';
import { character, script, text } from './pack-helpers.js';

/** A checker that accepts every script and records the deep environments it was given. */
class RecordingChecker implements PackScriptChecker {
  readonly supportedVersion = PackVersion.parse('1.0');
  readonly environments: ScriptCheckResource[][] = [];
  check(request: ScriptCheckRequest) {
    this.environments.push([...(request.environment?.resources ?? [])]);
    return { diagnostics: [], facts: null };
  }
}

const MP3 = Array.from({ length: 3 }, () => [0xff, 0xfb, 0x90, 0x64, ...new Array(413).fill(0)]).flat();
const rich = (): PackSpec => ({
  files: [
    character(), text(), script(), script({ id: 'main', language: 'cs', path: 'scripts/cs/main.charscript' }),
    { kind: 'resource', id: 'voice', type: 'audio/mpeg', path: 'audio/voice.mp3', data: Uint8Array.from(MP3), durationMs: 78, entry: { method: 0 } },
    { kind: 'resource', id: 'data', type: 'application/json', path: 'data/quiz.json', data: utf8('{"q":[1,2,3]}'), language: 'cs' },
  ],
  extra: [{ name: 'docs/', data: new Uint8Array(), method: 0 }],
});
const VALID = forgePack(rich());

const codes = new Set<string>(ALL_PACK_CODES);

/** Opens, reads everything and validates deeply; any exception fails the test. Returns a canonical summary of what happened. */
function exercise(bytes: Uint8Array): string {
  const opened = CharacterPack.open(bytes);
  expect(opened.succeeded).toBe(opened.error === null);
  for (const d of opened.diagnostics) expect(codes.has(d.code), d.code).toBe(true);
  if (!opened.pack) {
    expect(opened.validate('deep').result).toBe('invalid');
    return `open:${opened.error!.code}:${opened.error!.path}`;
  }
  const pack = opened.pack, out: string[] = ['open'];
  try {
    for (const c of pack.characters) {
      const r = pack.openCharacter(c.id);
      expect(r.succeeded).toBe(r.error === null);
      out.push(`c:${r.error?.code ?? 'ok'}`);
    }
    for (const s of pack.scripts) out.push(`s:${pack.readScript(s.id, s.language === null ? [] : [s.language]).error?.code ?? 'ok'}`);
    for (const r of pack.resources) out.push(`r:${pack.readResource(r.id, r.language === null ? [] : [r.language]).error?.code ?? 'ok'}`);
    const report = pack.validate('deep', new RecordingChecker());
    if (report.diagnostics.some((d) => d.severity === 'error')) expect(report.result).toBe('invalid');
    for (const d of report.diagnostics) {
      expect(codes.has(d.code), d.code).toBe(true);
      expect(d.message.length).toBeGreaterThan(0);
    }
    out.push(`v:${report.result}:${report.diagnostics.map((d) => d.code).join(',')}`);
  } finally {
    pack.close();
  }
  return out.join(' ');
}

/** The same through the asynchronous API (a Blob-like input). */
async function exerciseAsync(bytes: Uint8Array): Promise<string> {
  const opened = await CharacterPack.openAsync({ length: bytes.length, read: async (o: number, n: number) => bytes.slice(o, o + n) });
  if (!opened.pack) return `open:${opened.error!.code}:${opened.error!.path}`;
  const pack = opened.pack, out: string[] = ['open'];
  try {
    for (const c of pack.characters) out.push(`c:${(await pack.openCharacterAsync(c.id)).error?.code ?? 'ok'}`);
    for (const s of pack.scripts) out.push(`s:${(await pack.readScriptAsync(s.id, s.language === null ? [] : [s.language])).error?.code ?? 'ok'}`);
    for (const r of pack.resources) out.push(`r:${(await pack.readResourceAsync(r.id, r.language === null ? [] : [r.language])).error?.code ?? 'ok'}`);
    const report = await pack.validateAsync('deep', new RecordingChecker());
    out.push(`v:${report.result}:${report.diagnostics.map((d) => d.code).join(',')}`);
  } finally {
    pack.close();
  }
  return out.join(' ');
}

async function both(bytes: Uint8Array, checkAsync: boolean): Promise<string> {
  const sync = exercise(bytes);
  if (checkAsync) expect(await exerciseAsync(bytes)).toBe(sync);
  return sync;
}

describe('deterministic fuzzing', () => {
  it('the valid package is fully usable', async () => {
    expect(await both(VALID.bytes, true)).toBe('open c:ok s:ok s:ok r:ok r:ok r:ok v:valid:');
  });

  it('random byte mutations (seed 20261204)', async () => {
    const rng = random(20261204);
    let opened = 0;
    for (let round = 0; round < 2500; round++) {
      const bytes = VALID.bytes.slice();
      for (let m = 1 + rng.int(3); m > 0; m--) {
        const at = rng.int(bytes.length);
        switch (rng.int(4)) {
          case 0: bytes[at] = bytes[at]! ^ (1 << rng.int(8)); break;
          case 1: bytes[at] = rng.int(256); break;
          case 2: bytes[at] = rng.int(2) ? 0 : 0xff; break;
          default: bytes[at] = (bytes[at]! + rng.int(5) - 2) & 0xff;
        }
      }
      if ((await both(bytes, round % 10 === 0)).startsWith('open ')) opened++;
    }
    // Mutations of entry data leave the archive readable: both paths were exercised.
    expect(opened).toBeGreaterThan(100);
    expect(opened).toBeLessThan(2400);
  });

  it('every byte of the central directory and the end record, and of the first local headers', async () => {
    const f = VALID;
    for (let at = f.cdStart; at < f.bytes.length; at++)
      for (const value of [0x00, 0xff, (f.bytes[at]! + 1) & 0xff, (f.bytes[at]! - 1) & 0xff, 0x80]) {
        const bytes = f.bytes.slice();
        bytes[at] = value;
        await both(bytes, at % 16 === 0);
      }
    for (const start of f.local.slice(0, 3))
      for (let at = start; at < start + 30 + 20; at++) {
        const bytes = f.bytes.slice();
        bytes[at] = bytes[at]! ^ 0x41;
        await both(bytes, true);
      }
  });

  it('32-bit fields set near 2^32 (offsets, sizes, counts)', async () => {
    const f = VALID;
    const fields = [...f.central.flatMap((c) => [c + 16, c + 20, c + 24, c + 42]), ...f.local.flatMap((l) => [l + 14, l + 18, l + 22]), f.end + 12, f.end + 16];
    for (const at of fields)
      for (const v of [0xffffffff, 0xfffffffe, 0x80000000, 0x7fffffff, 0x100000000 - f.bytes.length, f.bytes.length, f.bytes.length + 1]) {
        const bytes = f.bytes.slice();
        setU32(bytes, at, v >>> 0);
        await both(bytes, true);
      }
  });

  it('truncations and extensions', async () => {
    const valid = VALID.bytes;
    for (let cut = 0; cut < valid.length; cut += Math.max(1, Math.floor(cut / 20))) expect(CharacterPack.open(valid.slice(0, cut)).succeeded).toBe(false);
    for (const extra of [1, 2, 21, 22, 23, 100, 65557, 70000]) {
      expect(await both(Uint8Array.from([...valid, ...new Uint8Array(extra)]), true)).toMatch(/^open:archive-structure:/);
      expect(await both(Uint8Array.from([...new Uint8Array(extra), ...valid]), true)).toMatch(/^open:archive-structure:/);
    }
  });

  it('random inputs (seed 7), some with an end signature', async () => {
    const rng = random(7);
    for (let round = 0; round < 600; round++) {
      const bytes = Uint8Array.from({ length: rng.int(300) }, () => rng.int(256));
      if (round % 3 === 0 && bytes.length > 22) {
        bytes.set([0x50, 0x4b, 0x05, 0x06], bytes.length - 22);
        bytes[bytes.length - 2] = 0;
        bytes[bytes.length - 1] = 0;
      }
      expect(await both(bytes, true)).toMatch(/^open:/);
    }
  });

  it('mutated manifests (seed 99)', async () => {
    const manifest = utf8(JSON.stringify(manifestOf(rich())));
    const rng = random(99);
    const alphabet = utf8('{}[]",:0123456789-.eE \\u"truefalsenull/abcz\u00e9');
    for (let round = 0; round < 1500; round++) {
      const t = Array.from(manifest);
      for (let e = 1 + rng.int(3); e > 0; e--) {
        const at = rng.int(t.length);
        const kind = rng.int(3);
        if (kind === 0) t.splice(at, 1);
        else if (kind === 1) t.splice(at, 0, alphabet[rng.int(alphabet.length)]!);
        else t[at] = alphabet[rng.int(alphabet.length)]!;
      }
      await both(forgePack({ ...rich(), manifestText: Uint8Array.from(t) }).bytes, round % 5 === 0);
    }
  });

  it('pathological manifests terminate (deep nesting, long strings, many members)', async () => {
    const huge = [
      '['.repeat(100000) + ']'.repeat(100000), '{"a":'.repeat(50000) + '1' + '}'.repeat(50000), `"${'x'.repeat(900000)}"`,
      `{${Array.from({ length: 30000 }, (_, i) => `"k${i}":${i}`).join(',')}}`, '9'.repeat(5000), '-' + '0'.repeat(100), '"' + '\\u0000'.repeat(100000) + '"',
    ];
    for (const m of huge) {
      const started = performance.now();
      expect(await both(forgePack({ ...rich(), manifestText: m }).bytes, true)).toMatch(/^open:manifest-(syntax|invalid):/);
      expect(performance.now() - started).toBeLessThan(5000);
    }
    // Integers beyond 2^53 are integers to JSON: never an exception.
    await both(forgePack({ ...rich(), manifestText: JSON.stringify(manifestOf(rich())).replace(/"size":\d+/, '"size":9007199254740993') }).bytes, true);
    await both(forgePack({ ...rich(), manifestText: JSON.stringify(manifestOf(rich())).replace(/"size":\d+/, '"size":-0') }).bytes, true);
  });
});

// ---------------------------------------------------------------- regressions of the reference implementations

/** A stored package with scripts in the given languages and resource ids with one variant per language (null: neutral). */
function languagePack(scripts: number, scriptLanguages: (string | null)[], resourceIds: number, resourceLanguages: (string | null)[]): Uint8Array {
  const files: PackFile[] = [];
  for (let i = 0; i < scripts; i++) {
    const language = scriptLanguages[i % scriptLanguages.length]!;
    files.push(script({ id: `s${i}`, path: `scripts/${language ?? 'neutral'}/s${i}.charscript`, ...(language ? { language } : {}), entry: { method: 0 } }));
  }
  for (let i = 0; i < resourceIds; i++)
    for (const language of resourceLanguages)
      files.push(text({ id: `r${i}`, path: `docs/${language ?? 'neutral'}/r${i}.txt`, data: utf8(`r${i} ${language ?? '-'}`), ...(language ? { language } : {}), entry: { method: 0 } }));
  return forgePack({ files, manifest: { languages: ['en', 'cs', 'de', 'en-gb'] } }).bytes;
}

describe('regressions of CharacterRuntime.Swift (PackRegressionTests) and .NET', () => {
  it('a malformed preferred tag never matches the language-neutral variant (§9)', () => {
    const pack = CharacterPack.open(languagePack(1, [null], 1, [null, 'cs'])).pack!;
    expect(pack.readResource('r0', ['-', 'cs']).language).toBe('cs');
    expect(pack.readResource('r0', ['-cs', 'cs']).language).toBe('cs');
    expect(pack.readResource('r0', ['cs-CZ']).language).toBe('cs');
    expect(pack.readResource('r0', ['-']).language).toBeNull();
    pack.close();
  });

  it('gives each deep check the variant §9 selects for the script language, every variant to a neutral script', () => {
    const pack = CharacterPack.open(languagePack(6, ['en', 'cs', null, 'de', 'en-gb'], 5, ['cs', null, 'en'])).pack!;
    const checker = new RecordingChecker();
    pack.validate('deep', checker);
    expect(checker.environments).toHaveLength(6);
    pack.scripts.forEach((s, i) => {
      const expected = s.language !== null
        ? [0, 1, 2, 3, 4].map((k) => pack.selectResource(`r${k}`, [s.language!])!).filter((r) => r)
        : pack.resources;
      expect(checker.environments[i], s.path).toEqual(expected.map((r) => ({ id: r.id, language: r.language, type: r.type, durationMs: r.durationMs })));
    });
    pack.close();
  });

  it('validates the largest package deeply in linear time (2,048 entries)', () => {
    const pack = CharacterPack.open(languagePack(700, ['en'], 449, ['en', 'cs', null])).pack!;
    const checker = new RecordingChecker();
    const started = performance.now();
    const report = pack.validate('deep', checker);
    const elapsed = performance.now() - started;
    expect(report.result).toBe('valid');
    expect(checker.environments.length).toBe(700);
    expect(checker.environments.every((e) => e.length === 449)).toBe(true);
    expect(elapsed).toBeLessThan(10000);
    pack.close();
  });

  it('opens an archive whose records are in another order than their data', () => {
    const f = forge([{ name: 'docs/', data: new Uint8Array(), method: 0 }, { name: 'characterpack.json', data: utf8(JSON.stringify(manifestOf({ files: [character()] }))) },
      { name: 'characters/robot.acs', data: character().data }], { order: [2, 1, 0] });
    expect(CharacterPack.open(f.bytes).error).toBeNull();
  });
});
