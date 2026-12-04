import { describe, expect, it } from 'vitest';
import { ScriptConversions, ScriptFormatting, ScriptScalarType as T_, roundHalfEven, type ScriptValue } from '../../../src/basic/values/index.js';
import { bitsToDouble, bitsToSingle, doubleToBits, singleToBits, toRational } from '../../../src/basic/values/exact-real.js';
import { B, Bool, D, I, L, S, Tx as T, bits, error, same, violation } from './value-test-kit.js';

// CharacterScript.md §6.2, §11.2 and the floating literals of §4.2.

const N = (v: ScriptValue, t: T_): ScriptValue => ScriptConversions.toNumeric(v, t);
const X = (v: ScriptValue, t: T_): ScriptValue => ScriptConversions.explicit(v, t);

/** A deterministic pseudo-random source for generated cases (xorshift32). */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

describe('conversions', () => {
  it("integer targets use Banker's rounding then the range check", () => {
    same(I(2), N(D(2.5), T_.integer));
    same(I(4), N(D(3.5), T_.integer));
    same(I(-2), N(D(-2.5), T_.integer));
    same(I(-4), N(D(-3.5), T_.integer));
    same(I(0), N(D(0.5), T_.integer));
    same(I(2), N(D(1.5), T_.integer));
    same(I(0), N(D(-0.5), T_.integer));
    same(I(1), N(D(0.5000000000000001), T_.integer));
    same(I(0), N(D(0.49999999999999994), T_.integer));
    same(B(0), N(D(-0.5), T_.byte));
    same(B(0), N(D(-0.0), T_.byte));
    same(B(254), N(D(254.5), T_.byte));
    error(6, () => N(D(255.5), T_.byte));
    error(6, () => N(D(-0.5000000000000001), T_.byte));
    same(I(-32768), N(D(-32768.5), T_.integer));
    error(6, () => N(D(-32769.5), T_.integer));
    same(I(32767), N(D(32767.49999999999), T_.integer));
    error(6, () => N(D(32767.5), T_.integer));
    same(L(-2147483648), N(D(-2147483648.5), T_.long));
    error(6, () => N(D(2147483647.5), T_.long));
    same(L(2147483646), N(D(2147483646.5), T_.long));
    error(6, () => N(D(1e300), T_.long));
    error(6, () => N(D(-1.7976931348623157e308), T_.byte));
    same(L(0), N(D(5e-324), T_.long));
    same(L(0), N(D(-5e-324), T_.long));
    same(I(2), N(S(2.5), T_.integer));
    same(B(255), N(I(255), T_.byte));
    error(6, () => N(I(256), T_.byte));
    error(6, () => N(I(-1), T_.byte));
    error(6, () => N(L(32768), T_.integer));
    same(I(-32768), N(L(-32768), T_.integer));
    same(L(255), N(B(255), T_.long));
    // Ties at 2^52 − ½ and other large halves.
    expect(roundHalfEven(4503599627370495.5)).toBe(4503599627370496);
    expect(roundHalfEven(4503599627370494.5)).toBe(4503599627370494);
    expect(Object.is(roundHalfEven(-0.5), -0)).toBe(true);
    expect(roundHalfEven(-1.5)).toBe(-2);
    expect(roundHalfEven(1e300)).toBe(1e300);
    error(6, () => N(D(4503599627370495.5), T_.long));
    violation(() => N(T('1'), T_.long));
    violation(() => N(Bool(true), T_.long));
    violation(() => N(L(1), T_.string));
  });

  it('Single targets round once with overflow error and silent underflow', () => {
    same(S(16777216), N(L(16777217), T_.single));
    same(S(16777220), N(L(16777219), T_.single));
    same(S(-2147483648), N(L(-2147483648), T_.single));
    same(S(2147483648), N(L(2147483647), T_.single));
    same(S(0.1), N(D(0.1), T_.single));
    same(S(3.4028234663852886e38), N(D(3.4028235677973362e38), T_.single));
    error(6, () => N(D(3.4028235677973366e38), T_.single));
    error(6, () => N(D(-1e39), T_.single));
    same(S(0), N(D(1e-50), T_.single));
    same(S(-0), N(D(-1e-50), T_.single));
    same(S(1.401298464324817e-45), N(D(1.0e-45), T_.single));
    same(S(0), N(D(7.006492321624085e-46), T_.single));
    same(S(-3), N(I(-3), T_.single));
  });

  it('Double targets are exact', () => {
    same(D(0.10000000149011612), N(S(0.1), T_.double));
    same(D(-2147483648), N(L(-2147483648), T_.double));
    same(D(-0), N(S(-0), T_.double));
    same(D(255), N(B(255), T_.double));
  });

  it('explicit conversions of Booleans and Strings', () => {
    same(I(-1), X(Bool(true), T_.integer));
    same(L(0), X(Bool(false), T_.long));
    error(6, () => X(Bool(true), T_.byte));
    same(B(0), X(Bool(false), T_.byte));
    same(S(-1), X(Bool(true), T_.single));
    same(D(-1), X(Bool(true), T_.double));
    same(T('True'), X(Bool(true), T_.string));
    same(T('False'), X(Bool(false), T_.string));
    same(I(2), X(T('2.5'), T_.integer));
    same(I(4), X(T(' 3.5\t'), T_.integer));
    same(B(0), X(T('-0.5'), T_.byte));
    same(L(65535), X(T('&HFFFF'), T_.long));
    same(L(-1), X(T('&HFFFFFFFF'), T_.long));
    same(D(-1), X(T('&HFFFFFFFF'), T_.double));
    error(6, () => X(T('&HFFFFFFFF'), T_.byte));
    error(13, () => X(T('abc'), T_.long));
    error(13, () => X(T(''), T_.double));
    error(13, () => X(T('1,5'), T_.double));
    error(13, () => X(T('1 000'), T_.double));
    error(13, () => X(T('True'), T_.integer));
    error(6, () => X(T('1e400'), T_.double));
    error(6, () => X(T('&O77777777777'), T_.long));
    same(L(-1), X(T('&O37777777777'), T_.long));
    error(6, () => X(T('1e39'), T_.single));
    same(S(0), X(T('1e-50'), T_.single));
    same(D(-0), X(T('-0'), T_.double));
    same(D(-0), X(T('-1e-400'), T_.double));
    // CSng of a string rounds twice (nearest Double, then nearest Single): 1 + 2^-24 + tiny → Double 1 + 2^-24 → Single 1.
    same(S(1), X(T('1.0000000596046448'), T_.single));
    same(S(bitsToSingle(singleToBits(1) + 1)), N(D(1.000000059604645), T_.single));
    same(T('x'), X(T('x'), T_.string));
    same(T('-5'), X(I(-5), T_.string));
    same(T('0.1'), X(S(0.1), T_.string));
  });

  it('CBool rules', () => {
    same(Bool(true), X(T('true'), T_.boolean));
    same(Bool(false), X(T(' FALSE '), T_.boolean));
    same(Bool(true), X(T('TrUe'), T_.boolean));
    same(Bool(false), X(T('0'), T_.boolean));
    same(Bool(false), X(T('-0.0e5'), T_.boolean));
    same(Bool(true), X(T('-0.5'), T_.boolean));
    same(Bool(true), X(T('&H8'), T_.boolean));
    error(13, () => X(T('yes'), T_.boolean));
    error(13, () => X(T('Truely'), T_.boolean));
    error(6, () => X(T('1e999'), T_.boolean));
    same(Bool(false), X(D(-0.0), T_.boolean));
    same(Bool(true), X(D(5e-324), T_.boolean));
    same(Bool(true), X(B(1), T_.boolean));
    same(Bool(false), X(S(0), T_.boolean));
    same(Bool(true), X(Bool(true), T_.boolean));
  });

  it.each([
    'falſe', 'FALſE', 'ＴRUE', 'ｆａｌｓｅ', 'fаlse', 'TRUЕ', '\u{1D42D}rue', 'trᴜe',
    ' True', 'True\n', 'True\u0000', 'Krue',
  ])('CBool rejects the non-ASCII case variant %j', (text) => error(13, () => X(T(text), T_.boolean)));

  it.each([['TRUE', true], ['tRuE', true], ['False', false], ['fALSE', false], ['\t true\t  ', true]] as const)(
    'CBool accepts the ASCII case variant %j', (text, expected) => same(Bool(expected), X(T(text), T_.boolean)));

  it.each([
    ['12', 12.0], [' 12 ', 12.0], ['\t-3.5e2\t', -350.0], ['5.', 5.0], ['.5', 0.5], ['+.5', 0.5], ['-.5E+1', -5.0], ['1e0', 1.0],
    ['007', 7.0], ['0.000', 0.0], ['&HFFFF', 65535.0], ['&hffff', 65535.0], ['&H7FFFFFFF', 2147483647.0], ['&H80000000', -2147483648.0],
    ['&O17', 15.0], ['&o37777777777', -1.0], ['&H0', 0.0], ['4.9406564584124654E-324', 4.9406564584124654e-324],
    ['2.4703282292062328E-324', 4.9406564584124654e-324], ['2.4703282292062327E-324', 0.0], ['1.7976931348623157E308', 1.7976931348623157e308],
    ['1.7976931348623158E308', 1.7976931348623157e308], ['0.1', 0.1], ['9007199254740993', 9007199254740992.0],
    ['9007199254740995', 9007199254740996.0], ['1e-400', 0.0], ['-0', -0], ['-0.0e-5', -0],
    ['0.' + '0'.repeat(1000) + '1e1000', 0.1], ['1' + '0'.repeat(900) + 'e-900', 1],
  ] as const)('the number string %j is parsed to the nearest Double', (text, expected) => {
    const v = ScriptConversions.parseNumberString(text);
    expect(v).toBeDefined();
    expect(bits(v!)).toBe(bits(expected));
  });

  it.each([
    '', ' ', '.', '-', '+', '1e', '1e+', 'e5', '&H', '&H123456789', '&O123456701234', '-&H1', '&HG', '&O8', '1.2.3', '1d2', '0x10', '1 2',
    '١', '１', 'Infinity', 'NaN', '--1', '1\n', '&', '1E5.0', '+&H1', '1_000', ' 1',
  ])('%j is not a number string', (text) => expect(ScriptConversions.parseNumberString(text)).toBeUndefined());

  it('overflowing number strings are infinite', () => {
    expect(ScriptConversions.parseNumberString('1.7976931348623159E308')).toBe(Infinity);
    expect(ScriptConversions.parseNumberString('-1e99999999999')).toBe(-Infinity);
    expect(ScriptConversions.parseNumberString('0e99999999999')).toBe(0);
    expect(ScriptConversions.parseNumberString('&O40000000000')).toBe(Infinity);
  });

  it.each([
    ['12 34abc', 1234.0], ['&HFFFF', 65535.0], ['  -1.5e3xyz', -1500.0], ['abc', 0.0], ['1.5E', 1.5], ['1.5E+', 1.5],
    ['&H123456789', 305419896.0], ['-', 0.0], ['\r\n42\t', 42.0], ['1d2', 1.0], ['', 0.0], ['.5.5', 0.5], ['1 E 5', 100000.0],
    ['&H F', 15.0], ['-&H10', 0.0], ['&O78', 7.0], ['+3', 3.0], ['12,5', 12.0], ['&HFFFFFFFF', -1.0],
  ] as const)('Val(%j) converts the longest number prefix', (text, expected) => same(D(expected), ScriptConversions.val(text)));

  it('Val overflow is error 6', () => {
    error(6, () => ScriptConversions.val('1e999'));
    error(6, () => ScriptConversions.val('&O77777777777'));
    same(D(-0), ScriptConversions.val('-0'));
    same(D(0), ScriptConversions.val('1e-999'));
  });

  it.each([
    ['1.5', 1.5], ['.5', 0.5], ['2.', 2.0], ['1E3', 1000.0], ['1.5E-3', 0.0015], ['1e3', 1000.0], ['2147483648', 2147483648.0],
    ['1E308', 1e308], ['1E-400', 0.0], ['0.1', 0.1], ['123456789012345678901234567890', 1.2345678901234568e29],
  ] as const)('the float literal %j is correctly rounded', (text, expected) => {
    expect(bits(ScriptFormatting.parseFloatLiteral(text)!)).toBe(bits(expected));
  });

  it.each(['1E309', '1.7976931348623159E308', '+1', '-1', '&H10', '1_0', '', '.', '1E', ' 1'])(
    'the invalid or infinite float literal %j is rejected', (text) => expect(ScriptFormatting.parseFloatLiteral(text)).toBeUndefined());

  it('parsing is correctly rounded on random texts and exact midpoints', () => {
    const r = rng(7);
    for (let i = 0; i < 20000; i++) {
      if (i % 4 === 0) {
        // The exact decimal expansion of a midpoint between two adjacent doubles, possibly nudged in the last digit.
        const lowBits = BigInt(Math.floor(r() * 0x7fefffff)) << 32n | BigInt(Math.floor(r() * 4294967296));
        if (lowBits === 0n) continue;
        const d = bitsToDouble(lowBits), up = bitsToDouble(lowBits + 1n);
        const a = toRational(d), b = toRational(up);
        const num = a.numerator * b.denominator + b.numerator * a.denominator, den = 2n * a.denominator * b.denominator;
        const k = den.toString(2).length - 1;
        const nudge = Math.floor(r() * 3) - 1;
        const text = (num * 5n ** BigInt(k) + BigInt(nudge)).toString() + 'E-' + k;
        const expected = nudge < 0 ? d : nudge > 0 ? up : (lowBits & 1n) === 0n ? d : up;
        expect(doubleToBits(ScriptConversions.parseNumberString(text)!), text.slice(0, 40)).toBe(doubleToBits(expected));
      } else {
        let digits = '';
        const n = 1 + Math.floor(r() * 29);
        for (let k = 0; k < n; k++) digits += String(Math.floor(r() * 10));
        if (r() < 0.5) {
          const at = Math.floor(r() * (digits.length + 1));
          digits = digits.slice(0, at) + '.' + digits.slice(at);
        }
        if (digits === '.') digits += '5';
        const text = digits + 'E' + (Math.floor(r() * 690) - 360);
        expect(doubleToBits(ScriptConversions.parseNumberString(text)!), text).toBe(doubleToBits(Number(text)));
      }
    }
  });
});
