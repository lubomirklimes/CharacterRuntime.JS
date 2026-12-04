import { describe, expect, it } from 'vitest';
import { ScriptConversions, ScriptFormatting, ScriptScalarType } from '../../../src/basic/values/index.js';
import { bitsToDouble, bitsToSingle, toRational } from '../../../src/basic/values/exact-real.js';
import { roundToSignificantDigits } from '../../../src/basic/values/number-text.js';
import { B, Bool, D, I, L, S, Tx as T, call } from './value-test-kit.js';

// CharacterScript.md §11.3 (computed exactly; never platform formatting).

const fd = (d: number): string => ScriptFormatting.toText(D(d));
const fs = (f: number): string => ScriptFormatting.toText(S(f));

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** The exact decimal digits of num/den (den a power of two) without trailing zeros. */
function exactDigits(num: bigint, den: bigint): string {
  const k = den.toString(2).length - 1;
  return (num * 5n ** BigInt(k)).toString().replace(/0+$/, '');
}

function isTie(num: bigint, den: bigint, precision: number): boolean {
  const exact = exactDigits(num, den);
  return exact.length > precision && exact[precision] === '5' && exact.slice(precision + 1).replace(/0+$/, '').length === 0;
}

describe('formatting', () => {
  it.each([
    [0.0, '0'], [0.5, '0.5'], [3.25, '3.25'], [0.00001, '0.00001'], [0.000012345, '0.000012345'], [0.000001, '1E-06'],
    [123456789012345.0, '123456789012345'], [1e15, '1E+15'], [1.5e-7, '1.5E-07'], [-2.5e100, '-2.5E+100'], [100.0, '100'],
    [1e14, '100000000000000'], [0.30000000000000004, '0.3'], [1.0 / 3, '0.333333333333333'], [2.0 / 3, '0.666666666666667'],
    [-0.5, '-0.5'], [4.9406564584124654e-324, '4.94065645841247E-324'], [1.7976931348623157e308, '1.79769313486232E+308'],
    [1e-100, '1E-100'], [1e21, '1E+21'], [1234567.0, '1234567'], [0.1, '0.1'], [0.10000000149011612, '0.100000001490116'],
    [999999999999999.9, '1E+15'], [999999999999999.4, '999999999999999'], [9.999999999999999e-6, '0.00001'],
    [100000000000002.5, '100000000000002'], [100000000000003.5, '100000000000004'], [9007199254740992.0, '9.00719925474099E+15'],
    [-123.456, '-123.456'], [1.5e300, '1.5E+300'], [2.2250738585072014e-308, '2.2250738585072E-308'],
    [12345678901234.5, '12345678901234.5'], [9.99999999999999e-6, '9.99999999999999E-06'], [1e100, '1E+100'], [-1e-5, '-0.00001'],
  ] as const)('Double %d → %s', (value, expected) => expect(fd(value)).toBe(expected));

  it.each([
    [0, '0'], [0.1, '0.1'], [1234567, '1234567'], [12345678, '1.234568E+07'], [16777215, '1.677722E+07'], [16777205, '1.67772E+07'],
    [123456.7, '123456.7'], [3.4028235e38, '3.402823E+38'], [1.401298e-45, '1.401298E-45'], [-1.5, '-1.5'], [0.00001, '0.00001'],
    [0.000001, '1E-06'], [9999999, '9999999'], [99999999, '1E+08'], [1.17549435e-38, '1.175494E-38'], [0.3, '0.3'], [2.5, '2.5'],
    [1e10, '1E+10'],
  ] as const)('Single %d → %s', (value, expected) => expect(fs(value)).toBe(expected));

  it('specification examples', () => {
    expect(fd(-0.0)).toBe('0');
    expect(fs(-0)).toBe('0');
    const single = ScriptConversions.toNumeric(D(0.1), ScriptScalarType.single);
    expect(ScriptFormatting.toText(single)).toBe('0.1');
    expect(ScriptFormatting.toText(ScriptConversions.toNumeric(single, ScriptScalarType.double))).toBe('0.100000001490116');
    expect(ScriptFormatting.toText(I(-32768))).toBe('-32768');
    expect(ScriptFormatting.toText(B(255))).toBe('255');
    expect(ScriptFormatting.toText(L(-2147483648))).toBe('-2147483648');
    expect(ScriptFormatting.toText(Bool(true))).toBe('True');
    expect(ScriptFormatting.toText(T('a"b'))).toBe('a"b');
  });

  it('significant digits agree with an exact reference', () => {
    const r = rng(11);
    let compared = 0;
    for (let i = 0; i < 20000; i++) {
      let d = bitsToDouble((BigInt(Math.floor(r() * 0x7fefffff)) << 32n) | BigInt(Math.floor(r() * 4294967296)));
      if (i % 3 === 0) d = r() * 10 ** (Math.floor(r() * 26) - 8);
      if (d === 0) continue;
      const { numerator, denominator } = toRational(d);
      if (isTie(numerator, denominator, 15)) continue;
      // toExponential is exact in ECMAScript (it picks the n closest to the value); ties are excluded above.
      const reference = d.toExponential(14);
      const [mantissa, exp] = reference.split('e') as [string, string];
      const { digits, exponent } = roundToSignificantDigits(numerator, denominator, 15);
      expect(digits).toBe(mantissa.replace('.', '').replace(/0+$/, '') || '0');
      expect(exponent).toBe(Number(exp));
      const text = fd(d);
      if (exponent >= -5 && exponent < 15) expect(text).not.toContain('E');
      else expect(text).toContain(exponent < 0 ? 'E-' : 'E+');
      expect(Math.abs(d - Number(text)) <= Math.abs(d) * 1e-14).toBe(true);
      compared++;
    }
    for (let i = 0; i < 20000; i++) {
      const f = bitsToSingle(1 + Math.floor(r() * 0x7f7ffffe));
      const { numerator, denominator } = toRational(f);
      if (isTie(numerator, denominator, 7)) continue;
      const [mantissa, exp] = f.toExponential(6).split('e') as [string, string];
      const { digits, exponent } = roundToSignificantDigits(numerator, denominator, 7);
      expect(digits).toBe(mantissa.replace('.', '').replace(/0+$/, '') || '0');
      expect(exponent).toBe(Number(exp));
      compared++;
    }
    expect(compared).toBeGreaterThan(39000);
  });

  it('thresholds between plain and scientific notation', () => {
    expect(fd(1234567890123456)).toBe('1.23456789012346E+15');
    expect(fd(999999999999999.5)).toBe('1E+15');
    expect(fd(0.000012345678901234567)).toBe('0.0000123456789012346');
    expect(fd(0.0001)).toBe('0.0001');
    expect(fs(1 / 3)).toBe('0.3333333');
    expect(fs(3.4e38)).toBe('3.4E+38');
    expect(fs(9999999.5)).toBe('1E+07');
    expect(fs(0.00001234567)).toBe('0.00001234567');
    expect(fs(16777216)).toBe('1.677722E+07');
  });

  it('decimal ties round half to even on the exact value', () => {
    // 0.5 at the 8th significant digit of a Single: 1.0000005 is not a binary32 value, but 2^24 + 3 → 16777219 → "1.677722E+07".
    expect(fs(16777218)).toBe('1.677722E+07');
    expect(fs(1.25)).toBe('1.25');
    expect(fd(0.000123456789012345)).toBe('0.000123456789012345');
    expect(fd(1.0000000000000025)).toBe('1');
    expect(fd(2.5e-6)).toBe('2.5E-06');
  });

  it('Str$ adds the sign position', () => {
    expect(call('str', I(5)).stringValue).toBe(' 5');
    expect(call('str', L(-5)).stringValue).toBe('-5');
    expect(call('str', D(-0.0)).stringValue).toBe(' 0');
    expect(call('str', S(0.1)).stringValue).toBe(' 0.1');
    expect(call('str', D(-1.5e-7)).stringValue).toBe('-1.5E-07');
    expect(call('str', B(255)).stringValue).toBe(' 255');
  });

  it("Hex$ and Oct$ are the 32-bit two's complement", () => {
    expect(call('hex', L(-1)).stringValue).toBe('FFFFFFFF');
    expect(call('hex', L(0)).stringValue).toBe('0');
    expect(call('hex', L(255)).stringValue).toBe('FF');
    expect(call('hex', L(-2147483648)).stringValue).toBe('80000000');
    expect(call('oct', L(-1)).stringValue).toBe('37777777777');
    expect(call('oct', L(0)).stringValue).toBe('0');
    expect(call('oct', L(8)).stringValue).toBe('10');
    expect(call('oct', L(-2147483648)).stringValue).toBe('20000000000');
  });
});
