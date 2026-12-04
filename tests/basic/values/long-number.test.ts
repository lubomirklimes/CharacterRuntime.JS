import { describe, expect, it } from 'vitest';
import { ScriptConversions, ScriptScalarType, ScriptValue } from '../../../src/basic/values/index.js';
import { bitsToDouble, doubleToBits, powerOfTen, toDouble, toRational } from '../../../src/basic/values/exact-real.js';

// Number-string parsing is bounded in the digit count (at most 800 significant digits plus a sticky digit) and stays bit-identical to
// the exact conversion of every digit.

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** The exact conversion of all digits: `digits` × 10^exponent. */
function exact(digits: string, exponent: number): number {
  const m = BigInt(digits);
  return exponent >= 0 ? toDouble(m * powerOfTen(exponent), 1n, false) : toDouble(m, powerOfTen(-exponent), false);
}

describe('long number strings', () => {
  it('random long strings match the exact conversion', () => {
    const r = rng(20261203);
    const int = (lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo));
    for (let i = 0; i < 200; i++) {
      const count = int(790, 2600);
      let digits = '';
      for (let k = 0; k < count; k++) digits += String(int(0, 10));
      if (digits[0] === '0') digits = '1' + digits.slice(1);
      if (i % 5 === 1) digits = digits.slice(0, 800) + '0'.repeat(Math.max(0, count - 800));
      if (i % 5 === 2 && count > 802) digits = digits.slice(0, 800) + '0'.repeat(count - 801) + '3';
      const exponent = int(-330 - count, 309 - count);
      const text = digits + 'E' + exponent;
      expect(doubleToBits(ScriptConversions.parseNumberString(text)!), text.slice(0, 30)).toBe(doubleToBits(exact(digits, exponent)));
    }
  });

  it('midpoints perturbed beyond digit 800', () => {
    const r = rng(77);
    const big = (lo: bigint, hi: bigint): bigint => lo + (BigInt(Math.floor(r() * 2 ** 26)) * BigInt(Math.floor(r() * 2 ** 26)) * 4096n + BigInt(Math.floor(r() * 4096))) % (hi - lo);
    for (let i = 0; i < 120; i++) {
      const bitsOf = i % 3 === 0 ? big(1n, 0x0010000000000000n) : i % 3 === 1 ? big(0x0010000000000000n, 0x7fefffffffffffffn) : big(0x3c00000000000000n, 0x4400000000000000n);
      const d = bitsToDouble(bitsOf), up = bitsToDouble(bitsOf + 1n);
      const a = toRational(d), b = toRational(up);
      const mid = a.numerator * b.denominator + b.numerator * a.denominator, midDen = 2n * a.denominator * b.denominator;
      const k = midDen.toString(2).length - 1;
      let text = (mid * 5n ** BigInt(k)).toString();
      let scale = -k;
      while (text.length > 1 && text.endsWith('0')) { text = text.slice(0, -1); scale++; }
      expect(text.length).toBeLessThanOrEqual(768);
      const pad = 801 - text.length + Math.floor(r() * 1200);
      const padded = BigInt(text) * powerOfTen(pad);
      const exponent = scale - pad;
      const evenSide = (bitsOf & 1n) === 0n ? d : up;
      for (const [digits, expected] of [[padded - 1n, d], [padded, evenSide], [padded + 1n, up]] as const) {
        const v = ScriptConversions.parseNumberString(digits.toString() + 'E' + exponent)!;
        expect(doubleToBits(v)).toBe(doubleToBits(expected));
      }
    }
  });

  it('long strings parse in bounded time', () => {
    const sevens = '7'.repeat(65000);
    const texts = [
      '0.' + sevens, sevens, '1' + '0'.repeat(64999) + '1', '.' + sevens + 'E-200', '9'.repeat(300) + '.' + '9'.repeat(64700),
      sevens + 'E-65200',
    ];
    for (const text of texts) {
      const start = performance.now();
      for (let i = 0; i < 5; i++) {
        ScriptConversions.parseNumberString(text);
        try { ScriptConversions.val(text); } catch { /* error 6 */ }
        try { ScriptConversions.explicit(ScriptValue.string(text), ScriptScalarType.long); } catch { /* error 6 */ }
      }
      expect((performance.now() - start) / 5).toBeLessThan(100);
    }
    expect(ScriptConversions.parseNumberString('0.' + sevens)).toBe(7 / 9);
    expect(ScriptConversions.parseNumberString(sevens)).toBe(Infinity);
  });
});
