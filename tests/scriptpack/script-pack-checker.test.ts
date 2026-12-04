import { describe, expect, it } from 'vitest';
import { CharacterScript } from '../../src/basic/binding/index.js';
import {
  PackCodes, PackVersion, type PackScriptEntry, type ScriptCheckEnvironment, type ScriptCheckResult,
} from '../../src/pack/index.js';
import { ScriptPackChecker } from '../../src/scriptpack/index.js';
import { TestPack } from '../pack/kit.js';
import { runtimeCharacterBytes } from '../script/support.js';

// The pack bridge's script checker (CharacterPack.md §12.2, CharacterScript.md §14): parse at the `content` level, validate against the
// package environment at the `deep` level, facts for the manifest comparisons, and the mapping the pack applies to the result.

const CODE_EDITOR = '{"interface": "CodeEditor", "members": [{"name": "HighlightLine", "kind": "sub", "parameters": [{"name": "Line", "type": "Long"}]}]}';

const ENTRY = {
  kind: 'script', id: 'main', path: 'scripts/main.charscript', size: 0, sha256: '0'.repeat(64), pointer: '/scripts/0', language: null,
  entries: ['Main'], title: null, hostCharacters: [], hostObjects: [],
} as unknown as PackScriptEntry;

const environment = (...interfaces: string[]): ScriptCheckEnvironment => ({
  characters: [{ id: 'guide', animations: ['Greet', 'Wave'], states: ['Hearing'] }],
  resources: [{ id: 'intro', language: 'en', type: 'text/plain', durationMs: null }],
  interfaceDescriptions: interfaces,
});

function check(source: string | Uint8Array, level: 'content' | 'deep', env?: ScriptCheckEnvironment, checker = new ScriptPackChecker()): ScriptCheckResult {
  const bytes = typeof source === 'string' ? new TextEncoder().encode(source) : source;
  return checker.check({ bytes, text: new TextDecoder().decode(bytes), script: ENTRY, level, environment: level === 'deep' ? env ?? environment() : null });
}

const VALID = `Version 1.0
Dim Guide As Character
Dim Tool As CodeEditor

Public Sub Main(ByVal Count As Long, Optional Name As String = "x")
    Set Guide = LoadCharacter("guide")
    Guide.Play "Wave"
    RaiseEvent Said(LoadResString("intro"))
    Set Tool = HostObject("editor")
    Tool.HighlightLine Count
End Sub

Public Sub Second()
    Dim Host As Character
    Set Host = HostCharacter("helper")
    Host.Play "Anything"
End Sub

Event Said(ByVal Text As String)
`;

describe('ScriptPackChecker', () => {
  it('declares the implemented version or the one it is given', () => {
    expect(new ScriptPackChecker().supportedVersion).toEqual(PackVersion.of(CharacterScript.supportedMajor, CharacterScript.supportedMinor));
    expect(new ScriptPackChecker(PackVersion.of(0, 9)).supportedVersion).toEqual(PackVersion.of(0, 9));
  });

  it('parses at the content level and reports the facts', () => {
    const result = check(VALID, 'content');
    expect(result.diagnostics).toEqual([]); // parsing only: host members are not looked at
    const facts = result.facts!;
    expect(facts.version).toEqual(PackVersion.of(1, 0));
    expect(facts.publicSubs.map((p) => p.name)).toEqual(['Main', 'Second']);
    expect(facts.publicSubs[0]!.parameters).toEqual([
      { name: 'Count', type: 'Long', byRef: false, optional: false, isArray: false },
      { name: 'Name', type: 'String', byRef: true, optional: true, isArray: false },
    ]);
    expect(facts.publicSubs[1]!.parameters).toEqual([]);
    expect(facts.loadCharacterIds).toEqual(['guide']);
    expect(facts.loadResourceIds).toEqual([]);
    expect(facts.loadResStringIds).toEqual(['intro']);
    expect(facts.hostCharacters).toEqual(['helper']);
    expect(facts.hostObjects).toEqual([{ name: 'editor', interface: 'CodeEditor' }]);
  });

  it('reports no facts for a parse error', () => {
    const result = check('Version 1.0\nPublic Sub Main()\n    x = = 1\nEnd Sub\n', 'content');
    expect(result.facts).toBeNull();
    expect(result.diagnostics.map((d) => [d.code, d.severity, d.line])).toEqual([['unexpected-token', 'error', 3]]);
    // The bytes decide the encoding (CS §4.1): invalid UTF-8 is invalid-encoding at the first invalid byte.
    const bytes = new Uint8Array([...new TextEncoder().encode("Version 1.0\n'"), 0xff]);
    expect(check(bytes, 'content').diagnostics.map((d) => [d.code, d.line, d.column])).toEqual([['invalid-encoding', 2, 2]]);
    // A version the parser refuses is a CharacterScript error; the pack maps it to script-invalid.
    const version = check('Version 2.0\nPublic Sub Main()\nEnd Sub\n', 'content');
    expect(version.diagnostics.map((d) => d.code)).toEqual(['unsupported-version']);
    expect(version.facts).toBeNull();
  });

  it('validates against the package environment at the deep level', () => {
    // Without interface descriptions host members are unchecked (a warning, never valid).
    const withoutInterfaces = check(VALID, 'deep');
    expect(withoutInterfaces.diagnostics.map((d) => [d.code, d.severity])).toEqual([['unchecked-member', 'warning']]);
    expect(withoutInterfaces.facts).not.toBeNull();
    // With the description the member is checked and the script is clean.
    expect(check(VALID, 'deep', environment(CODE_EDITOR)).diagnostics).toEqual([]);
    const bad = `Version 1.0
Public Sub Main()
    Dim G As Character
    Set G = LoadCharacter("nobody")
    Set G = LoadCharacter("guide")
    G.Play "Dance"
    RaiseEvent Said(LoadResString("outro"))
End Sub

Event Said(ByVal Text As String)
`;
    const result = check(bad, 'deep', environment(CODE_EDITOR));
    expect(result.diagnostics.map((d) => [d.code, d.line])).toEqual([['character-unresolved', 4], ['unknown-animation', 6], ['resource-unresolved', 7]]);
    for (const d of result.diagnostics) expect(d.severity).toBe('error');
  });

  it('reports an invalid interface description as a host diagnostic', () => {
    const result = check(VALID, 'deep', environment('{"interface": "CodeEditor", "members": [{"name": "X", "kind": "macro"}]}'));
    expect(result.diagnostics.some((d) => d.code === 'interface-invalid' && d.severity === 'error')).toBe(true);
  });

  it('is mapped by the pack (CP §12.2)', () => {
    const p = new TestPack(TestPack.baseManifest(null)).character('guide', runtimeCharacterBytes);
    p.manifest['requires'] = { characterScript: '1.0' };
    p.script('good', 'Version 1.0\nPublic Sub Main()\n    Dim G As Character\n    Set G = LoadCharacter("guide")\n    G.Play "Wave"\nEnd Sub\n');
    p.script('ref', 'Version 1.0\nPublic Sub Main()\n    Dim G As Character\n    Set G = LoadCharacter("robot")\nEnd Sub\n');
    p.script('static', 'Version 1.0\nPublic Sub Main()\n    Dim N As Long\n    N = "text"\nEnd Sub\n');
    p.script('entries', 'Version 1.0\nPublic Sub Start()\nEnd Sub\n');
    const pack = p.openValid();

    const content = pack.validate('content', new ScriptPackChecker());
    expect(content.result).toBe('invalid');
    expect(content.diagnostics.map((d) => [d.code, d.path])).toEqual([['script-entries', 'scripts/entries.charscript']]);

    const deep = pack.validate('deep', new ScriptPackChecker());
    const scripts = deep.diagnostics.filter((d) => d.path.startsWith('scripts/')).map((d) => [d.code, d.path, d.detail] as const)
      .sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    expect(scripts).toEqual([
      ['script-entries', 'scripts/entries.charscript', null], ['script-reference', 'scripts/ref.charscript', 'character-unresolved'],
      ['script-invalid', 'scripts/static.charscript', 'type-mismatch'],
    ]);

    // An older checker (or none) leaves the scripts unchecked: at best valid-unchecked.
    const older = pack.validate('content', new ScriptPackChecker(PackVersion.of(0, 9)));
    expect(older.diagnostics.filter((d) => d.code === PackCodes.scriptUnchecked).length).toBe(4);
    expect(older.result).toBe('valid-unchecked');
  });
});
