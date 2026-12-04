import { describe, expect, it } from 'vitest';
import {
  Fdlibm, ScriptConversions, ScriptOperators, ScriptScalarType, ScriptValue, type ScriptBinaryOperator,
} from '../../../src/basic/values/index.js';
import { bitsToSingle, singleToBits, toRational, toSingle } from '../../../src/basic/values/exact-real.js';
import { B, Bool, D, I, L, S, Tx as T, error, same, singleBits, violation } from './value-test-kit.js';

// CharacterScript.md §6.3–§6.6.

const A = (op: ScriptBinaryOperator, a: ScriptValue, b: ScriptValue): ScriptValue => ScriptOperators.arithmetic(op, a, b);
const MIN_LONG = -2147483648, MAX_LONG = 2147483647;
const SINGLE_EPSILON = 1.401298464324817e-45, SINGLE_MAX = 3.4028234663852886e38;

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

describe('operators', () => {
  it('integer arithmetic is exact and range checked', () => {
    same(I(32767), A('add', I(32766), I(1)));
    error(6, () => A('add', I(32767), I(1)));
    error(6, () => A('multiply', I(200), I(200)));
    same(I(-32768), A('subtract', I(-32767), I(1)));
    error(6, () => A('subtract', I(-32768), I(1)));
    same(L(MAX_LONG), A('add', L(MAX_LONG - 1), L(1)));
    error(6, () => A('add', L(MAX_LONG), L(1)));
    error(6, () => A('subtract', L(MIN_LONG), L(1)));
    error(6, () => A('add', L(MIN_LONG), L(MIN_LONG)));
    error(6, () => A('multiply', L(65536), L(32768)));
    same(L(MIN_LONG), A('multiply', L(65536), L(-32768)));
    error(6, () => A('multiply', L(MIN_LONG), L(-1)));
    error(6, () => A('multiply', L(MIN_LONG), L(MIN_LONG)));            // 2^62: no 32-bit wraparound, no lost precision
    error(6, () => A('multiply', L(MAX_LONG), L(MAX_LONG)));
    same(L(MAX_LONG), A('multiply', L(MAX_LONG), L(1)));
    same(L(-2147395599), A('multiply', L(46341), L(-46339)));
    error(6, () => A('multiply', L(46341), L(46341)));                   // 2,147,488,281
    same(L(0), A('multiply', L(0), L(-5)));
    expect(Object.is(A('multiply', L(0), L(-5)).longValue, 0)).toBe(true);
    same(B(255), A('add', B(254), B(1)));
    error(6, () => A('add', B(255), B(1)));
    error(6, () => A('subtract', B(1), B(2)));
    same(B(0), A('subtract', B(2), B(2)));
    error(6, () => A('multiply', B(16), B(16)));
  });

  it('integer division truncates and Mod takes the sign of the dividend', () => {
    same(I(3), A('integerDivide', I(7), I(2)));
    same(I(-3), A('integerDivide', I(-7), I(2)));
    same(I(-3), A('integerDivide', I(7), I(-2)));
    same(I(-1), A('modulo', I(-7), I(3)));
    same(I(1), A('modulo', I(7), I(-3)));
    same(I(0), A('modulo', I(-6), I(3)));
    expect(Object.is(A('modulo', I(-6), I(3)).integerValue, 0)).toBe(true);   // never −0
    expect(Object.is(A('integerDivide', I(-1), I(2)).integerValue, 0)).toBe(true);
    same(L(0), A('modulo', L(MIN_LONG), L(-1)));
    error(6, () => A('integerDivide', L(MIN_LONG), L(-1)));
    error(6, () => A('integerDivide', I(-32768), I(-1)));
    same(L(MIN_LONG), A('integerDivide', L(MIN_LONG), L(1)));
    same(L(1), A('integerDivide', L(MAX_LONG), L(MAX_LONG - 1)));
    same(L(0), A('integerDivide', L(MAX_LONG - 1), L(MAX_LONG)));
    same(L(-1), A('integerDivide', L(MIN_LONG), L(MAX_LONG)));
    same(L(MAX_LONG - 1), A('modulo', L(MAX_LONG - 1), L(MAX_LONG)));
    error(11, () => A('integerDivide', L(5), L(0)));
    error(11, () => A('modulo', B(5), B(0)));
    error(11, () => A('modulo', I(0), I(0)));
    same(B(2), A('integerDivide', B(255), B(100)));
    same(B(55), A('modulo', B(255), B(100)));
    same(L(4), A('integerDivide', ScriptConversions.toNumeric(D(7.5), ScriptScalarType.long), L(2)));
    same(L(5), A('modulo', L(19), ScriptConversions.toNumeric(D(6.7), ScriptScalarType.long)));
  });

  it('integer division agrees with exact BigInt division on random Longs', () => {
    const r = rng(99);
    for (let i = 0; i < 6000; i++) {
      const a = Math.floor(r() * 4294967296) - 2147483648;
      let b = i % 3 === 0 ? Math.floor(r() * 4294967296) - 2147483648 : Math.floor(r() * 2000) - 1000;
      if (b === 0) b = 7;
      if (a === MIN_LONG && b === -1) continue;
      expect(A('integerDivide', L(a), L(b)).longValue).toBe(Number(BigInt(a) / BigInt(b)));
      expect(A('modulo', L(a), L(b)).longValue).toBe(Number(BigInt(a) % BigInt(b)));
      const p = BigInt(a) * BigInt(b);
      if (p >= BigInt(MIN_LONG) && p <= BigInt(MAX_LONG)) expect(A('multiply', L(a), L(b)).longValue).toBe(Number(p));
      else error(6, () => A('multiply', L(a), L(b)));
    }
  });

  it('division by zero rules', () => {
    error(11, () => A('divide', D(1), D(0)));
    error(11, () => A('divide', D(-1), D(-0.0)));
    error(6, () => A('divide', D(0), D(0)));
    error(6, () => A('divide', D(-0.0), D(0)));
    error(11, () => A('divide', S(1), S(0)));
    error(6, () => A('divide', S(0), S(-0)));
    same(D(3.5), A('divide', D(7), D(2)));
    same(D(-0), A('divide', D(0), D(-5)));
  });

  it('floating results overflow to error 6 and underflow silently', () => {
    error(6, () => A('multiply', D(1e308), D(10)));
    error(6, () => A('add', D(Number.MAX_VALUE), D(Number.MAX_VALUE)));
    error(6, () => A('divide', D(1e300), D(1e-300)));
    error(6, () => A('multiply', S(3e38), S(2)));
    error(6, () => A('divide', S(1), S(1e-45)));
    same(D(4.9406564584124654e-324), A('divide', D(5e-324), D(1.5)));
    same(D(0), A('multiply', D(1e-200), D(1e-200)));
    same(D(-0), A('multiply', D(-1e-200), D(1e-200)));
    same(S(0), A('multiply', S(1e-30), S(1e-30)));
    same(S(SINGLE_EPSILON * 2), A('divide', S(SINGLE_EPSILON * 3), S(2)));
    same(D(-0), A('add', D(-0.0), D(-0.0)));
    same(D(0), A('add', D(-0.0), D(0.0)));
    same(D(0.30000000000000004), A('add', D(0.1), D(0.2)));
    error(6, () => A('add', S(SINGLE_MAX), S(1.0141205e31)));
    same(S(SINGLE_MAX), A('add', S(SINGLE_MAX), S(1e31)));
    // A Single result is rounded to binary32 (not left as the binary64 sum).
    same(S(0.30000001192092896), A('add', S(0.1), S(0.2)));
    expect(A('add', S(0.1), S(0.2)).singleValue).not.toBe(0.1 + 0.2);
    same(S(16777216), A('add', S(16777216), S(1)));                       // ties to even in binary32
    same(S(16777220), A('add', S(16777216), S(3)));                       // 16777219: tie, to the even 16777220
  });

  it('Single arithmetic is the correctly rounded exact result', () => {
    const r = rng(20261202);
    const randomSingle = (i: number): number => {
      const sign = r() < 0.5 ? 1 : -1;
      switch (i % 5) {
        case 0: return bitsToSingle(Math.floor(r() * 0x7f7fffff) & 0x7f7fffff) * sign;
        case 1: return bitsToSingle(1 + Math.floor(r() * 0xffffff)) * sign;
        case 2: return Math.fround((Math.floor(r() * 200000) - 100000) / 2 ** Math.floor(r() * 20));
        case 3: return bitsToSingle(0x3f800000 + Math.floor(r() * (1 << 23)));
        default: return bitsToSingle(0x7e000000 + Math.floor(r() * 0x17fffff));
      }
    };
    let checked = 0;
    for (let i = 0; i < 6000; i++) {
      const a = randomSingle(i), b = randomSingle(i + 1);
      for (const op of ['add', 'subtract', 'multiply', 'divide'] as const) {
        if (op === 'divide' && b === 0) continue;
        const ra = toRational(a), rb = toRational(b);
        const x = ra.negative ? -ra.numerator : ra.numerator, y = rb.negative ? -rb.numerator : rb.numerator;
        let num: bigint, den: bigint;
        switch (op) {
          case 'add': num = x * rb.denominator + y * ra.denominator; den = ra.denominator * rb.denominator; break;
          case 'subtract': num = x * rb.denominator - y * ra.denominator; den = ra.denominator * rb.denominator; break;
          case 'multiply': num = x * y; den = ra.denominator * rb.denominator; break;
          default: num = x * rb.denominator; den = ra.denominator * y; break;
        }
        if (den < 0n) { num = -num; den = -den; }
        if (num === 0n) continue;
        const exact = toSingle(num < 0n ? -num : num, den, num < 0n);
        if (Number.isFinite(exact)) same(S(exact), A(op, S(a), S(b)));
        else error(6, () => A(op, S(a), S(b)));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20000);
  });

  it('power follows the special cases and fdlibm', () => {
    const P = (a: number, b: number): ScriptValue => ScriptOperators.power(D(a), D(b));
    same(D(1), P(0, 0));
    same(D(1), P(-5, -0.0));
    same(D(0), P(0, 3));
    same(D(-0), P(-0.0, 3));
    same(D(0), P(-0.0, 2));
    same(D(0), P(0, 0.5));
    error(5, () => P(0, -1));
    error(5, () => P(-0.0, -2));
    error(5, () => P(-8, 1.0 / 3));
    error(5, () => P(-2, 0.5));
    same(D(-8), P(-2, 3));
    same(D(16), P(-2, 4));
    same(D(-0.125), P(-2, -3));
    same(D(1024), P(2, 10));
    same(D(1e15), P(10, 15));
    same(D(4.9406564584124654e-324), P(2, -1074));
    same(D(0), P(2, -1076));
    error(6, () => P(2, 1024));
    error(6, () => P(-10, 309));
    error(6, () => P(1e-300, -2));
    same(D(Fdlibm.pow(1.5, 0.3)), P(1.5, 0.3));
    same(D(3), P(9, 0.5));
    same(D(1), P(-1, 1e300));                                             // a huge integral exponent is even
    same(D(-1), P(-1, 9007199254740991));
    violation(() => ScriptOperators.power(L(2), D(1)));
  });

  it('negation keeps the type and checks the minimum', () => {
    same(I(-5), ScriptOperators.negate(I(5)));
    same(I(-32767), ScriptOperators.negate(I(32767)));
    error(6, () => ScriptOperators.negate(I(-32768)));
    error(6, () => ScriptOperators.negate(L(MIN_LONG)));
    same(L(-MAX_LONG), ScriptOperators.negate(L(MAX_LONG)));
    same(I(0), ScriptOperators.negate(I(0)));
    expect(Object.is(ScriptOperators.negate(I(0)).integerValue, 0)).toBe(true);
    same(S(-0), ScriptOperators.negate(S(0)));
    same(D(-0), ScriptOperators.negate(D(0)));
    same(D(5e-324), ScriptOperators.negate(D(-5e-324)));
    violation(() => ScriptOperators.negate(B(1)));
  });

  it('concatenation is limited to 65,536 scalars', () => {
    same(T('ab'), ScriptOperators.concatenate(T('a'), T('b')));
    const half = 'x'.repeat(32768);
    expect(ScriptOperators.concatenate(T(half), T(half)).stringValue!.length).toBe(65536);
    error(14, () => ScriptOperators.concatenate(T(half), T(half + 'y')));
    const emoji = '\u{1F600}'.repeat(32768);
    expect(ScriptOperators.concatenate(T(emoji), T(emoji)).stringValue!.length).toBe(131072);
    error(14, () => ScriptOperators.concatenate(T(emoji + 'a'), T(emoji)));
    violation(() => ScriptOperators.concatenate(T('a'), L(1)));
  });

  it('comparisons are exact', () => {
    const C = (op: ScriptBinaryOperator, a: ScriptValue, b: ScriptValue): boolean => ScriptOperators.compare(op, a, b).booleanValue!;
    expect(C('equal', D(-0.0), D(0))).toBe(true);
    expect(C('less', D(-0.0), D(0))).toBe(false);
    const single = ScriptConversions.toNumeric(D(0.1), ScriptScalarType.single);
    expect(C('equal', single, D(0.1))).toBe(false);
    expect(C('less', D(0.1), single)).toBe(true);
    expect(C('equal', L(16777217), D(16777217))).toBe(true);
    expect(C('equal', L(16777217), S(16777217))).toBe(false);             // the Single is 16777216
    expect(C('greater', D(5e-324), D(0))).toBe(true);
    expect(C('lessOrEqual', D(-1.7976931348623157e308), D(-1.7976931348623157e308))).toBe(true);
    expect(C('greaterOrEqual', D(2), D(1))).toBe(true);
    expect(C('notEqual', D(1), D(2))).toBe(true);
    expect(C('equal', B(255), I(255))).toBe(true);
    // Strings: by scalar value; a proper prefix is smaller; U+10000 > U+FFFF although its UTF-16 code units are smaller.
    expect(C('less', T('ab'), T('abc'))).toBe(true);
    expect(C('less', T(''), T('a'))).toBe(true);
    expect(C('less', T('B'), T('a'))).toBe(true);
    expect(C('greater', T('\u{10000}'), T('￿'))).toBe(true);
    expect(C('greater', T('\u{10000}'), T(''))).toBe(true);
    expect(C('less', T('퟿'), T('\u{10000}'))).toBe(true);
    expect(C('less', T('a￿'), T('a\u{1F600}'))).toBe(true);
    expect(C('less', T('\u{1F600}'), T('\u{1F601}'))).toBe(true);
    expect(C('less', T('\u{1F7FF}'), T('\u{1F800}'))).toBe(true);          // differing high surrogates
    expect(C('less', T(''), T('\u{1F600}'))).toBe(true);
    expect(C('equal', T('\u{1F600}x'), T('\u{1F600}x'))).toBe(true);
    expect(C('equal', T('é'), T('é'))).toBe(false);            // no canonical equivalence
    expect(C('less', T('a'), T('a\0'))).toBe(true);
    expect(C('equal', Bool(true), Bool(true))).toBe(true);
    expect(C('notEqual', Bool(true), Bool(false))).toBe(true);
    violation(() => C('less', Bool(true), Bool(false)));
    violation(() => C('equal', Bool(true), L(-1)));
    violation(() => C('equal', T('1'), L(1)));
  });

  it('logical operators are bitwise in the operand type', () => {
    const G = (op: ScriptBinaryOperator, a: ScriptValue, b: ScriptValue): ScriptValue => ScriptOperators.logical(op, a, b);
    same(Bool(false), G('and', Bool(true), Bool(false)));
    same(Bool(true), G('or', Bool(true), Bool(false)));
    same(Bool(true), G('xor', Bool(true), Bool(false)));
    same(Bool(false), G('eqv', Bool(true), Bool(false)));
    same(Bool(true), G('imp', Bool(false), Bool(false)));
    same(Bool(false), G('imp', Bool(true), Bool(false)));
    same(B(0x0f), G('and', B(0xff), B(0x0f)));
    same(B(0x0f), G('eqv', B(0xff), B(0x0f)));
    same(B(0xff), G('eqv', B(0x0f), B(0x0f)));
    same(B(0x0f), G('imp', B(0xf0), B(0x0f)));
    same(I(-1), G('or', I(-32768), I(32767)));
    same(I(-6), G('eqv', I(5), I(0)));
    same(I(-32768), G('xor', I(32767), I(-1)));
    same(L(MIN_LONG), G('and', L(MIN_LONG), L(-1)));
    same(L(-1), G('imp', L(0), L(0)));
    same(L(6), G('xor', L(5), L(3)));
    same(L(MAX_LONG), G('xor', L(MIN_LONG), L(-1)));
    violation(() => G('and', L(1), I(1)));
    violation(() => G('and', D(1), D(1)));
    violation(() => G('add', L(1), L(1)));
  });

  it('Not follows VB6', () => {
    same(I(-11), ScriptOperators.not(I(10)));
    same(B(245), ScriptOperators.not(B(10)));
    same(B(0), ScriptOperators.not(B(255)));
    same(I(32767), ScriptOperators.not(I(-32768)));
    same(L(MIN_LONG), ScriptOperators.not(L(MAX_LONG)));
    same(Bool(false), ScriptOperators.not(Bool(true)));
    violation(() => ScriptOperators.not(D(1)));
  });

  it('operands of the wrong type are contract violations', () => {
    violation(() => A('add', I(1), L(1)));
    violation(() => A('divide', L(1), L(1)));
    violation(() => A('modulo', D(1), D(1)));
    violation(() => A('add', T('a'), T('b')));
    violation(() => A('add', Bool(true), Bool(true)));
  });

  it('values reject what is never a script value', () => {
    expect(() => L(2147483648)).toThrow(RangeError);
    expect(() => I(1.5)).toThrow(RangeError);
    expect(() => B(-1)).toThrow(RangeError);
    expect(B(-0).equals(B(0)) && L(-0).equals(L(0)) && I(-0).equals(I(0))).toBe(true);
    expect(D(Infinity)).toBeUndefined();
    expect(D(NaN)).toBeUndefined();
    expect(S(1e39)).toBeUndefined();
    expect(() => ScriptValue.single(0.1)).toThrow(RangeError);            // not a binary32 value: no implicit rounding
    expect(ScriptValue.single(Math.fround(0.1))!.singleValue).toBe(Math.fround(0.1));
    expect(() => T('\uD800')).toThrow(RangeError);
    expect(() => T('a\uDC00b')).toThrow(RangeError);
    expect(() => T('􏿿\uD800')).toThrow(RangeError);
    expect(T('􏿿').stringValue).toBe('\u{10FFFF}');
    expect(singleBits(S(-0).singleValue!)).toBe(0x80000000);
    expect(singleToBits(S(0.1).singleValue!)).toBe(0x3dcccccd);
  });
});
