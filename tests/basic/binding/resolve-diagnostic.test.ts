import { describe, expect, it } from 'vitest';
import { CharacterScript, ScriptInterfaceDescription, type ScriptEnvironment } from '../../../src/basic/binding/index.js';
import { parseScript } from '../../../src/basic/syntax/index.js';
import { ScriptScalarType, ScriptValue } from '../../../src/basic/values/script-value.js';
import { codeEditor, codes, diagnostics, exampleEnvironment } from './support.js';

/** Resolution against an environment (CharacterScript.md §16.3 resolve codes) and interface descriptions (host codes). */
const owl = 'Dim Owl As Character\n';
const editor = 'Dim WithEvents Editor As CodeEditor\n';

const cases: [string, string][] = [
  ['character-unresolved', owl + 'Public Sub Main()\nSet Owl = LoadCharacter("nobody")\nEnd Sub'],
  ['unknown-animation', owl + 'Public Sub Main()\nSet Owl = LoadCharacter("owl")\nOwl.Play "Dacne"\nEnd Sub'],
  ['unknown-animation', owl + 'Const A As String = "Da"\nPublic Sub Main()\nSet Owl = LoadCharacter("owl")\nOwl.Play A & "cne"\nEnd Sub'],
  ['unknown-animation', 'Public Sub Main()\nDim C(2) As Character\nSet C(1) = LoadCharacter("owl")\nWith C(1)\n.Play "Nope"\nEnd With\nEnd Sub'],
  ['unknown-state', owl + 'Public Sub Main()\nSet Owl = LoadCharacter("owl")\nOwl.PlayState "Flying"\nEnd Sub'],
  ['resource-unresolved', 'Public Sub Main()\nDim R As Resource\nSet R = LoadResource("missing")\nEnd Sub'],
  ['resource-unresolved', 'Public Sub Main()\nDim S As String\nS = LoadResString("missing")\nEnd Sub'],
  ['resource-type', 'Public Sub Main()\nDim S As String\nS = LoadResString("intro-audio")\nEnd Sub'],
  ['resource-type', owl + 'Public Sub Main()\nDim R As Resource\nSet R = LoadResource("welcome-text")\nOwl.Speak "Hi", Audio:=R\nEnd Sub'],
  ['host-object-missing', editor + 'Public Sub Main()\nSet Editor = HostObject("terminal")\nEnd Sub'],
  ['host-object-missing', owl + 'Public Sub Main()\nSet Owl = HostCharacter("narrator")\nEnd Sub'],
  ['type-mismatch', editor + 'Public Sub Main()\nDim N As Long\nWait For Editor.RunFinished(N)\nEnd Sub'],
  ['unknown-member', editor + 'Public Sub Main()\nEditor.Compile\nEnd Sub'],
  ['unknown-member', editor + 'Private Sub Editor_Saved()\nEnd Sub'],
  ['read-only', editor + 'Public Sub Main()\nEditor.CurrentLine = 3\nEnd Sub'],
  ['handler-signature', editor + 'Private Sub Editor_LineChanged(ByVal Line As Integer)\nEnd Sub'],
  ['handler-signature', editor + 'Private Sub Editor_LineChanged(Line As Long)\nEnd Sub'],
  ['type-mismatch', editor + 'Public Sub Main()\nEditor.HighlightLine "one"\nEnd Sub'],
  ['missing-argument', editor + 'Public Sub Main()\nEditor.ShowHint\nEnd Sub'],
];

describe('resolve diagnostics', () => {
  for (const [code, script] of cases) {
    it(`${code}: ${script.replace(/\n/g, ' / ').slice(0, 90)}`, () => expect(codes(script, exampleEnvironment())).toContain(code));
  }

  it('gives resolve codes the resolve category', () => {
    const all = diagnostics(owl + 'Public Sub Main()\nSet Owl = LoadCharacter("nobody")\nEnd Sub', exampleEnvironment());
    expect(all).toHaveLength(1);
    expect(all[0].category).toBe('resolve');
    expect([all[0].span.startLine, all[0].span.startColumn]).toEqual([4, 25]);
  });

  it('reports invalid and unplayable names', () => {
    const e = exampleEnvironment();
    const env: ScriptEnvironment = {
      ...e,
      characters: [
        { id: 'owl', animations: ['Wave', 'Fly'], states: ['Idling', 'Hiding'], unavailableAnimations: ['Fly'], unusableStates: ['Hiding'] },
        { id: 'broken', animations: [], states: [], isInvalid: true },
      ],
    };
    expect(codes(owl + 'Public Sub Main()\nSet Owl = LoadCharacter("broken")\nEnd Sub', env)).toContain('character-invalid');
    expect(codes(owl + 'Public Sub Main()\nSet Owl = LoadCharacter("owl")\nOwl.Play "fly"\nEnd Sub', env)).toContain('unavailable-animation');
    expect(codes(owl + 'Public Sub Main()\nSet Owl = LoadCharacter("owl")\nOwl.PlayState "Hiding"\nEnd Sub', env)).toContain('state-unusable');
    expect(codes(owl + 'Public Sub Main()\nSet Owl = LoadCharacter("owl")\nOwl.Play "WAVE"\nEnd Sub', env)).toEqual([]);
  });

  it('reports an interface mismatch', () => {
    const other = ScriptInterfaceDescription.fromJson('{ "interface": "Terminal", "members": [], "events": [] }').description!;
    const env: ScriptEnvironment = { interfaces: [codeEditor(), other], hostObjects: [{ name: 'editor', interface: 'Terminal' }] };
    expect(codes(editor + 'Public Sub Main()\nSet Editor = HostObject("editor")\nEnd Sub', env)).toContain('interface-mismatch');
  });

  it('reports computed names as unchecked warnings', () => {
    const all = diagnostics(owl + 'Public Sub Main()\nDim N As String\nN = "Wave"\nSet Owl = LoadCharacter("owl")\nOwl.Play N\nEnd Sub', exampleEnvironment());
    expect(all.map((d) => [d.code, d.severity])).toEqual([['unchecked-name', 'warning']]);
  });

  for (const body of [
    'Sub Pick(C As Character)\nC.Play "Nope"\nEnd Sub\nPublic Sub Main()\nSet Owl = LoadCharacter("owl")\nPick Owl\nEnd Sub',
    'Public Sub Main()\nSet Owl = HostCharacter("guide")\nOwl.Play "Nope"\nEnd Sub',
    'Public Sub Main()\nIf Rnd < 0.5 Then Set Owl = LoadCharacter("owl") Else Set Owl = HostCharacter("guide")\nOwl.Play "Nope"\nEnd Sub',
  ]) {
    it(`checks names only when the character is known: ${body.replace(/\n/g, ' / ').slice(0, 70)}`, () => {
      expect(codes(owl + body, exampleEnvironment())).toEqual([]);
    });
  }

  it('reports a missing animation only when every candidate lacks it', () => {
    const env: ScriptEnvironment = { characters: [{ id: 'owl', animations: ['Wave'], states: [] }, { id: 'fox', animations: ['Jump'], states: [] }] };
    const pick = 'If Rnd < 0.5 Then Set Owl = LoadCharacter("owl") Else Set Owl = LoadCharacter("fox")\n';
    expect(codes(owl + 'Public Sub Main()\n' + pick + 'Owl.Play "Wave"\nEnd Sub', env)).toEqual([]);
    expect(codes(owl + 'Public Sub Main()\n' + pick + 'Owl.Play "Sit"\nEnd Sub', env)).toContain('unknown-animation');
  });

  it('resolves nothing without the environment member', () => {
    expect(codes(owl + 'Public Sub Main()\nSet Owl = LoadCharacter("nobody")\nOwl.Play "Nope"\nDim S As String\nS = LoadResString("x")\nSet Owl = HostCharacter("x")\nEnd Sub', {})).toEqual([]);
  });

  it('never accepts unchecked host members as valid', () => {
    const tree = parseScript('Version 1.0\n' + editor + 'Public Sub Main()\nSet Editor = HostObject("editor")\nEditor.HighlightLine 1\nEnd Sub\n').tree!;
    expect(CharacterScript.validate(tree).map((d) => d.code)).toEqual(['unchecked-member']);
    expect(CharacterScript.bind(tree).program.isExecutable).toBe(false);
    expect(CharacterScript.bind(tree, exampleEnvironment()).program.isExecutable).toBe(true);
  });

  for (const json of [
    '{ "interface": "X", "members": [ { "name": "M", "kind": "sub", "parameters": [ { "name": "A", "type": "Long", "byRef": true } ] } ], "events": [] }',
    '{ "interface": "X", "members": [ { "name": "M", "kind": "sub", "parameters": [ { "name": "A", "type": "Character" } ] } ], "events": [] }',
    '{ "interface": "X", "members": [ { "name": "M", "kind": "sub", "parameters": [] }, { "name": "m", "kind": "sub", "parameters": [] } ], "events": [] }',
    '{ "interface": "X", "members": [], "events": [], "extra": 1 }',
    '{ "interface": "X", "members": [ { "name": "P", "kind": "property", "type": "Long", "access": "write" } ], "events": [] }',
    'not json',
    '{ "interface": "X", "interface": "Y", "members": [], "events": [] }',
    '{ "interface": "X", "members": [ { "name": "M", "kind": "sub", "kind": "function", "returns": "Long", "parameters": [] } ], "events": [] }',
    '{ "interface": "X", "members": [], "events": [], }',
    '{ "interface": "X\\ud800", "members": [], "events": [] }',
    '{ "interface": "Long", "members": [], "events": [] }',
    '{ "interface": "X", "members": [ { "name": "M", "kind": "sub", "parameters": [ { "name": "A", "type": "Byte", "default": 256 } ] } ] }',
    '[' .repeat(100) + ']'.repeat(100),
  ]) {
    it(`refuses the interface description ${json.slice(0, 70)}`, () => {
      const result = ScriptInterfaceDescription.fromJson(json);
      expect(result.description).toBeUndefined();
      expect(result.diagnostics.length).toBeGreaterThan(0);
      for (const d of result.diagnostics) expect([d.code, d.category]).toEqual(['interface-invalid', 'host']);
    });
  }

  it('refuses an interface with seventeen parameters', () => {
    const parameters = [...Array(17).keys()].map((i) => `{ "name": "P${i + 1}", "type": "Long" }`).join(', ');
    const result = ScriptInterfaceDescription.fromJson(`{ "interface": "X", "members": [ { "name": "M", "kind": "sub", "parameters": [ ${parameters} ] } ], "events": [] }`);
    expect(result.description).toBeUndefined();
    expect(result.diagnostics.map((d) => d.code)).toContain('interface-invalid');
  });

  it('reads the CodeEditor description of §10.2', () => {
    const d = codeEditor();
    expect(d.name).toBe('CodeEditor');
    expect(d.member('showhint')!.isOptional).toBe(true);
    const seconds = d.member('ShowHint')!.parameters[1];
    expect(seconds.type).toBe(ScriptScalarType.integer);
    expect(seconds.defaultValue!.equals(ScriptValue.integer(5))).toBe(true);
    expect(d.member('ReadOnly')!.isWritable).toBe(true);
    expect(d.event('linechanged')!.parameters[0].type).toBe(ScriptScalarType.long);
  });

  it('creates descriptions in code and validates them', () => {
    expect(ScriptInterfaceDescription.create('Gadget', [{ name: 'Go', kind: 'sub', parameters: [] }], []).description).toBeDefined();
    expect(ScriptInterfaceDescription.create('Character', [], []).description).toBeUndefined();
    expect(ScriptInterfaceDescription.create('G', [{ name: 'P', kind: 'property', parameters: [] }], []).diagnostics.map((d) => d.code)).toEqual(['interface-invalid']);
  });
});
