import { describe, expect, it } from 'vitest';
import type { CharacterPack } from '@lubomirklimes/character-runtime/pack';
import { ACS, enc, TestPack } from '../../../tests/pack/kit.js';
import { PackageSession } from '../src/package.js';

// The Package view's session without a browser: opening, validation, entries, language selection, closing and replacing, on packages
// built by the SDK's test kit.

const script = 'Version 1.0\n\nPublic Sub Main()\nEnd Sub\n';

/** Two characters (one damaged), a script in two languages, a neutral script and localized resources. */
function samplePack(): Uint8Array {
  const p = new TestPack(TestPack.baseManifest('en,cs'));
  Object.assign(p.manifest, { name: { en: 'Sample', cs: 'Ukázka' }, description: { en: 'A sample', cs: 'Ukázkový balíček' }, version: '2.1.0' });
  p.character('robot', ACS, undefined, (e) => (e['name'] = { en: 'Robot', cs: 'Robot CZ' }));
  p.character('broken', enc('not an ACS file'));
  p.script('intro', script, { language: 'en', configure: (e) => (e['title'] = 'Intro') });
  p.script('intro', script.replace('Main()', 'Main()\n    \' cs'), { language: 'cs' });
  p.script('neutral', script);
  p.resource('words', 'text/plain', enc('hello'), { language: 'en' });
  p.resource('words', 'text/plain', enc('ahoj'), { language: 'cs' });
  p.resource('data', 'application/json', enc('{}'));
  return p.build();
}

function opened(bytes = samplePack(), fileName = 'sample.charpack') {
  const session = new PackageSession();
  const closed: { id: string; reason: string; wasOpen: boolean }[] = [];
  session.closing = (pack, reason) => {
    let wasOpen = true;
    try { pack.readScript('neutral'); } catch { wasOpen = false; }
    closed.push({ id: pack.manifest.id, reason, wasOpen });
  };
  const result = session.open(bytes, fileName);
  return { session, closed, result };
}

describe('PackageSession', () => {
  it('starts empty', () => {
    const session = new PackageSession();
    expect(session.status).toBe('No package');
    expect(session.pack).toBeNull();
    expect(session.name).toBe('');
    expect(session.diagnostics).toEqual([]);
    expect(session.validate()).toBeNull();
    expect(session.openCharacter('robot')).toBeNull();
    expect(session.readScript('intro')).toBeNull();
  });

  it('opens a valid package', () => {
    const bytes = samplePack();
    const { session, result } = opened(bytes);
    expect(result.succeeded).toBe(true);
    expect(session.status).toBe('Opened (structure checked)');
    expect(session.fileName).toBe('sample.charpack');
    expect(session.bytes).toBe(bytes.byteLength);
    expect(session.name).toBe('Sample');
    const pack = session.pack!;
    expect(pack.manifest.id).toBe('org.example.test');
    expect(pack.manifest.version).toBe('2.1.0');
    expect(pack.manifest.formatVersion).toEqual({ major: 1, minor: 0 });
    expect(pack.manifest.languages).toEqual(['en', 'cs']);
    expect(pack.characters.map((c) => c.id)).toEqual(['robot', 'broken']);
    expect(pack.scripts.map((s) => [s.id, s.language])).toEqual([['intro', 'en'], ['intro', 'cs'], ['neutral', null]]);
    expect(pack.resources.map((r) => [r.id, r.type, r.language])).toEqual([['words', 'text/plain', 'en'], ['words', 'text/plain', 'cs'], ['data', 'application/json', null]]);
    expect(session.diagnostics).toEqual([]);
    expect(session.truncation).toBeNull();
  });

  it('resolves the name for the Resource language', () => {
    const { session } = opened();
    expect(session.languages).toBeNull();
    session.language = 'cs';
    expect(session.languages).toEqual(['cs']);
    expect(session.name).toBe('Ukázka');
  });

  it('refuses an invalid package with its diagnostics', () => {
    const p = TestPack.minimal();
    p.manifestBytes = enc('{"characterpack": ');
    const { session, result } = opened(p.build(), 'bad.charpack');
    expect(result.succeeded).toBe(false);
    expect(session.status).toBe('Refused');
    expect(session.pack).toBeNull();
    expect(session.name).toBe('bad.charpack');
    expect(session.diagnostics.length).toBeGreaterThan(0);
    expect(session.diagnostics[0]!.source).toBe('open');
    expect(session.diagnostics[0]!.diagnostic.code).toBe('manifest-syntax');
    expect(session.validate('deep')).toBeNull();
    expect(session.status).toBe('Refused');
  });

  it('refuses bytes that are not a package', () => {
    const { session } = opened(enc('hello'), 'hello.txt');
    expect(session.status).toBe('Refused');
    expect(session.diagnostics.map((r) => r.diagnostic.severity)).toContain('error');
  });

  it('validates at the three levels', () => {
    const { session } = opened();
    expect(session.validate('structure')!.result).toBe('valid');
    expect(session.status).toBe('Valid (structure)');
    expect(session.reportLevel).toBe('structure');
    // The damaged character is found by content validation.
    expect(session.validate('content')!.result).toBe('invalid');
    expect(session.status).toBe('Invalid (content)');
    const rows = session.diagnostics;
    expect(rows.some((r) => r.source === 'validate (content)' && r.diagnostic.code === 'character-invalid')).toBe(true);
    expect(session.validate('deep')!.result).toBe('invalid');
    expect(session.status).toBe('Invalid (deep)');
    expect(session.diagnostics.every((r) => r.source === 'validate (deep)')).toBe(true);
  });

  it('reports script errors with their position', () => {
    const p = TestPack.minimal();
    p.script('ref', 'Version 1.0\nPublic Sub Main()\n    Dim G As Character\n    Set G = LoadCharacter("ghost")\nEnd Sub\n');
    const { session } = opened(p.build());
    // Content checks the script alone; only deep resolves its references against the package.
    expect(session.validate('content')!.result).toBe('valid');
    expect(session.validate('deep')!.result).toBe('invalid');
    const row = session.diagnostics.find((r) => r.diagnostic.code === 'script-reference')!;
    expect(row.source).toBe('validate (deep)');
    expect(row.diagnostic.detail).toBe('character-unresolved');
    expect(row.diagnostic.line).toBe(4);
    expect(row.position).toBe(`4:${row.diagnostic.column}`);
  });

  it('reports a valid package as valid at the deep level', () => {
    const p = TestPack.minimal();
    p.script('main', script);
    const { session } = opened(p.build());
    expect(session.validate()!.result).toBe('valid');
    expect(session.status).toBe('Valid (deep)');
  });

  it('opens characters and keeps an entry error as a diagnostic', () => {
    const { session } = opened();
    const ok = session.openCharacter('robot')!;
    expect(ok.succeeded).toBe(true);
    expect(ok.source).not.toBeNull();
    expect(session.diagnostics).toEqual([]);
    const bad = session.openCharacter('broken')!;
    expect(bad.succeeded).toBe(false);
    expect(session.diagnostics.map((r) => [r.source, r.diagnostic.code])).toEqual([['character broken', 'character-invalid']]);
    // Repeating replaces the entry's row; the package stays usable.
    session.openCharacter('broken');
    expect(session.diagnostics).toHaveLength(1);
    expect(session.openCharacter('missing')!.error!.code).toBe('unknown-id');
    expect(session.diagnostics.map((r) => r.source)).toEqual(['character broken', 'character missing']);
    expect(session.status).toBe('Opened (structure checked)');
  });

  it('reads the script variant of the Resource language', () => {
    const { session } = opened();
    expect(session.readScript('intro')!.language).toBe('en');
    session.language = 'cs';
    const cs = session.readScript('intro')!;
    expect(cs.language).toBe('cs');
    expect(cs.text).toContain('\' cs');
    session.language = 'de';
    expect(session.readScript('intro')!.language).toBe('en');
    expect(session.readScript('neutral')!.language).toBeNull();
    expect(session.readScript('nope')!.succeeded).toBe(false);
    expect(session.diagnostics.map((r) => [r.source, r.diagnostic.code])).toEqual([['script nope', 'unknown-id']]);
  });

  it('calls closing before the pack is closed and leaves the state empty', () => {
    const { session, closed } = opened();
    const pack = session.pack!;
    session.language = 'cs';
    session.validate('structure');
    session.openCharacter('broken');
    const generation = session.generation;
    session.close();
    expect(closed).toEqual([{ id: 'org.example.test', reason: 'closed', wasOpen: true }]);
    expect(() => pack.readScript('neutral')).toThrow();
    expect(session.status).toBe('No package');
    expect(session.opened).toBeNull();
    expect(session.report).toBeNull();
    expect(session.reportLevel).toBeNull();
    expect(session.fileName).toBeNull();
    expect(session.bytes).toBe(0);
    expect(session.language).toBeNull();
    expect(session.diagnostics).toEqual([]);
    expect(session.generation).not.toBe(generation);
    // Closing again does nothing.
    session.close();
    expect(closed).toHaveLength(1);
  });

  it('closes a refused package without calling closing', () => {
    const { session, closed } = opened(enc('x'), 'x.charpack');
    session.close();
    expect(closed).toEqual([]);
    expect(session.status).toBe('No package');
  });

  it('replaces a package, closing the old one first', () => {
    const { session, closed } = opened();
    const first = session.pack!;
    const generation = session.generation;
    session.language = 'cs';
    session.validate('content');
    const p = TestPack.minimal();
    p.manifest['id'] = 'org.example.other';
    session.open(p.build(), 'other.charpack');
    expect(closed).toEqual([{ id: 'org.example.test', reason: 'replaced by other.charpack', wasOpen: true }]);
    expect(session.pack).not.toBe(first);
    expect(session.pack!.manifest.id).toBe('org.example.other');
    expect(session.generation).not.toBe(generation);
    expect(session.language).toBeNull();
    expect(session.report).toBeNull();
    expect(session.status).toBe('Opened (structure checked)');
  });

  it('tells an asynchronous caller whether its package is still current', () => {
    const { session } = opened();
    const pack: CharacterPack = session.pack!;
    const generation = session.generation;
    expect(session.isCurrent(generation)).toBe(true);
    expect(session.isCurrent(pack)).toBe(true);
    // Validation and entries do not change the package.
    session.validate('structure');
    session.readScript('intro');
    expect(session.isCurrent(generation)).toBe(true);
    session.open(samplePack(), 'again.charpack');
    expect(session.isCurrent(generation)).toBe(false);
    expect(session.isCurrent(pack)).toBe(false);
    const next = session.generation;
    session.close();
    expect(session.isCurrent(next)).toBe(false);
    expect(session.isCurrent(null)).toBe(false);
  });
});
