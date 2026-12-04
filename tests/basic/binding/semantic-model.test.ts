// The semantic model of CharacterScript.md §16.7 on the public API (the conformance group S17 covers the canonical results): a model
// belongs to its tree, signatures, members of undescribed interfaces, immutability, and the analysis time of a large document.
import { describe, expect, it } from 'vitest';
import { CharacterScript, ScriptSemanticModel, type ScriptEnvironment } from '../../../src/basic/binding/index.js';

function analyze(text: string, environment?: ScriptEnvironment): ScriptSemanticModel {
  const parsed = CharacterScript.parse(text);
  expect(parsed.tree).toBeDefined();
  return CharacterScript.analyze(parsed.tree!, environment);
}

function at(model: ScriptSemanticModel, marker: string, delta = 0): number {
  const i = model.tree.text.indexOf(marker);
  expect(i, marker).toBeGreaterThanOrEqual(0);
  return i + delta;
}

const SAMPLE = `Version 1.0
Dim Owl As Character
Dim Count As Long
Public Sub Main()
    Dim Local1 As String
    Set Owl = LoadCharacter("owl")
    count = Twice(3)
    Owl.Speak Mid$("abc", 2), Balloon:=True
End Sub
Private Function Twice(ByVal V As Long) As Long
    Twice = V * 2
End Function
`;

describe('the semantic model (§16.7)', () => {
  it('belongs to its tree: an edited text needs a new model, the old one still describes its snapshot', () => {
    const first = analyze(SAMPLE);
    const second = analyze(SAMPLE.replace('Dim Count As Long', 'Dim Total As Long'));
    expect(first.symbols.some((s) => s.name === 'Count')).toBe(true);
    expect(second.symbols.some((s) => s.name === 'Count')).toBe(false);
    expect(first.symbolAt(at(first, 'count = '))!.name).toBe('Count');
    expect(second.symbolAt(at(second, 'count = '))).toBeNull();
    expect(first.isComplete && second.isComplete).toBe(true);
    expect(second.diagnostics.some((d) => d.code === 'unknown-name')).toBe(true);
    expect(first.diagnostics).toEqual(CharacterScript.validate(first.tree));
    // validation and analysis share the binder and give the same diagnostics
    expect(second.diagnostics.map((d) => d.code)).toEqual(CharacterScript.validate(second.tree).map((d) => d.code));
  });

  it('is immutable and answers repeated queries identically', () => {
    const model = analyze(SAMPLE);
    expect(Object.isFrozen(model.symbols)).toBe(true);
    const twice = model.symbols.find((s) => s.name === 'Twice')!;
    expect(Object.isFrozen(twice)).toBe(true);
    expect(Object.isFrozen(twice.parameters)).toBe(true);
    expect(() => { (twice as { name: string }).name = 'Other'; }).toThrow();
    const offsets = Array.from({ length: model.tree.text.length }, (_, i) => i);
    const once = offsets.map((o) => model.symbolAt(o)?.name ?? null);
    const again = offsets.map((o) => model.symbolAt(o)?.name ?? null);
    expect(again).toEqual(once);
  });

  it('finds the innermost call for signatures; named arguments count as arguments', () => {
    const model = analyze(SAMPLE);
    const inner = model.signatureAt(at(model, '"abc"'))!;
    expect([inner.callee.name, inner.callee.kind, inner.argument]).toEqual(['Mid$', 'builtin-function', 0]);
    expect(model.signatureAt(at(model, '2)'))!.argument).toBe(1);
    const named = model.signatureAt(at(model, 'Balloon:='))!;
    expect([named.callee.name, named.callee.container, named.argument]).toEqual(['Speak', 'Character', 1]);
    expect(model.symbolAt(at(model, 'Twice(3)'))!.signature).toBe('Function Twice(ByVal V As Long) As Long');
    expect(model.signatureAt(at(model, 'Owl.Speak', 5))).toBeNull(); // on the callee, not in its argument list
    expect(model.signatureAt(at(model, 'Dim Local1'))).toBeNull();
  });

  it('gives no member list for an undescribed interface, and type names ignore case', () => {
    const model = analyze('Version 1.0\nDim Ed As Editor\nPublic Sub Main()\nEnd Sub\n');
    expect(model.members('Editor')).toBeNull();
    expect(model.members('character')!.length).toBe(25);
    expect(model.members('ERR')!.map((m) => m.name)).toEqual(['Number', 'Description', 'Source', 'Clear', 'Raise']);
    expect(model.members('Unknown')).toBeNull();
    expect(model.symbols.find((s) => s.name === 'Ed')!.type).toBe('Editor');
  });

  it('answers scope and visibility queries with line and column positions', () => {
    const model = analyze(SAMPLE.replace(/\n/g, '\r\n'));
    expect(model.scopeAt(model.offsetOf(5, 5))!.name).toBe('Main');
    expect(model.scopeAt(model.offsetOf(3, 1))).toBeNull();
    expect(model.visibleAt(model.offsetOf(5, 5)).map((s) => s.name)).toEqual(['Local1', 'Owl', 'Count', 'Main', 'Twice']);
    expect(model.symbolAt(model.offsetOf(7, 5))!.name).toBe('Count');
    expect(ScriptSemanticModel.builtins.length).toBe(62);
  });

  it('analyses a document of about 6,900 lines quickly and reuses it for queries', () => {
    let text = 'Version 1.0\nDim Total As Long\n';
    for (let p = 0; p < 300; p++) {
      text += `Private Sub P${p}(ByVal N As Long)\n    Dim I As Long\n    Dim S As String\n`;
      for (let k = 0; k < 6; k++) text += `    For I = 1 To N\n        Total = Total + I * ${k}\n    Next\n`;
      text += '    S = CStr(Total)\nEnd Sub\n';
    }
    const parsed = CharacterScript.parse(text);
    expect(parsed.success).toBe(true);
    CharacterScript.analyze(parsed.tree!); // warm up
    let started = performance.now();
    const model = CharacterScript.analyze(parsed.tree!);
    const analysis = performance.now() - started;
    started = performance.now();
    let found = 0;
    for (let i = 0; i < 1000; i++) {
      const offset = Math.floor((text.length * i) / 1000);
      found += model.visibleAt(offset).length + (model.symbolAt(offset) === null ? 0 : 1);
    }
    const queries = performance.now() - started;
    const lines = text.split('\n').length;
    console.log(`semantic model: ${lines} lines, analyze ${analysis.toFixed(1)} ms, 1,000 visible+symbol queries ${queries.toFixed(1)} ms`);
    expect(lines).toBeGreaterThan(6800);
    expect(found).toBeGreaterThan(0);
    expect(analysis).toBeLessThan(2000);
    expect(queries).toBeLessThan(2000);
  });
});
