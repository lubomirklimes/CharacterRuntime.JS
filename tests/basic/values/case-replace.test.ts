import { describe, expect, it } from 'vitest';
import { Builtins, ScriptValue, UnicodeCaseMapping } from '../../../src/basic/values/index.js';

// UCase$/LCase$ (code-unit tables) and Replace (native split, one-unit pass) against per-scalar reference implementations.

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

const str = (s: string) => ScriptValue.string(s);
const lng = (n: number) => ScriptValue.long(n);

function caseMap(fn: 'uCase' | 'lCase', s: string): ScriptValue {
  return Builtins.evaluate(fn, [str(s)]);
}

/** Reference: the mapping of every scalar, one at a time. */
function referenceCase(s: string, upper: boolean): string {
  return [...s].map((c) => String.fromCodePoint((upper ? UnicodeCaseMapping.toUpper : UnicodeCaseMapping.toLower)(c.codePointAt(0)!))).join('');
}

/** Reference: Replace as a loop of ordinal searches (§11.1); undefined for error 14. */
function referenceReplace(s: string, find: string, replacement: string, start: number, count: number): string | undefined {
  const scalars = [...s];
  if (start > scalars.length) return '';
  const text = scalars.slice(start - 1).join('');
  if (find === '' || count === 0) return text;
  const parts: string[] = [];
  let position = 0, hits = 0;
  while (count === -1 || hits < count) {
    const hit = text.indexOf(find, position);
    if (hit < 0) break;
    parts.push(text.slice(position, hit), replacement);
    position = hit + find.length;
    hits++;
  }
  parts.push(text.slice(position));
  const result = parts.join('');
  return [...result].length > 65536 ? undefined : result;
}

describe('CaseMappingTests', () => {
  it('everyScalar_MapsAsTheSimpleMappingTables', () => {
    // every scalar value, in strings long enough for the table paths, also after an unchanged prefix
    for (const upper of [true, false]) {
      const fn = upper ? 'uCase' : 'lCase';
      for (let from = 0; from <= 0x10ffff; from += 4096) {
        const codes: number[] = [];
        for (let c = from; c < from + 4096 && c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) codes.push(c);
        if (codes.length === 0) continue;
        const s = String.fromCodePoint(...codes);
        const expected = codes.map((c) => String.fromCodePoint(upper ? UnicodeCaseMapping.toUpper(c) : UnicodeCaseMapping.toLower(c))).join('');
        const result = caseMap(fn, s);
        expect(result.stringValue === expected, `${fn} block U+${from.toString(16)}`).toBe(true);
        expect(result.stringLength).toBe(codes.length);
        expect(caseMap(fn, '1'.repeat(3000) + s).stringValue === '1'.repeat(3000) + expected).toBe(true);
      }
    }
  });

  it('randomStrings_MatchTheReference_AndUnchangedStringsAreTheArgument', () => {
    const next = rng(5);
    const pieces = ['a', 'Z', 'é', 'É', 'ß', 'σ', 'Σ', 'ж', 'Ж', '\u{FEFF}', '\u{1F600}', '\u{10428}', '\u{10400}', '\u{1E922}', '\u{20000}', '1', ' '];
    for (let k = 0; k < 200; k++) {
      const n = Math.floor(next() * (k < 150 ? 40 : 3000));
      let s = '';
      for (let i = 0; i < n; i++) s += pieces[Math.floor(next() * pieces.length)];
      for (const upper of [true, false]) {
        const v = str(s);
        const result = Builtins.evaluate(upper ? 'uCase' : 'lCase', [v]);
        expect(result.stringValue).toBe(referenceCase(s, upper));
        expect(result.stringLength).toBe([...s].length);
        if (result.stringValue === s) expect(result).toBe(v);
      }
    }
    expect(caseMap('uCase', '\u{FEFF}abc').stringValue).toBe('\u{FEFF}ABC');           // a leading U+FEFF is kept
    expect(caseMap('lCase', 'ABC\u{1F600}\u{10400}').stringValue).toBe('abc\u{1F600}\u{10428}');
  });
});

describe('ReplaceTests', () => {
  function check(s: string, find: string, replacement: string, start: number, count: number): void {
    const expected = referenceReplace(s, find, replacement, start, count);
    const label = `${JSON.stringify(s.slice(0, 40))}(${s.length}) ${JSON.stringify(find)} ${JSON.stringify(replacement)} ${start} ${count}`;
    let result: ScriptValue | undefined;
    try {
      result = Builtins.evaluate('replace', [str(s), str(find), str(replacement), lng(start), lng(count)]);
    } catch (e) {
      expect(expected, label).toBeUndefined();
      expect((e as { number?: number }).number, label).toBe(14);
      return;
    }
    expect(result.stringValue === expected, label).toBe(true);
    expect(result.stringLength, label).toBe([...expected!].length);
  }

  it('randomTexts_MatchTheOrdinalSearchLoop', () => {
    const next = rng(9);
    const pieces = ['a', 'b', 'é', '\u{1F600}', '\u{1F601}', 'x'];
    const finds = ['a', 'b', 'é', 'x', 'ab', 'aa', '\u{1F600}', '\u{1F600}a', 'q', ''];
    const replacements = ['', 'y', 'a', 'yz', '\u{1F600}', '$&', '$1', 'aaaa'];
    for (let k = 0; k < 300; k++) {
      const n = Math.floor(next() * (k < 200 ? 30 : 5000));
      let s = '';
      for (let i = 0; i < n; i++) s += pieces[Math.floor(next() * (k % 3 === 0 ? 2 : pieces.length))];
      const scalars = [...s].length;
      const find = finds[Math.floor(next() * finds.length)]!;
      const replacement = replacements[Math.floor(next() * replacements.length)]!;
      for (const start of [1, 2, Math.max(1, scalars >> 1), Math.max(1, scalars), scalars + 1]) {
        for (const count of [-1, 0, 1, 2, 7, Math.floor(next() * n), n, n + 1]) check(s, find, replacement, start, count);
      }
    }
  });

  it('longTexts_OneUnitFinds_LimitsAndErrors', () => {
    const x = 'x'.repeat(65536), mixed = 'x'.repeat(32768) + '\u{1F600}'.repeat(32768);
    for (const count of [-1, 1, 2, 4095, 4096, 4097, 32768, 65535, 65536, 65537, 2147483647]) {
      check(x, 'x', 'y', 1, count);
      check(x, 'x', '', 1, count);
      check(x, 'x', '\u{1F600}', 1, count);
      check(mixed, 'x', '\u{1F600}', 2, count);
      check(mixed, '\u{1F600}', 'x', 1, count);
    }
    check(x, 'x', 'xy', 1, -1);                                         // error 14
    check(x.slice(32768), 'x', 'xy', 1, -1);                            // exactly 65,536
    check(x.slice(32767), 'x', 'xy', 1, -1);                            // error 14
    check(x.slice(32767), 'x', 'xy', 1, 32768);                         // exactly 65,536
    check('ab'.repeat(20000), 'b', 'cd', 3, -1);
    check('ab'.repeat(20000), 'b', 'c', 3, 100);
    check('a'.repeat(5000) + 'b', 'b', 'c', 1, -1);                      // few hits: the split path
  });
});
