// The manifest (CharacterPack.md §5, §6, §10.3, §14): syntax, members and values, duplicates, entries, undeclared and reserved entries,
// variant rules, references, the order of the checks and the newer-minor rules.
import { describe, expect, it } from 'vitest';
import { CharacterPack, DEFAULT_PACK_LIMITS, PackVersion, type PackOpenResult, type PackOptions } from '../../src/pack/index.js';
import { ACS, ACS_GUID, entry, enc, mp3, mp3Ms, PNG, sha, TestPack, WAV, type JsonObject } from './kit.js';

function minimal(change: (p: TestPack) => void): TestPack {
  const p = TestPack.minimal();
  change(p);
  return p;
}
const open = (p: TestPack, options?: PackOptions): PackOpenResult => CharacterPack.open(p.build(), options);
function raw(json: string): TestPack {
  const p = new TestPack(TestPack.baseManifest());
  p.manifestBytes = enc(json);
  return p;
}
const character = (p: TestPack) => (p.manifest['characters'] as JsonObject[])[0]!;
const list = (result: PackOpenResult) => result.diagnostics.map((d) => `${d.code} ${d.path}`);

/** Asserts that opening fails and that the diagnostics contain `code` at `pointer`. */
function fails(p: TestPack, code: string, pointer?: string): void {
  const result = open(p);
  expect(result.succeeded, `expected ${code}`).toBe(false);
  expect(result.diagnostics.some((d) => d.code === code && (pointer === undefined || d.path === pointer)), `expected ${code} at ${pointer}; got ${list(result).join(' | ')}`).toBe(true);
}
const ok = (p: TestPack) => expect(open(p).error, JSON.stringify(open(p).error)).toBeNull();

describe('the model', () => {
  it('reads the minimal manifest', () => {
    const pack = TestPack.minimal().openValid();
    const m = pack.manifest;
    expect(m.formatVersion).toEqual(PackVersion.of(1, 0));
    expect(m.isNewerMinorVersion).toBe(false);
    expect([m.id, m.version, m.name.resolve()]).toEqual(['org.example.test', '1.0.0', 'Test']);
    expect(m.languages).toEqual(['en']);
    expect(pack.characters).toHaveLength(1);
    const c = pack.characters[0]!;
    expect([c.id, c.path, c.size, c.sha256, c.guid, c.pointer]).toEqual(['robot', 'characters/robot.acs', ACS.length, sha(ACS), ACS_GUID, '/characters/0']);
    expect(pack.scripts).toHaveLength(0);
    expect(pack.resources).toHaveLength(0);
    expect(m.requiredScriptVersion).toBeNull();
    expect(pack.warnings).toHaveLength(0);
    expect(Object.isFrozen(m)).toBe(true);
    expect(Object.isFrozen(m.characters)).toBe(true);
  });

  it('reads the complete manifest', () => {
    const p = TestPack.valid();
    Object.assign(p.manifest, {
      authors: [{ name: 'Ann', url: 'https://example.org', email: 'ann@example.org' }], copyright: '© 2026',
      license: 'MIT OR (Apache-2.0 WITH LLVM-exception)', icon: 'photo', name: { en: 'Test', 'cs-CZ': 'Zkouška' },
    });
    const scripts = p.manifest['scripts'] as JsonObject[];
    Object.assign(scripts[0]!, { title: 'Intro', hostCharacters: ['Merlin'], hostObjects: [{ name: 'App', interface: 'IApp' }] });
    Object.assign(scripts[1]!, { hostCharacters: ['Merlin'], hostObjects: [{ name: 'App', interface: 'iapp' }] });
    Object.assign(character(p), { name: 'Robot', description: '', languages: ['en', 'cs'], preview: 'photo' });
    const pack = p.openValid();
    const m = pack.manifest;
    expect(m.languages).toEqual(['en', 'cs']);
    expect(m.requiredScriptVersion).toEqual(PackVersion.of(1, 0));
    expect([m.defaultCharacter, m.defaultScript, m.preview, m.icon, m.licenseText]).toEqual(['robot', 'intro', 'preview', 'photo', 'license']);
    expect(m.authors).toEqual([{ name: 'Ann', url: 'https://example.org', email: 'ann@example.org' }]);
    expect(m.copyright).toBe('© 2026');
    expect(m.name.resolve(['cs-CZ'])).toBe('Zkouška');
    expect(m.name.resolve(['cs'])).toBe('Test');
    expect(m.description!.resolve(['cs-CZ'])).toBe('Zkouška');
    expect(pack.scripts).toHaveLength(2);
    expect(pack.scripts[0]!.entries).toEqual(['Main']);
    expect(pack.scripts[0]!.title!.resolve()).toBe('Intro');
    expect(pack.scripts[1]!.language).toBe('cs');
    expect(pack.scripts[0]!.hostObjects).toEqual([{ name: 'App', interface: 'IApp' }]);
    expect(pack.resources).toHaveLength(8);
    expect(pack.resources.find((r) => r.id === 'speech')!.durationMs).toBe(mp3Ms(20));
    expect(pack.characters[0]!.languages).toEqual(['en', 'cs']);
  });

  it('computes the digest from the canonical manifest whatever the layout', () => {
    const script = enc('Public Sub Main()\nEnd Sub\n');
    const canonical = `{"characterpack":"1.0","characters":[],"id":"a","name":"N","requires":{"characterScript":"1.0"},"scripts":[{"entries":["Main"],"id":"s","path":"s.charscript","sha256":"${sha(script)}","size":${script.length}}],"version":"1.0.0"}`;
    const expected = sha(enc(canonical));
    const layout = `{\n  "version" : "1.0.0",\r\n\t"id":"\\u0061", "name": "N", "characterpack": "1.0",\n "requires": {"characterScript":"1.0"},`
      + ` "scripts": [ { "size": ${script.length}, "sha256": "${sha(script)}", "path": "s.charscript", "id": "s", "entries": ["Main"] } ], "characters": [ ]\n}\n`;
    for (const text of [canonical, layout]) {
      const p = raw(text);
      p.file('s.charscript', script);
      expect(p.openValid().digest).toBe(expected);
    }
  });

  it('changes the digest with any value', () => {
    const a = TestPack.minimal().openValid().digest, b = minimal((p) => (p.manifest['version'] = '1.0.1')).openValid().digest;
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the manifest entry and its syntax', () => {
  it('requires the manifest at the root', () => {
    const p = TestPack.minimal();
    p.zip = (z) => z.items.splice(0, 1);
    fails(p, 'missing-manifest');
    p.zip = (z) => (z.items[0]!.name = 'data/characterpack.json');
    fails(p, 'missing-manifest');
  });

  it('refuses a manifest over the size limit before inflating it', () => {
    const p = TestPack.minimal();
    const length = p.manifestJson().length;
    expect(open(p, { limits: { maxManifestBytes: length - 1 } }).error?.code).toBe('manifest-syntax');
    expect(open(p, { limits: { maxManifestBytes: length } }).succeeded).toBe(true);
  });

  it('reports a corrupt manifest as decompression', () => {
    const layout = TestPack.minimal().toZip().build();
    layout.bytes[layout.local[0]! + 30 + 'characterpack.json'.length + 3]! ^= 0x40;
    expect(CharacterPack.open(layout.bytes).error?.code).toBe('decompression');
  });

  it.each(['', ' ', '{', '{}{}', '{} x', '{"a":1,}', '[1,]', '{"a" 1}', "{'a':1}", '{"a":1 /* c */}', '// c\n{}', '{"a":NaN}', '{"a":Infinity}',
    '{"a":1.5}', '{"a":1e3}', '{"a":1E3}', '{"a":1.0}', '{"a":-0.0}', '{"a":01}', '{"a":-01}', '{"a":+1}', '{"a":-}', '{"a":9223372036854775808}',
    '{"a":-9223372036854775809}', '{"a":"\\ud800"}', '{"a":"\\udc00"}', '{"a":"\\ud800\\u0041"}', '{"a":"\\ud800x"}', '{"a":"\\x41"}', '{"a":"\\u12"}',
    '{"a":"\\u12G4"}', '{"a":"tab\there"}', '{"a":"\n"}', '{"a":tru}', '{"a":True}', '{"a":nul}', '{"a":1,"a":2}', '{"a":{"b":1,"b":1}}',
    '{"characterpack":"1.0","characterpack":"1.0"}'])('refuses %j as manifest-syntax', (json) => {
    expect(open(raw(json)).error?.code).toBe('manifest-syntax');
  });

  it('refuses bytes that are not strict UTF-8', () => {
    for (const bytes of [[0xef, 0xbb, 0xbf, 0x7b, 0x7d], [0x7b, 0x22, 0xc3, 0x22, 0x3a, 0x31, 0x7d], [0x7b, 0x22, 0xed, 0xa0, 0x80, 0x22, 0x3a, 0x31, 0x7d],
      [0x7b, 0x22, 0xc0, 0xaf, 0x22, 0x3a, 0x31, 0x7d], [0x7b, 0x22, 0xf8, 0x88, 0x80, 0x80, 0x80, 0x22, 0x3a, 0x31, 0x7d], [0xfe, 0xff, 0, 0x7b, 0, 0x7d]]) {
      const p = new TestPack(TestPack.baseManifest());
      p.manifestBytes = Uint8Array.from(bytes);
      expect(open(p).error?.code).toBe('manifest-syntax');
    }
  });

  it('limits the nesting depth', () => {
    const nested = (depth: number) => '{"characterpack":"1.0","x":' + '['.repeat(depth - 1) + ']'.repeat(depth - 1) + '}';
    expect(open(raw(nested(16))).error?.code).toBe('manifest-invalid');
    expect(open(raw(nested(17))).error?.code).toBe('manifest-syntax');
    expect(open(raw(nested(100_000))).error?.code).toBe('manifest-syntax');
    expect(open(raw(nested(4)), { limits: { maxJsonDepth: 3 } }).error?.code).toBe('manifest-syntax');
  });

  it('accepts every valid JSON form', () => {
    const p = raw(`{ "characterpack" : "1.0", "id" : "org.example.test", "version" : "1.0.0", "name" : "\\ud83d\\ude00 \\u00e9\\"\\\\\\/\\b\\f\\n\\r\\t",
      "characters" : [ { "id" : "robot", "path" : "characters/robot.acs", "size" : ${ACS.length}, "sha256" : "${sha(ACS)}" } ] }`);
    p.file('characters/robot.acs', ACS);
    expect(p.openValid().manifest.name.resolve()).toBe('😀 é"\\/\b\f\n\r\t');
    expect(open(raw('{"characterpack":"1.0","a":-9223372036854775808,"b":9223372036854775807}')).error?.code).toBe('manifest-invalid');
  });
});

describe('versions (§14)', () => {
  it.each([['[]', ''], ['"x"', ''], ['{}', '/characterpack'], ['{"characterpack":1}', '/characterpack'], ['{"characterpack":"1"}', '/characterpack'],
    ['{"characterpack":"1.0.0"}', '/characterpack'], ['{"characterpack":"1.0000"}', '/characterpack'], ['{"characterpack":"v1.0"}', '/characterpack'],
    ['{"characterpack":" 1.0"}', '/characterpack']])('requires a major.minor format version: %s', (json, pointer) => {
    const result = open(raw(json));
    expect([result.error?.code, result.error?.path]).toEqual(['manifest-invalid', pointer]);
    expect(result.diagnostics).toHaveLength(1);
  });

  it.each(['2.0', '0.9', '10.0', '999.999'])('refuses major version %s', (version) => {
    const result = open(raw(`{"characterpack":"${version}","unknown":[1,2,3]}`));
    expect(result.error?.code).toBe('unsupported-version');
    expect(result.diagnostics).toHaveLength(1);
  });

  it('refuses leading zeros', () => {
    for (const v of ['1.00', '01.0', '001.000', '01.00', '1.01']) {
      fails(minimal((p) => (p.manifest['characterpack'] = v)), 'manifest-invalid', '/characterpack');
      fails(minimal((p) => (p.manifest['requires'] = { characterScript: v })), 'manifest-invalid', '/requires/characterScript');
    }
    expect(minimal((p) => (p.manifest['requires'] = { characterScript: '1.10' })).openValid().manifest.requiredScriptVersion).toEqual(PackVersion.of(1, 10));
    expect(PackVersion.tryParse('0.0')).toEqual(PackVersion.of(0, 0));
    expect(PackVersion.tryParse('100.909')).toEqual(PackVersion.of(100, 909));
    expect(PackVersion.tryParse('00.1')).toBeNull();
    expect(PackVersion.tryParse('1.000')).toBeNull();
    expect(PackVersion.compare(PackVersion.of(1, 9), PackVersion.of(1, 10))).toBeLessThan(0);
    expect(PackVersion.format(PackVersion.of(1, 10))).toBe('1.10');
  });

  it('reads a newer minor version with warnings', () => {
    const p = TestPack.minimal();
    p.manifest['characterpack'] = '1.7';
    p.manifest['future'] = { x: 1 };
    character(p)['future'] = true;
    p.resource('clip', 'video/mp4', Uint8Array.from([0, 0, 0, 0x18]), { path: 'res/clip.mp4' });
    p.resource('hello', 'text/plain', enc('hi'));
    p.manifest['preview'] = 'clip';
    p.file('extra/data.bin', Uint8Array.from([1, 2, 3]));
    p.file('signatures/sig.json', enc('{}'));
    const result = open(p);
    expect(result.error).toBeNull();
    const pack = result.pack!;
    expect(pack.manifest.isNewerMinorVersion).toBe(true);
    expect(result.warnings.map((w) => `${w.code} ${w.path}`)).toEqual(['unknown-member /future', 'unknown-member /characters/0/future',
      'unsupported-media-type /resources/0/type', 'undeclared-entry extra/data.bin', 'undeclared-entry signatures/sig.json']);
    expect(result.warnings.every((w) => w.severity === 'warning')).toBe(true);
    expect(pack.resources.map((r) => r.id)).toEqual(['hello']);
    expect(pack.readResource('clip').error?.code).toBe('unsupported-media-type');
    expect(pack.readResource('hello').succeeded).toBe(true);
    expect(pack.validate('content').result).toBe('valid');
  });

  it('still checks everything it knows in a newer minor version', () => {
    fails(minimal((p) => { p.manifest['characterpack'] = '1.1'; p.manifest['id'] = 'Bad'; }), 'manifest-invalid', '/id');
    fails(minimal((p) => { p.manifest['characterpack'] = '1.1'; p.file('x.bin', Uint8Array.from([1])); character(p)['size'] = 1; }), 'size-mismatch');
    const q = TestPack.minimal();
    q.manifest['characterpack'] = '1.1';
    q.resource('clip', 'video/mp4', Uint8Array.from([1, 2, 3]), { path: 'res/clip.mp4' });
    (q.manifest['resources'] as JsonObject[])[0]!['sha256'] = sha(Uint8Array.from([9]));
    const report = q.openValid().validate('content');
    expect(report.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toEqual(['integrity']);
  });
});

describe('members and values', () => {
  it.each(['id', 'version', 'name', 'characters'])('requires %s', (member) => {
    fails(minimal((p) => delete p.manifest[member]), 'manifest-invalid', '/' + member);
  });

  it('refuses unknown members in this version', () => {
    fails(minimal((p) => (p.manifest['Name'] = 'x')), 'manifest-invalid', '/Name');
    fails(minimal((p) => (p.manifest['a/b~c'] = 'x')), 'manifest-invalid', '/a~1b~0c');
    fails(minimal((p) => (character(p)['extra'] = 1)), 'manifest-invalid', '/characters/0/extra');
    fails(minimal((p) => (p.manifest['requires'] = { characterScript: '1.0', other: '1.0' })), 'manifest-invalid', '/requires/other');
    fails(minimal((p) => (p.manifest['authors'] = [{ name: 'a', role: 'b' }])), 'manifest-invalid', '/authors/0/role');
  });

  it.each(['org.example.test', 'a', 'a-1.b2.c-3-'])('accepts the package id %s', (id) => ok(minimal((p) => (p.manifest['id'] = id))));
  it.each(['', 'Org.example', 'org..example', '.org', 'org.', '1org', 'org.-x', 'org_example', 'org example'])('refuses the package id %j', (id) => {
    fails(minimal((p) => (p.manifest['id'] = id)), 'manifest-invalid', '/id');
  });

  it('allows package ids of at most 128 characters', () => {
    const id = 'a'.repeat(63) + '.' + 'a'.repeat(63) + '.x';
    expect(id).toHaveLength(129);
    fails(minimal((p) => (p.manifest['id'] = id)), 'manifest-invalid', '/id');
    ok(minimal((p) => (p.manifest['id'] = id.substring(0, id.length - 2))));
    fails(minimal((p) => (p.manifest['id'] = 'a'.repeat(65))), 'manifest-invalid', '/id');
  });

  it.each(['0.0.0', '1.2.3-alpha.1', '1.2.3-0.a-b.0x', '1.2.3+build.007', '1.2.3-rc.1+exp.sha.5114f85'])('accepts the version %s', (v) => {
    ok(minimal((p) => (p.manifest['version'] = v)));
  });
  it.each(['1.0', '1', '01.0.0', '1.00.0', '1.0.0-', '1.0.0-01', '1.0.0-a..b', '1.0.0+', '1.0.0+a_b', 'v1.0.0', ' 1.0.0'])('refuses the version %j', (v) => {
    fails(minimal((p) => (p.manifest['version'] = v)), 'manifest-invalid', '/version');
  });

  it('allows versions of at most 64 characters', () => {
    const version = '1.0.0-' + 'a'.repeat(58);
    ok(minimal((p) => (p.manifest['version'] = version)));
    fails(minimal((p) => (p.manifest['version'] = version + 'a')), 'manifest-invalid', '/version');
  });

  it('counts text lengths in Unicode scalar values', () => {
    ok(minimal((p) => (p.manifest['name'] = '😀'.repeat(200))));
    fails(minimal((p) => (p.manifest['name'] = '😀'.repeat(201))), 'manifest-invalid', '/name');
    fails(minimal((p) => (p.manifest['name'] = '')), 'manifest-invalid', '/name');
    ok(minimal((p) => (p.manifest['description'] = '')));
    fails(minimal((p) => (p.manifest['description'] = 'd'.repeat(4001))), 'manifest-invalid', '/description');
    fails(minimal((p) => (p.manifest['copyright'] = 'c'.repeat(501))), 'manifest-invalid', '/copyright');
    fails(minimal((p) => (character(p)['name'] = 'n'.repeat(201))), 'manifest-invalid', '/characters/0/name');
  });

  it('checks localized text objects', () => {
    ok(minimal((p) => (p.manifest['name'] = { EN: 'x', 'de-AT': 'y' })));
    fails(minimal((p) => (p.manifest['name'] = {})), 'manifest-invalid', '/name');
    fails(minimal((p) => (p.manifest['name'] = { de: 'x' })), 'manifest-invalid', '/name');
    fails(minimal((p) => (p.manifest['name'] = { en: 'x', und: 'y' })), 'manifest-invalid', '/name/und');
    fails(minimal((p) => (p.manifest['name'] = { en: 'x', 'e n': 'y' })), 'manifest-invalid', '/name/e n');
    fails(minimal((p) => (p.manifest['name'] = { en: 'x', EN: 'y' })), 'manifest-invalid', '/name/EN');
    fails(minimal((p) => (p.manifest['name'] = { en: 1 })), 'manifest-invalid', '/name/en');
    fails(minimal((p) => (p.manifest['name'] = { en: '' })), 'manifest-invalid', '/name/en');
    fails(minimal((p) => (p.manifest['name'] = 1)), 'manifest-invalid', '/name');
    fails(minimal((p) => (p.manifest['name'] = ['x'])), 'manifest-invalid', '/name');
    fails(minimal((p) => { delete p.manifest['languages']; p.manifest['name'] = { en: 'x' }; }), 'manifest-invalid', '/name');
  });

  it('makes a package without languages undetermined', () => {
    expect(minimal((p) => delete p.manifest['languages']).openValid().manifest.languages).toEqual(['und']);
  });

  it('checks the package languages', () => {
    fails(minimal((p) => (p.manifest['languages'] = [])), 'manifest-invalid', '/languages');
    fails(minimal((p) => (p.manifest['languages'] = ['en', 'zh-min-nan'])), 'manifest-invalid');
    fails(minimal((p) => (p.manifest['languages'] = 'en')), 'manifest-invalid', '/languages');
    fails(minimal((p) => (p.manifest['languages'] = ['en', 'und'])), 'manifest-invalid', '/languages/1');
    fails(minimal((p) => (p.manifest['languages'] = ['en', 'UND'])), 'manifest-invalid', '/languages/1');
    fails(minimal((p) => (p.manifest['languages'] = ['en', 'EN'])), 'manifest-invalid', '/languages/1');
    fails(minimal((p) => (p.manifest['languages'] = ['en_US'])), 'manifest-invalid', '/languages/0');
    fails(minimal((p) => (p.manifest['languages'] = ['x-klingon'])), 'manifest-invalid', '/languages/0');
    fails(minimal((p) => (p.manifest['languages'] = [1])), 'manifest-invalid', '/languages/0');
    fails(minimal((p) => (p.manifest['languages'] = Array.from({ length: 65 }, (_, i) => `en-x-a${i}`))), 'manifest-invalid', '/languages');
    ok(minimal((p) => (p.manifest['languages'] = Array.from({ length: 64 }, (_, i) => `en-x-a${i}`))));
    ok(minimal((p) => (p.manifest['languages'] = ['zh-Hant-TW', 'sr-Latn', 'es-419', 'de-CH-1996'])));
  });

  it('checks authors', () => {
    fails(minimal((p) => (p.manifest['authors'] = {})), 'manifest-invalid', '/authors');
    fails(minimal((p) => (p.manifest['authors'] = ['Ann'])), 'manifest-invalid', '/authors/0');
    fails(minimal((p) => (p.manifest['authors'] = [{ url: 'https://a.b' }])), 'manifest-invalid', '/authors/0/name');
    fails(minimal((p) => (p.manifest['authors'] = [{ name: 'a', url: 'http://a.b' }])), 'manifest-invalid', '/authors/0/url');
    fails(minimal((p) => (p.manifest['authors'] = [{ name: 'a', url: 'https://' }])), 'manifest-invalid', '/authors/0/url');
    fails(minimal((p) => (p.manifest['authors'] = [{ name: 'a', email: 5 }])), 'manifest-invalid', '/authors/0/email');
    fails(minimal((p) => (p.manifest['authors'] = new Array(33).fill({ name: 'a' }))), 'manifest-invalid', '/authors');
    ok(minimal((p) => (p.manifest['authors'] = [])));
  });

  it.each([['MIT', true], ['MIT+', true], ['GPL-2.0-only OR MIT', true], ['(MIT AND BSD-3-Clause) or Apache-2.0', true],
    ['GPL-2.0-or-later WITH Classpath-exception-2.0', true], ['LicenseRef-Custom', true], ['DocumentRef-spdx:LicenseRef-x', true], ['', false],
    ['MIT OR', false], ['(MIT', false], ['MIT)', false], ['MIT Apache-2.0', false], ['MIT And Apache-2.0', false], ['MIT WITH', false], ['M!T', false],
  ])('checks the license %j', (license, valid) => {
    const result = open(minimal((p) => (p.manifest['license'] = license)));
    expect(result.succeeded).toBe(valid);
    if (!valid) expect([result.error!.code, result.error!.path]).toEqual(['manifest-invalid', '/license']);
  });

  it('requires reference members to be ids', () => {
    for (const member of ['preview', 'icon', 'licenseText', 'defaultCharacter', 'defaultScript']) {
      fails(minimal((p) => (p.manifest[member] = 'Robot')), 'manifest-invalid', '/' + member);
      fails(minimal((p) => (p.manifest[member] = 1)), 'manifest-invalid', '/' + member);
    }
  });

  it('checks requires', () => {
    fails(minimal((p) => (p.manifest['requires'] = '1.0')), 'manifest-invalid', '/requires');
    fails(minimal((p) => (p.manifest['requires'] = {})), 'manifest-invalid', '/requires/characterScript');
    fails(minimal((p) => (p.manifest['requires'] = { characterScript: '1' })), 'manifest-invalid', '/requires/characterScript');
    expect(minimal((p) => (p.manifest['requires'] = { characterScript: '1.12' })).openValid().manifest.requiredScriptVersion).toEqual(PackVersion.of(1, 12));
    fails(minimal((p) => { p.script('s', 'Public Sub Main()\nEnd Sub'); delete p.manifest['requires']; }), 'manifest-invalid', '/requires');
  });

  it('checks the members every entry has', () => {
    for (const member of ['id', 'path', 'size', 'sha256']) fails(minimal((p) => delete character(p)[member]), 'manifest-invalid', '/characters/0/' + member);
    fails(minimal((p) => (character(p)['id'] = 'Robot')), 'manifest-invalid', '/characters/0/id');
    fails(minimal((p) => (character(p)['id'] = 'r' + 'a'.repeat(64))), 'manifest-invalid', '/characters/0/id');
    fails(minimal((p) => (character(p)['path'] = 'characterpack.json')), 'manifest-invalid', '/characters/0/path');
    fails(minimal((p) => (character(p)['path'] = 'Characters/robot.acs')), 'manifest-invalid', '/characters/0/path');
    fails(minimal((p) => (character(p)['size'] = -1)), 'manifest-invalid', '/characters/0/size');
    fails(minimal((p) => (character(p)['size'] = DEFAULT_PACK_LIMITS.maxEntryBytes + 1)), 'manifest-invalid', '/characters/0/size');
    fails(minimal((p) => (character(p)['size'] = '1')), 'manifest-invalid', '/characters/0/size');
    fails(minimal((p) => (character(p)['sha256'] = sha(ACS).toUpperCase())), 'manifest-invalid', '/characters/0/sha256');
    fails(minimal((p) => (character(p)['sha256'] = sha(ACS).substring(1))), 'manifest-invalid', '/characters/0/sha256');
    fails(minimal((p) => (p.manifest['characters'] = ['robot'])), 'manifest-invalid', '/characters/0');
    fails(minimal((p) => (p.manifest['characters'] = {})), 'manifest-invalid', '/characters');
  });

  it('checks character members', () => {
    fails(minimal((p) => (character(p)['guid'] = ACS_GUID.toUpperCase().replace(/1/g, 'A'))), 'manifest-invalid', '/characters/0/guid');
    fails(minimal((p) => (character(p)['guid'] = '{' + ACS_GUID + '}')), 'manifest-invalid', '/characters/0/guid');
    fails(minimal((p) => (character(p)['guid'] = ACS_GUID.replace(/-/g, ''))), 'manifest-invalid', '/characters/0/guid');
    fails(minimal((p) => (character(p)['languages'] = ['und'])), 'manifest-invalid', '/characters/0/languages/0');
    fails(minimal((p) => (character(p)['languages'] = ['en_GB'])), 'manifest-invalid', '/characters/0/languages/0');
    fails(minimal((p) => (character(p)['preview'] = 'Bad')), 'manifest-invalid', '/characters/0/preview');
    ok(minimal((p) => (character(p)['languages'] = ['ja'])));
  });

  it('checks script members', () => {
    const withScript = (change: (e: JsonObject) => void) => minimal((p) => p.script('s', 'Public Sub Main()\nEnd Sub', { configure: change }));
    ok(withScript(() => {}));
    fails(withScript((e) => delete e['entries']), 'manifest-invalid', '/scripts/0/entries');
    fails(withScript((e) => (e['entries'] = [])), 'manifest-invalid', '/scripts/0/entries');
    fails(withScript((e) => (e['entries'] = ['1Main'])), 'manifest-invalid', '/scripts/0/entries/0');
    fails(withScript((e) => (e['entries'] = ['Main_' + 'x'.repeat(251)])), 'manifest-invalid', '/scripts/0/entries/0');
    fails(withScript((e) => (e['entries'] = ['Main', 'MAIN'])), 'manifest-invalid', '/scripts/0/entries/1');
    fails(withScript((e) => (e['entries'] = Array.from({ length: 257 }, (_, i) => `E${i}`))), 'manifest-invalid', '/scripts/0/entries');
    fails(withScript((e) => (e['language'] = 'english language')), 'manifest-invalid', '/scripts/0/language');
    fails(withScript((e) => (e['title'] = '')), 'manifest-invalid', '/scripts/0/title');
    fails(withScript((e) => (e['hostCharacters'] = [''])), 'manifest-invalid', '/scripts/0/hostCharacters/0');
    fails(withScript((e) => (e['hostCharacters'] = ['m'.repeat(65)])), 'manifest-invalid', '/scripts/0/hostCharacters/0');
    fails(withScript((e) => (e['hostCharacters'] = ['Merlin', 'Merlin'])), 'manifest-invalid', '/scripts/0/hostCharacters/1');
    ok(withScript((e) => (e['hostCharacters'] = ['Merlin', 'merlin'])));
    fails(withScript((e) => (e['hostObjects'] = ['App'])), 'manifest-invalid', '/scripts/0/hostObjects/0');
    fails(withScript((e) => (e['hostObjects'] = [{ name: 'App' }])), 'manifest-invalid', '/scripts/0/hostObjects/0/interface');
    fails(withScript((e) => (e['hostObjects'] = [{ interface: 'IApp' }])), 'manifest-invalid', '/scripts/0/hostObjects/0/name');
    fails(withScript((e) => (e['hostObjects'] = [{ name: 'App', interface: 'I-App' }])), 'manifest-invalid', '/scripts/0/hostObjects/0/interface');
    fails(withScript((e) => (e['hostObjects'] = [{ name: 'App', interface: 'IApp', x: 1 }])), 'manifest-invalid', '/scripts/0/hostObjects/0/x');
    fails(withScript((e) => (e['hostObjects'] = [{ name: 'App', interface: 'IApp' }, { name: 'App', interface: 'IOther' }])), 'manifest-invalid', '/scripts/0/hostObjects/1/name');
  });

  it('checks resource members', () => {
    const withResource = (type: string, data: Uint8Array, change: (e: JsonObject) => void) => minimal((p) => p.resource('r', type, data, { configure: change }));
    fails(withResource('image/png', PNG, (e) => delete e['type']), 'manifest-invalid', '/resources/0/type');
    fails(withResource('image/png', PNG, (e) => (e['type'] = 1)), 'manifest-invalid', '/resources/0/type');
    fails(withResource('image/gif', Uint8Array.from([0x47, 0x49, 0x46]), () => {}), 'unsupported-media-type', '/resources/0/type');
    fails(withResource('IMAGE/PNG', PNG, () => {}), 'unsupported-media-type', '/resources/0/type');
    fails(withResource('image/png; q=1', PNG, () => {}), 'unsupported-media-type', '/resources/0/type');
    fails(withResource('audio/mpeg', mp3(3), () => {}), 'manifest-invalid', '/resources/0/durationMs');
    fails(withResource('audio/wav', WAV, (e) => (e['durationMs'] = 50)), 'manifest-invalid', '/resources/0/durationMs');
    fails(withResource('audio/mpeg', mp3(3), (e) => (e['durationMs'] = 0)), 'manifest-invalid', '/resources/0/durationMs');
    fails(withResource('audio/mpeg', mp3(3), (e) => (e['durationMs'] = 600_001)), 'manifest-invalid', '/resources/0/durationMs');
    fails(withResource('audio/mpeg', mp3(3), (e) => (e['durationMs'] = '78')), 'manifest-invalid', '/resources/0/durationMs');
    ok(withResource('audio/mpeg', mp3(3), (e) => (e['durationMs'] = 600_000)));
    fails(withResource('text/plain', enc('x'), (e) => (e['description'] = 'd'.repeat(4001))), 'manifest-invalid', '/resources/0/description');
  });

  it('limits the entry counts', () => {
    const p = TestPack.minimal();
    p.character('second', ACS);
    p.script('s', 'Public Sub Main()\nEnd Sub');
    p.script('t', 'Public Sub Main()\nEnd Sub');
    p.resource('a', 'text/plain', enc('a'));
    p.resource('b', 'text/plain', enc('b'));
    const result = open(p, { limits: { maxCharacters: 1, maxScripts: 1, maxResources: 1 } });
    expect(result.diagnostics.filter((d) => d.code === 'manifest-invalid').map((d) => d.path)).toEqual(['/characters', '/scripts', '/resources']);
    expect(open(p, { limits: { maxCharacters: 2, maxScripts: 2, maxResources: 2 } }).succeeded).toBe(true);
  });

  it('requires a character or a script', () => {
    const p = new TestPack(TestPack.baseManifest());
    fails(p, 'empty-package', '/characters');
    p.resource('r', 'text/plain', enc('x'));
    fails(p, 'empty-package');
    const q = new TestPack(TestPack.baseManifest());
    q.script('s', 'Public Sub Main()\nEnd Sub');
    ok(q);
  });
});

describe('duplicates, entries, undeclared and reserved entries', () => {
  it('refuses duplicate ids per kind and language', () => {
    fails(minimal((p) => p.character('robot', ACS, 'characters/robot2.acs')), 'duplicate-id', '/characters/1/id');
    const s = TestPack.minimal();
    s.manifest['languages'] = ['en', 'cs'];
    s.script('s', 'Public Sub Main()\nEnd Sub', { language: 'en' });
    s.script('s', 'Public Sub Main()\nEnd Sub', { language: 'EN', path: 'scripts/en2.charscript' });
    fails(s, 'duplicate-id', '/scripts/1/id');
    const r = TestPack.minimal();
    r.resource('x', 'text/plain', enc('a'));
    r.resource('x', 'text/plain', enc('b'), { path: 'res/x2.txt' });
    fails(r, 'duplicate-id', '/resources/1/id');
    const good = TestPack.minimal();
    good.manifest['languages'] = ['en', 'cs'];
    good.resource('robot', 'text/plain', enc('a'));
    good.resource('x', 'text/plain', enc('a'), { language: 'en' });
    good.resource('x', 'text/plain', enc('b'), { language: 'cs' });
    good.resource('x', 'text/plain', enc('c'));
    good.script('robot', 'Public Sub Main()\nEnd Sub');
    ok(good);
  });

  it('refuses duplicate paths', () => {
    fails(minimal((p) => p.array('resources').push({ ...entry('same', 'characters/robot.acs', ACS), type: 'text/plain' })), 'duplicate-path', '/resources/0/path');
  });

  it('requires declared entries to exist with their size', () => {
    fails(minimal((p) => p.array('resources').push({ ...entry('gone', 'res/gone.txt', enc('x')), type: 'text/plain' })), 'missing-entry', '/resources/0/path');
    fails(minimal((p) => (character(p)['size'] = ACS.length + 1)), 'size-mismatch', '/characters/0/size');
    fails(minimal((p) => (character(p)['size'] = 0)), 'size-mismatch', '/characters/0/size');
    fails(minimal((p) => {
      p.array('resources').push({ ...entry('dir', 'res', new Uint8Array(0)), type: 'text/plain' });
      p.zip = (z) => z.add('res/', new Uint8Array(0), false);
    }), 'missing-entry', '/resources/0/path');
  });

  it('refuses undeclared entries', () => {
    fails(minimal((p) => p.file('notes.txt', enc('x'))), 'undeclared-entry', 'notes.txt');
    fails(minimal((p) => p.file('__macosx/robot.acs', enc('x'))), 'undeclared-entry', '__macosx/robot.acs');
    ok(minimal((p) => (p.zip = (z) => z.add('res/', new Uint8Array(0), false))));
  });

  it('declares the entries named by invalid items', () => {
    const result = open(minimal((p) => (character(p)['id'] = 'Robot')));
    expect(list(result)).toEqual(['manifest-invalid /characters/0/id']);
    expect(result.validate('structure').result).toBe('invalid');
    expect(result.validate('structure').diagnostics).toHaveLength(1);
    expect(list(open(minimal((p) => (character(p)['sha256'] = 'x'))))).not.toContain('undeclared-entry characters/robot.acs');
    expect(open(minimal((p) => p.script('s', 'Public Sub Main()', { configure: (e) => (e['entries'] = []) }))).diagnostics.some((d) => d.code === 'undeclared-entry')).toBe(false);
    expect(open(minimal((p) => p.resource('r', 'image/gif', Uint8Array.from([1])))).diagnostics.some((d) => d.code === 'undeclared-entry')).toBe(false);
    expect(list(open(minimal((p) => (character(p)['path'] = 'Characters/robot.acs'))))).toContain('undeclared-entry characters/robot.acs');
  });

  it('reserves signatures/', () => {
    fails(minimal((p) => p.file('signatures/a.sig', Uint8Array.from([1]))), 'reserved-path', 'signatures/a.sig');
    fails(minimal((p) => (p.zip = (z) => z.add('signatures/', new Uint8Array(0), false))), 'reserved-path', 'signatures/');
    fails(minimal((p) => p.resource('sig', 'text/plain', enc('x'), { path: 'signatures/x.txt' })), 'reserved-path', '/resources/0/path');
    expect(open(minimal((p) => p.file('signatures/a.sig', Uint8Array.from([1])))).diagnostics.some((d) => d.code === 'undeclared-entry')).toBe(false);
    ok(minimal((p) => p.resource('sig', 'text/plain', enc('x'), { path: 'signaturesx/x.txt' })));
  });
});

describe('variant rules', () => {
  it('requires variant languages to be package languages', () => {
    fails(minimal((p) => p.resource('r', 'text/plain', enc('x'), { language: 'de' })), 'manifest-invalid', '/resources/0/language');
    fails(minimal((p) => p.resource('r', 'text/plain', enc('x'), { language: 'und' })), 'manifest-invalid', '/resources/0/language');
    fails(minimal((p) => p.script('s', 'Public Sub Main()\nEnd Sub', { language: 'en-US' })), 'manifest-invalid', '/scripts/0/language');
    ok(minimal((p) => p.resource('r', 'text/plain', enc('x'), { language: 'EN' })));
    fails(minimal((p) => { delete p.manifest['languages']; p.resource('r', 'text/plain', enc('x'), { language: 'en' }); }), 'manifest-invalid', '/resources/0/language');
  });

  it('requires script variants to declare the same interface', () => {
    const host = (e: JsonObject) => Object.assign(e, { hostCharacters: ['Merlin'], hostObjects: [{ name: 'App', interface: 'IApp' }] });
    const variants = (second: (e: JsonObject) => void) => minimal((p) => {
      p.manifest['languages'] = ['en', 'cs'];
      p.script('s', 'Public Sub Main()\nEnd Sub', { language: 'en', configure: host });
      p.script('s', 'Public Sub Main()\nEnd Sub', { language: 'cs', configure: (e) => { host(e); second(e); } });
    });
    ok(variants(() => {}));
    ok(variants((e) => (e['entries'] = ['MAIN'])));
    ok(variants((e) => (e['hostObjects'] = [{ name: 'App', interface: 'iapp' }])));
    fails(variants((e) => (e['entries'] = ['Main', 'Other'])), 'manifest-invalid', '/scripts/1/entries');
    fails(variants((e) => (e['hostCharacters'] = ['merlin'])), 'manifest-invalid', '/scripts/1/hostCharacters');
    fails(variants((e) => (e['hostObjects'] = [])), 'manifest-invalid', '/scripts/1/hostObjects');
    fails(variants((e) => (e['hostObjects'] = [{ name: 'app', interface: 'IApp' }])), 'manifest-invalid', '/scripts/1/hostObjects');
  });

  it('requires resource variants to have one type', () => {
    fails(minimal((p) => {
      p.manifest['languages'] = ['en', 'cs'];
      p.resource('r', 'text/plain', enc('x'), { language: 'en' });
      p.resource('r', 'text/markdown', enc('x'), { language: 'cs' });
    }), 'manifest-invalid', '/resources/1/type');
  });
});

describe('references', () => {
  const withResources = (change: (p: TestPack) => void) => minimal((p) => {
    p.resource('png', 'image/png', PNG);
    p.resource('wav', 'audio/wav', WAV);
    p.resource('md', 'text/markdown', enc('# x'));
    p.script('intro', 'Public Sub Main()\nEnd Sub');
    change(p);
  });

  it('resolves references by kind and type', () => {
    ok(withResources((p) => Object.assign(p.manifest, { preview: 'png', icon: 'png', licenseText: 'md', defaultCharacter: 'robot', defaultScript: 'intro' })));
    fails(withResources((p) => (p.manifest['defaultCharacter'] = 'nobody')), 'unknown-id', '/defaultCharacter');
    fails(withResources((p) => (p.manifest['defaultCharacter'] = 'intro')), 'unknown-id', '/defaultCharacter');
    fails(withResources((p) => (p.manifest['defaultCharacter'] = 'png')), 'unknown-id', '/defaultCharacter');
    fails(withResources((p) => (p.manifest['defaultScript'] = 'robot')), 'unknown-id', '/defaultScript');
    fails(withResources((p) => (p.manifest['defaultScript'] = 'outro')), 'unknown-id', '/defaultScript');
    fails(withResources((p) => (p.manifest['preview'] = 'wav')), 'invalid-reference', '/preview');
    fails(withResources((p) => (p.manifest['icon'] = 'md')), 'invalid-reference', '/icon');
    fails(withResources((p) => (p.manifest['icon'] = 'robot')), 'unknown-id', '/icon');
    fails(withResources((p) => (p.manifest['licenseText'] = 'intro')), 'unknown-id', '/licenseText');
    fails(withResources((p) => (character(p)['preview'] = 'robot')), 'unknown-id', '/characters/0/preview');
    for (const member of ['defaultCharacter', 'defaultScript', 'preview', 'icon', 'licenseText']) {
      const other = member.startsWith('default') ? 'wav' : 'intro';
      expect(open(withResources((p) => (p.manifest[member] = other))).diagnostics.some((d) => d.code === 'invalid-reference')).toBe(false);
    }
    fails(withResources((p) => (p.manifest['licenseText'] = 'png')), 'invalid-reference', '/licenseText');
    fails(withResources((p) => (p.manifest['licenseText'] = 'none')), 'unknown-id', '/licenseText');
    fails(withResources((p) => (character(p)['preview'] = 'wav')), 'invalid-reference', '/characters/0/preview');
    fails(withResources((p) => (character(p)['icon'] = 'nothing')), 'unknown-id', '/characters/0/icon');
  });
});

describe('order and completeness', () => {
  it('reports the diagnostics in the order of the checks', () => {
    const p = TestPack.minimal();
    p.manifest['defaultCharacter'] = 'nobody';
    p.resource('r', 'text/plain', enc('x'), { language: 'de' });
    p.file('stray.txt', Uint8Array.from([1]));
    p.character('robot', ACS, 'characters/copy.acs');
    p.array('resources').push({ ...entry('gone', 'res/gone.txt', Uint8Array.from([1])), type: 'text/plain' });
    p.manifest['zzz'] = 1;
    const result = open(p);
    expect(list(result)).toEqual(['manifest-invalid /zzz', 'duplicate-id /characters/1/id', 'missing-entry /resources/1/path', 'undeclared-entry stray.txt',
      'manifest-invalid /resources/0/language', 'unknown-id /defaultCharacter']);
    expect([result.error!.code, result.error!.path]).toEqual(['manifest-invalid', '/zzz']);
  });

  it('reports every member problem', () => {
    const result = open(minimal((p) => Object.assign(p.manifest, { id: 'Bad', version: 'x', name: '', license: '(' })));
    expect(result.diagnostics.map((d) => d.path)).toEqual(['/id', '/version', '/name', '/license']);
    expect(result.validate('structure').result).toBe('invalid');
    expect(result.validate('structure').diagnostics).toHaveLength(4);
  });
});
