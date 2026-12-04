import { describe, expect, it } from 'vitest';
import { ScalarText, ScriptScalarType, ScriptValue, isWellFormedText } from '../../../src/basic/values/index.js';
import { Tx as T, error } from './value-test-kit.js';

// Strings as sequences of Unicode scalar values on top of UTF-16 (CharacterScript.md §6.1, §6.5, §11.1).

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** Reference: compare arrays of code points. */
function referenceCompare(a: string, b: string): number {
  const x = [...a].map((c) => c.codePointAt(0)!), y = [...b].map((c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

describe('scalar text', () => {
  it('well-formedness: unpaired surrogates are rejected', () => {
    expect(isWellFormedText('')).toBe(true);
    expect(isWellFormedText('a\u{1F600}b')).toBe(true);
    expect(isWellFormedText('\uD83D')).toBe(false);
    expect(isWellFormedText('\uDE00')).toBe(false);
    expect(isWellFormedText('\uDE00\uD83D')).toBe(false);
    expect(isWellFormedText('\uD83D😀')).toBe(false);
    expect(isWellFormedText('￿퟿')).toBe(true);
    expect(() => ScriptValue.string('x\uD800')).toThrow(RangeError);
    expect(ScriptValue.defaultValue(ScriptScalarType.string).stringValue).toBe('');
  });

  it('lengths, substrings and offsets count scalars', () => {
    const s = 'a\u{1F600}b\u{10FFFF}';
    expect(ScalarText.length(s)).toBe(4);
    expect(ScalarText.scalars(s)).toEqual([0x61, 0x1f600, 0x62, 0x10ffff]);
    expect(ScalarText.fromScalars([0x61, 0x1f600, 0xd800, 0x110000, 0x62])).toBe('a\u{1F600}b');
    expect(ScalarText.substring(s, 1, 2)).toBe('\u{1F600}b');
    expect(ScalarText.substring(s, 3, 9)).toBe('\u{10FFFF}');
    expect(ScalarText.substring(s, 9, 9)).toBe('');
    expect(ScalarText.offset(s, 2)).toBe(3);
    expect(ScalarText.scalarIndex(s, 3)).toBe(2);
    const many = '\u{1F600}'.repeat(70000);
    expect(ScalarText.fromScalars(ScalarText.scalars(many))).toBe(many);
  });

  it('comparison is by scalar value, also across U+FFFF and on random strings', () => {
    expect(ScalarText.compare('\u{10000}', '￿')).toBe(1);
    expect(ScalarText.compare('￿', '\u{10000}')).toBe(-1);
    expect(ScalarText.compare('', '\u{1F600}')).toBe(-1);
    expect(ScalarText.compare('abc', 'abc')).toBe(0);
    expect(ScalarText.compare('ab', 'abc')).toBe(-1);
    expect(ScalarText.compare('abc', 'ab')).toBe(1);
    const alphabet = ['a', 'z', 'é', '퟿', '', '�', '￿', '\u{10000}', '\u{1F600}', '\u{1F601}', '\u{10FFFF}', '\0'];
    const r = rng(5);
    const pick = (): string => {
      let s = '';
      const n = Math.floor(r() * 5);
      for (let i = 0; i < n; i++) s += alphabet[Math.floor(r() * alphabet.length)];
      return s;
    };
    for (let i = 0; i < 20000; i++) {
      const a = pick(), b = r() < 0.3 ? a + pick() : pick();
      expect(ScalarText.compare(a, b), `${JSON.stringify(a)} ${JSON.stringify(b)}`).toBe(referenceCompare(a, b));
    }
  });

  it('the length limit is error 14 above 65,536 scalars', () => {
    expect(ScalarText.maxLength).toBe(65536);
    expect(() => ScalarText.checkLength(65536)).not.toThrow();
    error(14, () => ScalarText.checkLength(65537));
  });

  it('string values compare by identity of code units, not canonical equivalence', () => {
    expect(T('é').equals(T('é'))).toBe(false);
    expect(T('\u{1F600}').equals(T('😀'))).toBe(true);
  });
});
