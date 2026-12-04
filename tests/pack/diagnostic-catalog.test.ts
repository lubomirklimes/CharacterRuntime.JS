// Every code of CharacterPack.md §15: one scenario that produces it through the public API, with its fixed severity. The detailed tests
// of each code are in the other files; this catalogue proves that none is missing.
import { describe, expect, it } from 'vitest';
import {
  ALL_PACK_CODES, CharacterPack, formatPackDiagnostic, isValidPackPath, packSeverityOf, PackVersion, type PackDiagnostic, type PackOptions,
  type PackScriptChecker, type PackValidationLevel,
} from '../../src/pack/index.js';
import { packDiagnostic } from '../../src/pack/pack-diagnostic.js';
import { ACS, entry, FakeChecker, L, mp3, sha, TestPack, TestZip, WAV, type JsonObject, type ZipLayout } from './kit.js';

const open = (p: TestPack, options?: PackOptions) => p.open(options).diagnostics;
const openBytes = (bytes: Uint8Array, options?: PackOptions) => CharacterPack.open(bytes, options).diagnostics;
const validate = (p: TestPack, level: PackValidationLevel, checker?: PackScriptChecker) => p.openValid().validate(level, checker).diagnostics;
function minimal(change: (p: TestPack) => void): TestPack {
  const p = TestPack.minimal();
  change(p);
  return p;
}
const scripted = (text: string) => minimal((p) => p.script('s', text));
function layout(change: (z: TestZip) => void): ZipLayout {
  const z = TestPack.minimal().toZip();
  change(z);
  return z.build();
}
const character = (p: TestPack) => (p.manifest['characters'] as JsonObject[])[0]!;

const SCENARIOS: Record<string, () => readonly PackDiagnostic[]> = {
  'archive-structure': () => openBytes(layout((z) => (z.trailing = Uint8Array.from([0]))).bytes),
  'unsupported-archive-feature': () => openBytes(layout((z) => (z.items[1]!.extraFlags = 1)).bytes),
  'entry-limit': () => open(TestPack.minimal(), { limits: { maxEntries: 1 } }),
  'size-limit': () => open(TestPack.minimal(), { limits: { maxEntryBytes: 10 } }),
  'invalid-path': () => openBytes(layout((z) => (z.items[1]!.name = 'X.acs')).bytes),
  'invalid-entry': () => openBytes(layout((z) => { z.items[1]!.versionMadeBy = 0x0314; z.items[1]!.externalAttributes = 0x10000000; }).bytes),
  'symlink': () => openBytes(layout((z) => { z.items[1]!.versionMadeBy = 0x0314; z.items[1]!.externalAttributes = 0xa1ff0000; }).bytes),
  'duplicate-entry': () => openBytes(layout((z) => z.add('characters/robot.acs', Uint8Array.from([1]))).bytes),
  'overlapping-entries': () => {
    const l = layout((z) => (z.items[1]!.deflate = false));
    const over = l.readU32(l.central[1]! + L.centralCompressed) + 1;
    for (const at of [l.local[1]! + L.localCompressed, l.local[1]! + L.localUncompressed, l.central[1]! + L.centralCompressed, l.central[1]! + L.centralUncompressed])
      l.u32(at, over);
    return openBytes(l.bytes);
  },
  'decompression': () => {
    const l = layout(() => {});
    l.u32(l.central[0]! + L.centralCrc, 1);
    l.u32(l.local[0]! + 14, 1);
    return openBytes(l.bytes);
  },
  'integrity': () => validate(minimal((p) => (character(p)['sha256'] = sha(Uint8Array.from([1])))), 'content'),
  'missing-manifest': () => openBytes(layout((z) => z.items.splice(0, 1)).bytes),
  'manifest-syntax': () => {
    const p = new TestPack(TestPack.baseManifest());
    p.manifestBytes = new TextEncoder().encode('{,}');
    return open(p);
  },
  'unsupported-version': () => open(minimal((p) => (p.manifest['characterpack'] = '2.0'))),
  'manifest-invalid': () => open(minimal((p) => (p.manifest['id'] = 'X'))),
  'unknown-member': () => open(minimal((p) => { p.manifest['characterpack'] = '1.1'; p.manifest['x'] = 1; })),
  'duplicate-id': () => open(minimal((p) => p.character('robot', ACS, 'characters/b.acs'))),
  'duplicate-path': () => open(minimal((p) => p.array('characters').push(entry('b', 'characters/robot.acs', ACS)))),
  'missing-entry': () => open(minimal((p) => p.array('characters').push(entry('b', 'characters/b.acs', ACS)))),
  'size-mismatch': () => open(minimal((p) => (character(p)['size'] = 1))),
  'undeclared-entry': () => open(minimal((p) => p.file('x.txt', Uint8Array.from([1])))),
  'unknown-id': () => open(minimal((p) => (p.manifest['defaultCharacter'] = 'nobody'))),
  'invalid-reference': () => open(minimal((p) => { p.resource('w', 'audio/wav', WAV); p.manifest['preview'] = 'w'; })),
  'unsupported-media-type': () => open(minimal((p) => p.resource('r', 'image/gif', Uint8Array.from([1])))),
  'content-type-mismatch': () => validate(minimal((p) => p.resource('r', 'image/png', Uint8Array.from([1]))), 'content'),
  'empty-package': () => open(new TestPack(TestPack.baseManifest())),
  'character-invalid': () => validate(minimal((p) => p.character('b', Uint8Array.from([1, 2, 3]))), 'content'),
  'character-mismatch': () => validate(minimal((p) => (character(p)['guid'] = '00000000-0000-0000-0000-000000000000')), 'content'),
  'script-invalid': () => validate(scripted('Public Sub Main()\nError bad-token'), 'content', new FakeChecker()),
  'script-reference': () => validate(scripted('Public Sub Main()\nLoadCharacter("ghost")'), 'deep', new FakeChecker()),
  'script-entries': () => validate(scripted('Public Sub Other()'), 'content', new FakeChecker()),
  'script-version': () => validate(scripted('Version 1.1\nPublic Sub Main()'), 'content', new FakeChecker(PackVersion.of(1, 1))),
  'script-requirements': () => validate(scripted('Public Sub Main()\nHostCharacter("Merlin")'), 'deep', new FakeChecker()),
  'script-variant-mismatch': () => {
    const p = new TestPack(TestPack.baseManifest('en,cs'));
    p.character('robot', ACS);
    p.script('s', 'Public Sub Main(A)', { language: 'en' });
    p.script('s', 'Public Sub Main()', { language: 'cs' });
    return validate(p, 'deep', new FakeChecker());
  },
  'script-unsupported': () => [minimal((p) => (p.manifest['requires'] = { characterScript: '1.5' })).openValid().checkScriptSupport(PackVersion.of(1, 0))!],
  'script-unchecked': () => validate(scripted('Public Sub Main()'), 'content'),
  'path-collision': () => openBytes(layout((z) => z.add('characters', Uint8Array.from([1]))).bytes),
  'reserved-path': () => open(minimal((p) => p.file('signatures/a', Uint8Array.from([1])))),
  'audio-duration-mismatch': () => validate(minimal((p) => p.resource('a', 'audio/mpeg', mp3(10), { durationMs: 5000 })), 'deep'),
};

describe('the diagnostic catalogue', () => {
  it.each([...ALL_PACK_CODES])('produces %s with its fixed severity', (code) => {
    const diagnostics = SCENARIOS[code]!();
    const found = diagnostics.find((d) => d.code === code);
    expect(found, `${code} not produced; got ${diagnostics.map(formatPackDiagnostic).join(' | ')}`).toBeDefined();
    expect(found!.severity).toBe(packSeverityOf(code));
    expect(found!.message.trim()).not.toBe('');
  });

  it('is complete', () => {
    expect(ALL_PACK_CODES).toHaveLength(39);
    expect(new Set(ALL_PACK_CODES).size).toBe(39);
    expect(Object.keys(SCENARIOS).sort()).toEqual([...ALL_PACK_CODES].sort());
  });

  it('fixes severities by code', () => {
    const warnings = ['unknown-member', 'script-variant-mismatch', 'script-unchecked', 'audio-duration-mismatch'];
    for (const code of ALL_PACK_CODES) expect(packSeverityOf(code)).toBe(warnings.includes(code) ? 'warning' : 'error');
    expect(packSeverityOf('unused-variable')).toBe('warning');
    const d = packDiagnostic('integrity', 'x', 'm');
    expect(d.severity).toBe('error');
    expect(formatPackDiagnostic(d)).toContain("integrity (error) at 'x'");
    expect(Object.isFrozen(d)).toBe(true);
  });

  it('reports entry paths or JSON pointers', () => {
    for (const [code, scenario] of Object.entries(SCENARIOS))
      for (const d of scenario())
        expect(d.path === '' || d.path.startsWith('/') || isValidPackPath(d.path.replace(/\/+$/, '')) || d.code === 'invalid-path' || d.code === 'path-collision'
          || d.path === 'characterpack.json', `${code}: path '${d.path}'`).toBe(true);
  });
});
