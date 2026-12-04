// The validation levels (CharacterPack.md §12.1) and the script checker port (§12.2), with a fake checker.
import { describe, expect, it } from 'vitest';
import { PackVersion, type PackValidationLevel, type PackValidationReport } from '../../src/pack/index.js';
import { conformanceInput } from '../helpers/inputs.js';
import { ACS, ACS_GUID, enc, FakeChecker, mp3Ms, sha, TestPack, WAV, type JsonObject } from './kit.js';

const codes = (report: PackValidationReport) => report.diagnostics.map((d) => `${d.code} ${d.path}`);

/** A package with one character and one language-neutral script. */
function withScript(text: string, entries?: string[], configure?: (e: JsonObject) => void, languages = 'en'): TestPack {
  const p = new TestPack(TestPack.baseManifest(languages));
  p.character('robot', ACS, undefined, (e) => (e['guid'] = ACS_GUID));
  p.resource('hello', 'audio/wav', WAV);
  p.script('main', text, { entries, configure });
  return p;
}

describe('levels', () => {
  it('finds the valid package valid at every level with a checker', () => {
    const pack = TestPack.valid().openValid();
    for (const level of ['structure', 'content', 'deep'] as PackValidationLevel[]) {
      const report = pack.validate(level, new FakeChecker());
      expect(report).toEqual({ result: 'valid', diagnostics: [], totalDiagnostics: 0, isTruncated: false });
    }
  });

  it('reads nothing at the structure level', () => {
    const checker = new FakeChecker();
    const pack = TestPack.valid().openValid();
    expect(pack.validate('structure', checker).result).toBe('valid');
    expect(pack.inflatedEntries).toBe(1);
    expect(checker.requests).toHaveLength(0);
    const p = TestPack.minimal();
    p.manifest['characterpack'] = '1.1';
    p.manifest['later'] = 1;
    const newer = p.openValid();
    expect(codes(newer.validate('structure'))).toEqual(['unknown-member /later']);
    expect(newer.validate('structure').result).toBe('valid');
  });

  it('leaves scripts unchecked without a checker', () => {
    const pack = TestPack.valid().openValid();
    const report = pack.validate('content');
    expect(report.result).toBe('valid-unchecked');
    expect(codes(report)).toEqual(['script-unchecked scripts/en/intro.charscript', 'script-unchecked scripts/cs/intro.charscript']);
    expect(report.diagnostics.every((d) => d.severity === 'warning')).toBe(true);
    expect(pack.validate('deep').result).toBe('valid-unchecked');
    expect(TestPack.minimal().openValid().validate('deep').result).toBe('valid');
  });

  it('leaves scripts unchecked with a checker older than requires', () => {
    const p = TestPack.valid();
    p.manifest['requires'] = { characterScript: '1.2' };
    const pack = p.openValid();
    const old = new FakeChecker(PackVersion.of(1, 1));
    const report = pack.validate('content', old);
    expect(report.result).toBe('valid-unchecked');
    expect(old.requests).toHaveLength(0);
    expect(report.diagnostics[0]!.message).toContain('1.1');
    expect(report.diagnostics[0]!.message).toContain('1.2');
    expect(pack.validate('content', new FakeChecker(PackVersion.of(1, 2))).result).toBe('valid');
    expect(pack.validate('content', new FakeChecker(PackVersion.of(2, 0))).result).toBe('valid');
  });

  it('sends content requests with the verified script and no environment', () => {
    const checker = new FakeChecker();
    TestPack.valid().openValid().validate('content', checker);
    expect(checker.requests).toHaveLength(2);
    const en = checker.requests[0]!;
    expect([en.level, en.environment, en.script.language, en.text]).toEqual(['content', null, 'en', TestPack.mainScript]);
    expect(new TextDecoder().decode(en.bytes)).toBe(TestPack.mainScript);
  });

  it('sends deep requests with the package environment', () => {
    const p = TestPack.valid();
    p.script('tool', 'Public Sub Main()\nEnd Sub');
    const checker = new FakeChecker();
    const pack = p.openValid();
    const interfaces = ['{"interface": "IApp", "members": []}'];
    expect(pack.validate('deep', checker, interfaces).result).toBe('valid');
    const cs = checker.requests.find((r) => r.script.language === 'cs')!;
    expect(cs.level).toBe('deep');
    const env = cs.environment!;
    expect(env.interfaceDescriptions).toEqual(interfaces);
    expect(env.characters).toEqual([{ id: 'robot', animations: ['Wave', 'Idle'], states: ['Idling'] }]);
    // A variant with a language sees one variant per resource id, as §9 selects it for that language.
    expect(env.resources).toHaveLength(7);
    expect(env.resources.find((r) => r.id === 'hello')).toEqual({ id: 'hello', language: 'cs', type: 'audio/wav', durationMs: null });
    expect(env.resources.find((r) => r.id === 'speech')!.durationMs).toBe(mp3Ms(20));
    // A language-neutral script sees every variant.
    const neutral = checker.requests.find((r) => r.script.id === 'tool')!.environment!;
    expect(neutral.resources).toHaveLength(8);
    expect(neutral.resources.filter((r) => r.id === 'hello').map((r) => r.language).sort()).toEqual(['cs', 'en']);
    const second = new FakeChecker();
    pack.validate('deep', second);
    expect(second.requests[0]!.environment!.interfaceDescriptions).toEqual([]);
  });

  it('lists only the characters that decoded in the environment', () => {
    const p = withScript('Public Sub Main()\n LoadCharacter("broken")\nEnd Sub');
    p.character('broken', Uint8Array.from([0xc3, 0xab, 0xcd, 0xab, 0]));
    const checker = new FakeChecker();
    const report = p.openValid().validate('deep', checker);
    expect(codes(report)).toEqual(['character-invalid characters/broken.acs', 'script-reference scripts/main.charscript']);
    expect(checker.requests[0]!.environment!.characters.map((c) => c.id)).toEqual(['robot']);
  });
});

describe('characters', () => {
  it('decodes every animation at the deep level', () => {
    const p = TestPack.minimal();
    p.character('legacy', conformanceInput('acs15-plain131'));
    p.character('damaged', conformanceInput('acs15-damaged131'));
    const pack = p.openValid();
    expect(pack.validate('content').result).toBe('valid');
    const report = pack.validate('deep');
    expect(codes(report)).toEqual(['character-invalid characters/damaged.acs']);
    expect(report.diagnostics[0]!.detail).toMatch(/^legacy-/);
    // Opening the damaged character for playback still works; only validation refuses it.
    expect(pack.openCharacter('damaged').succeeded).toBe(true);
  });

  it('reports animations whose images cannot be prepared at the deep level only', () => {
    // An image record whose dimensions exceed the decode policy: the header is fine, the animation is not.
    const p = TestPack.minimal();
    const acs = ACS.slice();
    p.character('bad-image', corruptFirstImage(acs));
    const pack = p.openValid();
    expect(pack.validate('content').result).toBe('valid');
    const deep = pack.validate('deep');
    expect(codes(deep)).toEqual(['character-invalid characters/bad-image.acs']);
  });

  it('checks character headers at the content level', () => {
    const p = TestPack.minimal();
    p.character('text', enc('hello'));
    p.character('cut', ACS.subarray(0, 200));
    p.character('other', ACS, 'characters/other.acs', (e) => (e['guid'] = 'a5b2c3d4-0000-4000-8000-00000000600b'));
    p.character('cfb', conformanceInput('acs15-plain131').subarray(0, 1024));
    const report = p.openValid().validate('content');
    expect(codes(report)).toEqual(['character-invalid characters/text.acs', 'character-invalid characters/cut.acs', 'character-mismatch characters/other.acs',
      'character-invalid characters/cfb.acs']);
    expect(report.diagnostics[0]!.detail).toBe('signature');
    expect(report.diagnostics[1]!.detail).toBeTruthy();
    expect(report.diagnostics[3]!.detail).toBeTruthy();
  });
});

/** The ACS of the kit with its first image record's width set to 0 (an image the reader refuses when it is decoded). */
function corruptFirstImage(acs: Uint8Array): Uint8Array {
  const view = new DataView(acs.buffer, acs.byteOffset);
  const imageIndex = view.getUint32(4 + 2 * 8, true);
  const firstImage = view.getUint32(imageIndex + 4, true);
  // Image record: unknown byte, width (u16), height (u16), …
  view.setUint16(firstImage + 1, 0, true);
  return acs;
}

describe('mapping of checker results', () => {
  it('maps script errors to script-invalid with their code', () => {
    const report = withScript('Public Sub Main()\nError syntax-error\nEnd Sub').openValid().validate('content', new FakeChecker());
    expect(report.diagnostics).toHaveLength(1);
    const d = report.diagnostics[0]!;
    expect([d.code, d.path, d.detail, d.line, d.column, d.severity]).toEqual(['script-invalid', 'scripts/main.charscript', 'syntax-error', 2, 1, 'error']);
    expect(report.result).toBe('invalid');
  });

  it('maps unresolved ids to script-reference', () => {
    const pack = withScript('Public Sub Main()\n  LoadCharacter("ghost")\n  LoadResString("nothing")\n  LoadResource("hello")\nEnd Sub').openValid();
    expect(pack.validate('content', new FakeChecker()).result).toBe('valid');
    const report = pack.validate('deep', new FakeChecker());
    expect(codes(report)).toEqual(['script-reference scripts/main.charscript', 'script-reference scripts/main.charscript']);
    expect(report.diagnostics.map((d) => d.detail)).toEqual(['character-unresolved', 'resource-unresolved']);
    expect([report.diagnostics[0]!.line, report.diagnostics[0]!.column]).toEqual([2, 1]);
  });

  it('passes script warnings through', () => {
    const report = withScript('Public Sub Main()\nWarning unused-variable\nEnd Sub').openValid().validate('content', new FakeChecker());
    expect(report.result).toBe('valid');
    const d = report.diagnostics[0]!;
    expect([d.code, d.severity, d.detail, d.line]).toEqual(['unused-variable', 'warning', 'unused-variable', 2]);
  });

  it.each(['Warning unchecked-name', 'Warning unchecked-member'])('makes the result valid-unchecked for %s', (line) => {
    expect(withScript(`Public Sub Main()\n${line}\nEnd Sub`).openValid().validate('content', new FakeChecker()).result).toBe('valid-unchecked');
  });

  it('leaves host members without interfaces unchecked', () => {
    const declare = (e: JsonObject) => (e['hostObjects'] = [{ name: 'App', interface: 'IApp' }]);
    const pack = withScript('Public Sub Main()\n  Set a = HostObject("App", IApp)\nEnd Sub', undefined, declare).openValid();
    expect(pack.validate('deep', new FakeChecker()).result).toBe('valid-unchecked');
    expect(pack.validate('deep', new FakeChecker(), ['{"interface": "IApp"}']).result).toBe('valid');
    const bad = withScript('Public Sub Main()\n  Set a = HostObject("App", IApp)\nError x\nEnd Sub', undefined, declare).openValid();
    expect(bad.validate('deep', new FakeChecker()).result).toBe('invalid');
  });

  it.each([['1.0', '1.0', false], ['1.0', '1.2', false], ['1.2', '1.2', false], ['1.3', '1.2', true], ['2.0', '2.1', false], ['0.9', '1.0', true],
    ['2.0', '1.9', true], [null, '1.0', false]])('compares the script version %s with requires %s', (version, requires, error) => {
    const p = withScript((version !== null ? `Version ${version}\n` : '') + 'Public Sub Main()\nEnd Sub');
    p.manifest['requires'] = { characterScript: requires };
    const report = p.openValid().validate('content', new FakeChecker(PackVersion.of(9, 9)));
    expect(codes(report)).toEqual(error ? ['script-version scripts/main.charscript'] : []);
  });

  it('requires the public subs to be the declared entries', () => {
    const check = (text: string, entries: string[]) => codes(withScript(text, entries).openValid().validate('content', new FakeChecker()));
    expect(check('Public Sub main()\nEnd Sub\nPublic Sub Other(ByVal A As Long)\nEnd Sub', ['Main', 'OTHER'])).toEqual([]);
    expect(check('Public Sub Main()\nEnd Sub', ['Main', 'Other'])).toEqual(['script-entries scripts/main.charscript']);
    expect(check('Public Sub Main()\nEnd Sub\nPublic Sub Extra()\nEnd Sub', ['Main'])).toEqual(['script-entries scripts/main.charscript']);
    expect(check('Sub Main()\nEnd Sub', ['Main'])).toEqual(['script-entries scripts/main.charscript']);
    expect(check('NoFacts\nError syntax-error', ['Main'])).toEqual(['script-invalid scripts/main.charscript']);
  });

  it('compares host requirements at the deep level', () => {
    const uses = 'Public Sub Main()\n  HostCharacter("Merlin")\n  HostObject("App", IApp)\nEnd Sub';
    const both = (e: JsonObject) => Object.assign(e, { hostCharacters: ['Merlin'], hostObjects: [{ name: 'App', interface: 'iapp' }] });
    const check = (text: string, declare: (e: JsonObject) => void, level: PackValidationLevel = 'deep') =>
      codes(withScript(text, undefined, declare).openValid().validate(level, new FakeChecker(), ['{"interface": "IApp"}', '{"interface": "IOther"}']));
    const requirements = 'script-requirements scripts/main.charscript';
    expect(check(uses, both)).toEqual([]);
    expect(check(uses, () => {}, 'content')).toEqual([]);
    expect(check(uses, () => {})).toEqual([requirements, requirements]);
    expect(check(uses, (e) => { both(e); e['hostCharacters'] = ['merlin']; })).toEqual([requirements]);
    expect(check(uses, (e) => { both(e); e['hostObjects'] = [{ name: 'App', interface: 'IOther' }]; })).toEqual([requirements]);
    expect(check('Public Sub Main()\n  HostObject("App", IApp)\nEnd Sub', both)).toEqual([requirements]);
  });

  it('requires the same parameters in every variant', () => {
    const check = (en: string, cs: string) => {
      const p = new TestPack(TestPack.baseManifest('en,cs'));
      p.character('robot', ACS);
      p.script('s', en, { language: 'en', entries: ['Main', 'Other'] });
      p.script('s', cs, { language: 'cs', entries: ['Main', 'Other'] });
      const pack = p.openValid();
      expect(codes(pack.validate('content', new FakeChecker())).some((c) => c.startsWith('script-variant'))).toBe(false);
      return codes(pack.validate('deep', new FakeChecker()));
    };
    const other = '\nPublic Sub Other()\nEnd Sub';
    expect(check('Public Sub Main(ByVal A As Long, Optional B As String)' + other, 'Public Sub MAIN(ByVal a As LONG, Optional b As string)' + other)).toEqual([]);
    for (const cs of ['Public Sub Main(ByVal A As Integer, Optional B As String)', 'Public Sub Main(ByRef A As Long, Optional B As String)',
      'Public Sub Main(ByVal A As Long, B As String)', 'Public Sub Main(ByVal A As Long)', 'Public Sub Main(ByVal A() As Long, Optional B As String)',
      'Public Sub Main(ByVal X As Long, Optional B As String)'])
      expect(check('Public Sub Main(ByVal A As Long, Optional B As String)' + other, cs + other)).toEqual(['script-variant-mismatch scripts/cs/s.charscript']);
    expect(check('Public Sub Main(ByVal A As Long)' + other, 'Public Sub Main()' + other)).toHaveLength(1);
  });

  it('reports a variant mismatch as a warning', () => {
    const p = new TestPack(TestPack.baseManifest('en,cs'));
    p.character('robot', ACS);
    p.script('s', 'Public Sub Main(ByVal A As Long)', { language: 'en' });
    p.script('s', 'Public Sub Main()', { language: 'cs' });
    const report = p.openValid().validate('deep', new FakeChecker());
    expect(report.result).toBe('valid');
    expect(report.diagnostics.map((d) => d.severity)).toEqual(['warning']);
  });

  it('does not check scripts that fail to read', () => {
    const p = withScript('Public Sub Main()\nEnd Sub');
    (p.manifest['scripts'] as JsonObject[])[0]!['sha256'] = sha(Uint8Array.from([0]));
    const checker = new FakeChecker();
    expect(codes(p.openValid().validate('deep', checker))).toEqual(['integrity scripts/main.charscript']);
    expect(checker.requests).toHaveLength(0);
  });
});

describe('the report', () => {
  it('lists at most 1,000 diagnostics with the total', () => {
    const p = TestPack.minimal();
    for (let i = 0; i < 1200; i++) p.file(`stray/${i}.txt`, new Uint8Array(0), false);
    const result = p.open();
    expect(result.succeeded).toBe(false);
    expect(result.diagnostics).toHaveLength(1200);
    const report = result.validate('content');
    expect(report.result).toBe('invalid');
    expect(report.diagnostics).toHaveLength(1000);
    expect(report.totalDiagnostics).toBe(1200);
    expect(report.isTruncated).toBe(true);
    expect(report.diagnostics[0]!.path).toBe('stray/0.txt');
  });

  it('counts the diagnostics beyond the listed ones in the result', () => {
    const p = TestPack.minimal();
    p.manifest['characterpack'] = '1.1';
    for (let i = 0; i < 1000; i++) p.manifest[`m${i}`] = i;
    (p.manifest['characters'] as JsonObject[])[0]!['size'] = 1;
    const report = p.open().validate('structure');
    expect(report.result).toBe('invalid');
    expect(report.diagnostics.every((d) => d.code === 'unknown-member')).toBe(true);
    expect(report.totalDiagnostics).toBe(1001);
  });
});
