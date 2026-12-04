// Translated from CharacterRuntime.NET (MIT).
//
// Exact arithmetic on binary floating-point values (CharacterScript.md §6.9 class 1): decomposition of a binary32/binary64 value into
// an integer times a power of two, and correctly rounded conversion of an exact non-negative rational to binary32 or binary64 (round to
// nearest, ties to even, with gradual underflow). Used by parsing (§4.2, §11.2), formatting (§11.3) and `Round` (§11.4); never platform
// formatting or parsing.

/** An IEEE format: precision in bits, the exponent of the smallest subnormal ulp, the largest ulp exponent of a finite value. */
export interface RealFormat {
  readonly precision: number;
  readonly minUlpExponent: number;
  readonly maxUlpExponent: number;
}

export const binary64: RealFormat = { precision: 53, minUlpExponent: -1074, maxUlpExponent: 971 };
export const binary32: RealFormat = { precision: 24, minUlpExponent: -149, maxUlpExponent: 104 };

const buffer = new ArrayBuffer(8);
const view = new DataView(buffer);

/** The IEEE 754 bit pattern of a double (unsigned 64-bit). */
export function doubleToBits(x: number): bigint {
  view.setFloat64(0, x);
  return view.getBigUint64(0);
}

/** The double with an IEEE 754 bit pattern. */
export function bitsToDouble(bits: bigint): number {
  view.setBigUint64(0, BigInt.asUintN(64, bits));
  return view.getFloat64(0);
}

/** The IEEE 754 bit pattern of a binary32 value (unsigned 32-bit). */
export function singleToBits(x: number): number {
  view.setFloat32(0, x);
  return view.getUint32(0);
}

/** The binary32 value with an IEEE 754 bit pattern (as a number). */
export function bitsToSingle(bits: number): number {
  view.setUint32(0, bits >>> 0);
  return view.getFloat32(0);
}

/** The number of bits of a non-negative bigint (0 for 0). */
export function bitLength(x: bigint): number {
  if (x === 0n) return 0;
  const hex = x.toString(16);
  return (hex.length - 1) * 4 + (32 - Math.clz32(parseInt(hex[0]!, 16)));
}

const powersOfTen: bigint[] = [1n];

/** 10^n as a bigint (n ≥ 0), cached. */
export function powerOfTen(n: number): bigint {
  if (n < powersOfTen.length) return powersOfTen[n]!;
  if (n > 4000) return 10n ** BigInt(n);
  let p = powersOfTen[powersOfTen.length - 1]!;
  for (let i = powersOfTen.length; i <= n; i++) {
    p *= 10n;
    powersOfTen.push(p);
  }
  return p;
}

/** |x| = mantissa × 2^exponent for a finite double (mantissa 0 for ±0). */
export function decompose(x: number): { mantissa: bigint; exponent: number; negative: boolean } {
  view.setFloat64(0, x);
  const hi = view.getUint32(0), lo = view.getUint32(4);
  const biased = (hi >>> 20) & 0x7ff;
  const fraction = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  const negative = hi >>> 31 !== 0;
  return biased === 0
    ? { mantissa: fraction, exponent: -1074, negative }
    : { mantissa: fraction | (1n << 52n), exponent: biased - 1075, negative };
}

/** The exact value of a finite double as numerator / denominator (the denominator a power of two). */
export function toRational(x: number): { numerator: bigint; denominator: bigint; negative: boolean } {
  const { mantissa, exponent, negative } = decompose(x);
  return exponent >= 0
    ? { numerator: mantissa << BigInt(exponent), denominator: 1n, negative }
    : { numerator: mantissa, denominator: 1n << BigInt(-exponent), negative };
}

/**
 * Rounds numerator / denominator (denominator > 0) to the format: the integer significand q (< 2^precision) and exponent e with the
 * rounded value q × 2^e, or `overflow` when the rounded value exceeds the largest finite value.
 */
export function round(numerator: bigint, denominator: bigint, format: RealFormat): { significand: bigint; exponent: number; overflow: boolean } {
  if (numerator === 0n) return { significand: 0n, exponent: 0, overflow: false };
  const p = format.precision;
  let estimate = bitLength(numerator) - bitLength(denominator) - p;
  if (estimate > format.maxUlpExponent + 2) return { significand: 0n, exponent: 0, overflow: true };
  if (estimate < format.minUlpExponent - 2) estimate = format.minUlpExponent - 2;
  let e = estimate;
  const limit = 1n << BigInt(p);
  let [q] = quotient(numerator, denominator, e);
  if (q >= limit) e += 1;
  else if (q < limit >> 1n && e > format.minUlpExponent) e -= 1;
  if (e < format.minUlpExponent) e = format.minUlpExponent;
  let comparison: number;
  [q, comparison] = quotient(numerator, denominator, e);
  if (comparison > 0 || (comparison === 0 && (q & 1n) !== 0n)) q += 1n;
  if (q === limit) {
    q >>= 1n;
    e += 1;
  }
  if (e > format.maxUlpExponent) return { significand: 0n, exponent: 0, overflow: true };
  return { significand: q, exponent: e, overflow: false };
}

/** floor(n / (d × 2^e)) and the comparison of the remainder with half the divisor (−1, 0, 1). */
function quotient(n: bigint, d: bigint, e: number): [bigint, number] {
  if (e >= 0) d <<= BigInt(e);
  else n <<= BigInt(-e);
  const q = n / d, r = n % d;
  const twice = r << 1n;
  return [q, twice < d ? -1 : twice > d ? 1 : 0];
}

/** The double nearest to ± numerator / denominator (ties to even); ±Infinity beyond the largest finite double. A zero keeps the sign. */
export function toDouble(numerator: bigint, denominator: bigint, negative: boolean): number {
  const { significand: q, exponent: e, overflow } = round(numerator, denominator, binary64);
  let magnitude: number;
  if (overflow) magnitude = Infinity;
  else if (q === 0n) magnitude = 0;
  else if (q < 1n << 52n) magnitude = bitsToDouble(q);                       // subnormal: e = −1074
  else magnitude = bitsToDouble((BigInt(e + 1075) << 52n) | (q & 0xfffffffffffffn));
  return negative ? -magnitude : magnitude;
}

/** The binary32 value nearest to ± numerator / denominator (ties to even); ±Infinity beyond the largest finite Single. */
export function toSingle(numerator: bigint, denominator: bigint, negative: boolean): number {
  const { significand, exponent: e, overflow } = round(numerator, denominator, binary32);
  let magnitude: number;
  if (overflow) magnitude = Infinity;
  else if (significand === 0n) magnitude = 0;
  else {
    const q = Number(significand);
    magnitude = q < 0x800000 ? bitsToSingle(q) : bitsToSingle((((e + 150) << 23) | (q & 0x7fffff)) >>> 0);
  }
  return negative ? -magnitude : magnitude;
}
