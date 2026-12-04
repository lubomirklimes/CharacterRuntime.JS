import { describe, expect, it } from 'vitest';
import { BoundAssignment, BoundLiteral, CharacterScript } from '../../../src/basic/binding/index.js';
import { parseScript } from '../../../src/basic/syntax/index.js';

/** Long dependency chains in the binder (constants, records, calls, Set sources) must never exhaust the native stack. */
const n = 5_000;
const lines = (make: (i: number) => string, count = n): string => Array.from({ length: count }, (_, i) => make(i)).join('\n');

function validate(source: string, limits?: Parameters<typeof parseScript>[1]): string[] {
  const parsed = parseScript('Version 1.0\n' + source + '\n', limits);
  expect(parsed.tree).toBeDefined();
  return CharacterScript.validate(parsed.tree!, { characters: [{ id: 'owl', animations: ['Wave'], states: [] }] }).map((d) => d.code);
}

describe('hostile binder input', () => {
  it('a chain of constants each using the next', () => {
    const source = lines((i) => `Const C${i} As Long = C${i + 1} + 1`) + `\nConst C${n} As Long = 0\nPublic Sub Main()\nDim X As Long\nX = C0\nEnd Sub`;
    const parsed = parseScript('Version 1.0\n' + source + '\n');
    const bound = CharacterScript.bind(parsed.tree!);
    expect(bound.diagnostics.map(String)).toEqual([]);
    const value = (bound.program.entry('Main')!.body!.statements[0] as BoundAssignment).value as BoundLiteral;
    expect(value.value.longValue).toBe(n);
  });

  it('a cycle of constants', () => {
    const source = lines((i) => `Const C${i} As Long = C${(i + 1) % n} + 1`);
    expect(validate(source)).toContain('constant-error');
  });

  it('a chain of constants inside a procedure', () => {
    const source = 'Public Sub Main()\n' + lines((i) => `Const C${i} As Long = C${i + 1} + 1`) + `\nConst C${n} As Long = 0\nDim X As Long\nX = C0\nEnd Sub`;
    expect(validate(source, { maxStatements: 20_000 })).toEqual([]);
  });

  it('a chain of nested records', () => {
    const source = lines((i) => `Type T${i}\nF As T${i + 1}\nEnd Type`, 3_000) + '\nType T3000\nX As Long\nEnd Type';
    expect(new Set(validate(source))).toEqual(new Set(['limit-exceeded']));
  });

  it('a cycle of records', () => {
    const source = lines((i) => `Type T${i}\nF As T${(i + 1) % 3_000}\nEnd Type`, 3_000);
    const codes = validate(source);
    expect(codes.filter((c) => c === 'recursive-type').length).toBeGreaterThan(0);
  });

  it('a chain of procedures calling each other', () => {
    const source = 'Dim G As Long\n' + lines((i) => `Sub P${i}(X As Long)\nP${i + 1} X\nEnd Sub`, 2_000) + '\nSub P2000(X As Long)\nX = 1\nG = 2\nEnd Sub';
    const parsed = parseScript('Version 1.0\n' + source + '\n', { maxProcedures: 1_000 });
    const program = CharacterScript.bind(parsed.tree!).program;
    expect(program.procedures[0].mayWriteParameter).toEqual([true]);
    expect([...program.procedures[0].mayWriteGlobals].map((v) => v.name)).toEqual(['G']);
  });

  it('a chain of Set sources checked against the characters', () => {
    const count = 3_000;
    const source = 'Public Sub Main()\n' + lines((i) => `Dim C${i} As Character`, count) + '\n' + lines((i) => `Set C${i} = C${i + 1}`, count - 1)
      + `\nSet C${count - 1} = LoadCharacter("owl")\nC0.Play "Nope"\nEnd Sub`;
    expect(validate(source, { maxStatements: 20_000 })).toContain('unknown-animation');
  });
});
