import { describe, expect, it } from 'vitest';
import { ScriptOperators, ScriptRandom, UnicodeCaseMapping, type BuiltinFunction, type ScriptValue } from '../../../src/basic/values/index.js';
import { B, D, I, L, S, Tx as T, call, error, same, violation } from './value-test-kit.js';

// CharacterScript.md §11.1, §11.4, §11.5.

const Smile = '\u{1F600}';
const str = (f: BuiltinFunction, ...a: ScriptValue[]): string => call(f, ...a).stringValue!;
const lng = (f: BuiltinFunction, ...a: ScriptValue[]): number => call(f, ...a).longValue!;

describe('built-in functions', () => {
  it('lengths and substrings count scalar values', () => {
    expect(lng('len', T(''))).toBe(0);
    expect(lng('len', T('a' + Smile + 'b'))).toBe(3);
    expect(str('left', T('a' + Smile + 'b'), L(2))).toBe('a' + Smile);
    expect(str('left', T('abc'), L(5))).toBe('abc');
    expect(str('left', T('abc'), L(0))).toBe('');
    error(5, () => call('left', T('abc'), L(-1)));
    expect(str('right', T('a' + Smile + 'b'), L(2))).toBe(Smile + 'b');
    expect(str('right', T('a' + Smile), L(1))).toBe(Smile);
    expect(str('right', T(Smile + Smile), L(2))).toBe(Smile + Smile);
    expect(str('right', T('abc'), L(10))).toBe('abc');
    expect(str('right', T('abc'), L(0))).toBe('');
    error(5, () => call('right', T('abc'), L(-1)));
    expect(str('mid', T('a' + Smile + 'bc'), L(2), L(2))).toBe(Smile + 'b');
    expect(str('mid', T('abc'), L(2))).toBe('bc');
    expect(str('mid', T('abc'), L(4))).toBe('');
    expect(str('mid', T('abc'), L(2), L(0))).toBe('');
    expect(str('mid', T('abc'), L(2), L(100))).toBe('bc');
    expect(str('mid', T(Smile + Smile + Smile), L(3), L(2147483647))).toBe(Smile);
    error(5, () => call('mid', T('abc'), L(0)));
    error(5, () => call('mid', T('abc'), L(1), L(-1)));
    error(5, () => call('mid', T(''), L(0), L(1)));
  });

  it('InStr and InStrRev', () => {
    expect(lng('inStr', L(1), T('abcabc'), T('c'))).toBe(3);
    expect(lng('inStr', L(4), T('abcabc'), T('c'))).toBe(6);
    expect(lng('inStr', L(1), T('abcabc'), T('C'))).toBe(0);
    expect(lng('inStr', L(1), T(''), T(''))).toBe(0);
    expect(lng('inStr', L(5), T('abc'), T(''))).toBe(0);
    expect(lng('inStr', L(2), T('abc'), T(''))).toBe(2);
    expect(lng('inStr', L(1), T(Smile + 'x' + Smile + 'x'), T('x'))).toBe(2);
    expect(lng('inStr', L(3), T(Smile + 'x' + Smile + 'x'), T('x'))).toBe(4);
    expect(lng('inStr', L(2), T(Smile + 'x' + Smile + 'x'), T(Smile))).toBe(3);
    expect(lng('inStr', L(4), T(Smile + 'x' + Smile), T(''))).toBe(0);
    // A find of one surrogate-pair scalar never matches half of another pair.
    expect(lng('inStr', L(1), T('\u{1F601}\u{1F600}'), T(Smile))).toBe(2);
    error(5, () => call('inStr', L(0), T('abc'), T('a')));
    error(5, () => call('inStr', L(0), T(''), T('a')));
    expect(lng('inStrRev', T('abcabc'), T('c'), L(-1))).toBe(6);
    expect(lng('inStrRev', T('abcabc'), T('c'), L(5))).toBe(3);
    expect(lng('inStrRev', T('abcabc'), T('bc'), L(2))).toBe(0);
    expect(lng('inStrRev', T('abcabc'), T('bc'), L(3))).toBe(2);
    expect(lng('inStrRev', T('abc'), T(''), L(-1))).toBe(3);
    expect(lng('inStrRev', T('abc'), T(''), L(2))).toBe(2);
    expect(lng('inStrRev', T(''), T('a'), L(-1))).toBe(0);
    expect(lng('inStrRev', T('abc'), T('a'), L(4))).toBe(0);
    expect(lng('inStrRev', T(Smile + 'x' + Smile + 'x'), T(Smile), L(-1))).toBe(3);
    expect(lng('inStrRev', T(Smile + 'x' + Smile + 'x'), T(Smile), L(2))).toBe(1);
    expect(lng('inStrRev', T(Smile + 'x' + Smile + 'x'), T(Smile + 'x'), L(3))).toBe(1);
    error(5, () => call('inStrRev', T('abc'), T('a'), L(0)));
    error(5, () => call('inStrRev', T('abc'), T('a'), L(-2)));
  });

  it('case mapping is the Unicode 15.1 simple case mapping', () => {
    expect(UnicodeCaseMapping.unicodeVersion).toBe('15.1.0');
    expect(str('uCase', T('abcSS'))).toBe('ABCSS');
    expect(str('uCase', T('abcß'))).toBe('ABCß');
    expect(str('lCase', T('ẞ'))).toBe('ß');
    expect(str('uCase', T('ǅ'))).toBe('Ǆ');
    expect(str('lCase', T('ǅ'))).toBe('ǆ');
    expect(str('uCase', T('ı'))).toBe('I');
    expect(str('lCase', T('İ'))).toBe('i');
    expect(str('uCase', T('i'))).toBe('I');
    expect(str('uCase', T('σς'))).toBe('ΣΣ');
    expect(str('lCase', T('Σ'))).toBe('σ');
    expect(str('uCase', T('ͅ'))).toBe('Ι');
    expect(str('uCase', T('ᾀ'))).toBe('ᾈ');
    expect(str('lCase', T('ᾈ'))).toBe('ᾀ');
    expect(str('uCase', T('ꭰ'))).toBe('Ꭰ');
    expect(str('lCase', T('Ꭰ'))).toBe('ꭰ');
    expect(str('uCase', T('ა'))).toBe('Ა');
    expect(str('lCase', T('Ꟁ'))).toBe('ꟁ');
    expect(str('uCase', T('ﬀŉ'))).toBe('ﬀŉ');
    expect(str('uCase', T('\u{10428}'))).toBe('\u{10400}');
    expect(str('lCase', T('\u{10400}'))).toBe('\u{10428}');
    expect(str('uCase', T('\u{1E922}'))).toBe('\u{1E900}');
    expect(str('lCase', T('X' + Smile + 'Y1'))).toBe('x' + Smile + 'y1');
    expect(str('uCase', T('àéîõü'))).toBe('ÀÉÎÕÜ');
    expect(str('lCase', T('Ÿ'))).toBe('ÿ');
    expect(str('uCase', T('ÿ'))).toBe('Ÿ');
    expect(str('uCase', T('￿\u{10FFFF}'))).toBe('￿\u{10FFFF}');
    // The table has 1,450 and 1,433 mappings and never changes the length.
    let upper = 0, lower = 0, invalid = 0;
    const isScalar = (c: number): boolean => c >= 0 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff);
    for (let c = 0; c <= 0x10ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const u = UnicodeCaseMapping.toUpper(c), l = UnicodeCaseMapping.toLower(c);
      if (u !== c) upper++;
      if (l !== c) lower++;
      if (!isScalar(u) || !isScalar(l)) invalid++;
    }
    expect([upper, lower, invalid]).toEqual([1450, 1433, 0]);
  });

  it('Trim, Space, String$ and their limits', () => {
    expect(str('trim', T('  a b  '))).toBe('a b');
    expect(str('trim', T('\ta\t'))).toBe('\ta\t');
    expect(str('trim', T(' a　'))).toBe(' a　');
    expect(str('lTrim', T('  a  '))).toBe('a  ');
    expect(str('rTrim', T('  a  '))).toBe('  a');
    expect(str('space', L(3))).toBe('   ');
    expect(str('space', L(0))).toBe('');
    expect(str('space', L(65536)).length).toBe(65536);
    error(14, () => call('space', L(65537)));
    error(5, () => call('space', L(-1)));
    expect(str('stringOfString', L(3), T('ab'))).toBe('aaa');
    expect(str('stringOfString', L(2), T(Smile + 'x'))).toBe(Smile + Smile);
    expect(lng('len', T(str('stringOfString', L(65536), T(Smile))))).toBe(65536);
    error(14, () => call('stringOfString', L(65537), T('a')));
    error(5, () => call('stringOfString', L(1), T('')));
    error(5, () => call('stringOfString', L(-1), T('a')));
    error(5, () => call('stringOfString', L(70000), T('')));          // argument checks before the length (error 14)
    expect(str('stringOfCode', L(2), L(65))).toBe('AA');
    expect(str('stringOfCode', L(2), L(0x1f600))).toBe(Smile + Smile);
    expect(str('stringOfCode', L(0), L(65))).toBe('');
    error(5, () => call('stringOfCode', L(1), L(0xd800)));
    error(5, () => call('stringOfCode', L(1), L(0x110000)));
    error(5, () => call('stringOfCode', L(-1), L(65)));
    error(5, () => call('stringOfCode', L(70000), L(0xdfff)));
    error(14, () => call('stringOfCode', L(70000), L(65)));
  });

  it('Replace follows VB6', () => {
    expect(str('replace', T('abcabc'), T('b'), T('X'), L(1), L(-1))).toBe('aXcaXc');
    expect(str('replace', T('abcabc'), T('b'), T('X'), L(3), L(-1))).toBe('caXc');
    expect(str('replace', T('abcabc'), T('b'), T('X'), L(1), L(1))).toBe('aXcabc');
    expect(str('replace', T('abcabc'), T(''), T('X'), L(2), L(-1))).toBe('bcabc');
    expect(str('replace', T('abcabc'), T('b'), T('X'), L(1), L(0))).toBe('abcabc');
    expect(str('replace', T('abc'), T('b'), T('X'), L(4), L(-1))).toBe('');
    expect(str('replace', T('aaa'), T('aa'), T('b'), L(1), L(-1))).toBe('ba');
    expect(str('replace', T('abc'), T('b'), T(Smile), L(1), L(-1))).toBe('a' + Smile + 'c');
    expect(str('replace', T(Smile + 'x'), T(Smile), T(''), L(1), L(-1))).toBe('x');
    expect(str('replace', T(Smile + 'b' + Smile), T('b'), T('$&$1$$'), L(2), L(-1))).toBe('$&$1$$' + Smile);   // no pattern syntax
    error(5, () => call('replace', T('abc'), T('b'), T('X'), L(0), L(-1)));
    error(5, () => call('replace', T('abc'), T('b'), T('X'), L(1), L(-2)));
    error(5, () => call('replace', T('abc'), T(''), T('X'), L(9), L(-2)));
    error(14, () => call('replace', T('a'.repeat(40000)), T('a'), T('bb'), L(1), L(-1)));
    expect(str('replace', T('a'.repeat(32768)), T('a'), T('bb'), L(1), L(-1)).length).toBe(65536);
    // Scalars, not code units: 32,768 pairs replaced by two pairs each are 65,536 scalars.
    expect(lng('len', call('replace', T(Smile.repeat(32768)), T(Smile), T(Smile + Smile), L(1), L(-1)))).toBe(65536);
  });

  it('Asc and Chr use code points', () => {
    expect(lng('asc', T('ABC'))).toBe(65);
    expect(lng('asc', T(Smile + 'a'))).toBe(0x1f600);
    expect(lng('asc', T('\0'))).toBe(0);
    error(5, () => call('asc', T('')));
    expect(str('chr', L(65))).toBe('A');
    expect(str('chr', L(0))).toBe('\0');
    expect(str('chr', L(0x10ffff))).toBe('\u{10FFFF}');
    expect(str('chr', L(0xfffe))).toBe('￾');
    error(5, () => call('chr', L(-1)));
    error(5, () => call('chr', L(0xdc00)));
    error(5, () => call('chr', L(0xd800)));
    error(5, () => call('chr', L(0x110000)));
  });

  it('Abs, Sgn, Int and Fix keep their types', () => {
    error(6, () => call('abs', I(-32768)));
    error(6, () => call('abs', L(-2147483648)));
    same(I(32767), call('abs', I(-32767)));
    same(L(2147483647), call('abs', L(-2147483647)));
    same(B(5), call('abs', B(5)));
    same(D(0), call('abs', D(-0.0)));
    same(S(1.5), call('abs', S(-1.5)));
    same(I(0), call('sgn', D(-0.0)));
    same(I(-1), call('sgn', L(-5)));
    same(I(1), call('sgn', S(1.401298464324817e-45)));
    same(I(0), call('sgn', B(0)));
    same(D(-100), call('int', D(-99.8)));
    same(D(-99), call('fix', D(-99.8)));
    same(S(-1), call('int', S(-0.5)));
    same(S(-0), call('fix', S(-0.5)));
    same(D(-0), call('fix', D(-0.5)));
    same(D(-0), call('int', D(-0.0)));
    same(I(5), call('int', I(5)));
    same(L(-7), call('fix', L(-7)));
    same(D(1e300), call('int', D(1e300)));
    same(D(4503599627370495), call('int', D(4503599627370495.5)));
    same(S(16777216), call('int', S(16777216)));
  });

  it('Round is exact on the binary value', () => {
    same(D(2), call('round', D(2.5), L(0)));
    same(D(4), call('round', D(3.5), L(0)));
    same(D(-2), call('round', D(-2.5), L(0)));
    same(D(0.12), call('round', D(0.125), L(2)));
    same(D(2.67), call('round', D(2.675), L(2)));
    same(D(1), call('round', D(1.005), L(2)));
    same(D(0.28), call('round', D(0.285), L(2)));
    same(D(0.3), call('round', D(0.1 + 0.2), L(15)));
    same(D(-0), call('round', D(-0.4), L(0)));
    same(D(0), call('round', D(4.9406564584124654e-324), L(15)));
    same(D(-0), call('round', D(-4.9406564584124654e-324), L(15)));
    same(D(Number.MAX_VALUE), call('round', D(Number.MAX_VALUE), L(15)));
    same(D(1e300), call('round', D(1e300), L(15)));
    same(D(123456.123457), call('round', D(123456.1234567), L(6)));
    same(I(7), call('round', I(7), L(3)));
    same(S(2), call('round', S(2.5), L(0)));
    same(S(0.12), call('round', S(0.125), L(2)));
    same(S(0.1), call('round', S(0.1), L(7)));
    error(5, () => call('round', D(1), L(16)));
    error(5, () => call('round', D(1), L(-1)));
    error(5, () => call('round', L(1), L(16)));
  });

  it('Str$, Hex$ and Oct$', () => {
    expect(str('str', L(5))).toBe(' 5');
    expect(str('str', I(-5))).toBe('-5');
    expect(str('str', D(-0))).toBe(' 0');
    expect(str('str', S(0.1))).toBe(' 0.1');
    expect(str('str', B(255))).toBe(' 255');
    expect(str('hex', L(-1))).toBe('FFFFFFFF');
    expect(str('hex', L(0))).toBe('0');
    expect(str('hex', L(255))).toBe('FF');
    expect(str('hex', L(-2147483648))).toBe('80000000');
    expect(str('oct', L(8))).toBe('10');
    expect(str('oct', L(-1))).toBe('37777777777');
    expect(str('oct', L(0))).toBe('0');
    same(D(1234), call('val', T('12 34abc')));
  });

  it('argument counts and types are contracts', () => {
    violation(() => call('len'));
    violation(() => call('mid', T('a')));
    violation(() => call('len', L(1)));
    violation(() => call('left', T('a'), I(1)));
    violation(() => call('sqr', S(1)));
    violation(() => call('str', T('1')));
  });

  it('Int(Rnd * n) stays in range and is nearly uniform', () => {
    for (const n of [1, 2, 3, 6, 7, 10, 37, 100]) {
      const counts = new Float64Array(n + 1);
      for (let m = 0; m < 1 << 24; m++) counts[Math.floor(Math.fround((m / 16777216) * n))]!++;
      expect(counts[n]).toBe(0);
      for (let i = 0; i < n; i++) expect(Math.abs(counts[i]! - 16777216 / n) < 2, `n = ${n}`).toBe(true);
    }
    same(S(5), ScriptOperators.arithmetic('multiply', S(13981013 / 16777216), S(6)));
    same(S(5.9999995), ScriptOperators.arithmetic('multiply', S(16777215 / 16777216), S(6)));
  }, 120_000);

  it('Rnd is a Single in the unit interval with 24 bits', () => {
    const g = new ScriptRandom(0);
    same(S((3737715805 >>> 8) / 16777216), g.nextSingle());
    same(S((2584255861 >>> 8) / 16777216), g.nextSingle());
    const a = new ScriptRandom(-1), b = new ScriptRandom(42);
    b.reseed(-1);
    for (let i = 0; i < 100; i++) same(a.nextSingle(), b.nextSingle());
  });
});
