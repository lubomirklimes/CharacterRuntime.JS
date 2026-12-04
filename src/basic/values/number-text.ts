// Translated from CharacterRuntime.NET (MIT).
//
// Exact decimal formatting (CharacterScript.md §11.3) and correctly rounded parsing of floating literals (§4.2) and number strings
// (§11.2). Everything is computed with integer arithmetic on the exact binary value; platform formatting and parsing (toString,
// toPrecision, Number(), parseFloat) are never used for script values.

import { bitLength, powerOfTen, toDouble, toRational } from './exact-real.js';

// ── formatting (§11.3) ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A Double with 15 significant digits by the rules of §11.3. */
export function formatDouble(value: number): string {
  return format(value, 15);
}

/** A Single (its binary32 value as a number) with 7 significant digits by the rules of §11.3. */
export function formatSingle(value: number): string {
  return format(value, 7);
}

function format(value: number, precision: number): string {
  if (value === 0 || !Number.isFinite(value)) return '0';               // rule 1: 0 and −0 (non-finite values are never script values)
  const { numerator, denominator, negative } = toRational(value);
  const { digits, exponent } = roundToSignificantDigits(numerator, denominator, precision);
  let out = negative ? '-' : '';                                         // rule 5
  const k = digits.length;
  if (exponent >= -5 && exponent < precision) {                          // rule 3: plain notation
    if (exponent < 0) out += '0.' + '0'.repeat(-exponent - 1) + digits;
    else if (k <= exponent + 1) out += digits + '0'.repeat(exponent + 1 - k);
    else out += digits.slice(0, exponent + 1) + '.' + digits.slice(exponent + 1);
  } else {                                                               // rule 4: scientific notation
    out += digits[0]!;
    if (k > 1) out += '.' + digits.slice(1);
    out += exponent < 0 ? 'E-' : 'E+';
    const magnitude = Math.abs(exponent);
    if (magnitude < 10) out += '0';
    out += String(magnitude);
  }
  return out;
}

/**
 * Rule 2: the exact positive value num/den rounded to `precision` significant decimal digits, half to even: the digits without
 * trailing zeros and the decimal exponent e of the first digit (value = d₁.d₂… × 10^e).
 */
export function roundToSignificantDigits(num: bigint, den: bigint, precision: number): { digits: string; exponent: number } {
  let k = decimalExponent(num, den);
  const shift = precision - 1 - k;
  let n = num, d = den;
  if (shift >= 0) n *= powerOfTen(shift);
  else d *= powerOfTen(-shift);
  let q = n / d;
  const twice = (n % d) << 1n;
  if (twice > d || (twice === d && (q & 1n) !== 0n)) q += 1n;
  if (q === powerOfTen(precision)) {
    q = powerOfTen(precision - 1);
    k += 1;
  }
  let digits = q.toString();
  let end = digits.length;
  while (end > 1 && digits.charCodeAt(end - 1) === 0x30) end--;
  digits = digits.slice(0, end);
  return { digits, exponent: k };
}

/** floor(log10(num/den)) for a positive rational, exactly. */
function decimalExponent(num: bigint, den: bigint): number {
  const binary = bitLength(num) - bitLength(den);                   // value in [2^(binary−1), 2^(binary+1))
  let k = Math.floor((binary - 1) * 0.30102999566398119521);
  while (!atLeastPowerOfTen(num, den, k)) k--;
  while (atLeastPowerOfTen(num, den, k + 1)) k++;
  return k;
}

function atLeastPowerOfTen(num: bigint, den: bigint, k: number): boolean {
  return k >= 0 ? num >= den * powerOfTen(k) : num * powerOfTen(-k) >= den;
}

// ── parsing ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The scanned form of a number: decimal (digits, a decimal point position, an exponent) or a 32-bit hex/octal value. Indexes are
 * UTF-16 offsets into the text (number syntax is ASCII, so a non-ASCII code unit simply ends the number).
 */
export interface NumberSyntax {
  length: number;
  negative: boolean;
  radix: boolean;
  radixValue: number;
  mantissaStart: number;
  mantissaEnd: number;
  pointIndex: number;
  exponentStart: number;
  exponentEnd: number;
}

function emptySyntax(): NumberSyntax {
  return { length: 0, negative: false, radix: false, radixValue: 0, mantissaStart: 0, mantissaEnd: 0, pointIndex: -1, exponentStart: 0, exponentEnd: 0 };
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function digitValue(c: number, radix: number): number {
  let d: number;
  if (c >= 0x30 && c <= 0x39) d = c - 0x30;
  else if (c >= 0x41 && c <= 0x46) d = c - 0x41 + 10;
  else if (c >= 0x61 && c <= 0x66) d = c - 0x61 + 10;
  else return -1;
  return d < radix ? d : -1;
}

/**
 * The longest prefix of `s` that is a number string of §11.2 without surrounding blanks: `[+|-] digits [. [digits]] | [+|-] .
 * digits`, then optionally `E|e [+|-] digits`; or `&H` with 1–8 hexadecimal digits; or `&O` with 1–11 octal digits (letters in either
 * case). Length 0 when no prefix is a number.
 */
export function scan(s: string, allowSign: boolean): NumberSyntax {
  let i = 0;
  const n = s.length;
  if (n >= 2 && s.charCodeAt(0) === 0x26) {
    const c1 = s.charCodeAt(1);
    if (c1 === 0x48 || c1 === 0x68 || c1 === 0x4f || c1 === 0x6f) {
      const hex = c1 === 0x48 || c1 === 0x68;
      const radix = hex ? 16 : 8, maxDigits = hex ? 8 : 11;
      let j = 2;
      let v = 0;                                                         // ≤ 8^11 − 1 < 2^33: exact in a double
      while (j < n && j - 2 < maxDigits) {
        const d = digitValue(s.charCodeAt(j), radix);
        if (d < 0) break;
        v = v * radix + d;
        j++;
      }
      if (j === 2) return emptySyntax();
      const r = emptySyntax();
      r.length = j;
      r.radix = true;
      r.radixValue = v;
      return r;
    }
  }
  let negative = false;
  if (allowSign && i < n && (s.charCodeAt(i) === 0x2b || s.charCodeAt(i) === 0x2d)) {
    negative = s.charCodeAt(i) === 0x2d;
    i++;
  }
  const mantissaStart = i;
  while (i < n && isDigit(s.charCodeAt(i))) i++;
  const intDigits = i - mantissaStart;
  let point = -1, fractionDigits = 0;
  if (i < n && s.charCodeAt(i) === 0x2e) {
    const afterPoint = i + 1;
    let j = afterPoint;
    while (j < n && isDigit(s.charCodeAt(j))) j++;
    fractionDigits = j - afterPoint;
    if (intDigits + fractionDigits > 0) {
      point = i;
      i = j;
    }
  }
  if (intDigits + fractionDigits === 0) return emptySyntax();
  const mantissaEnd = i;
  let exponentStart = 0, exponentEnd = 0;
  if (i < n && (s.charCodeAt(i) === 0x45 || s.charCodeAt(i) === 0x65)) {
    let j = i + 1;
    if (j < n && (s.charCodeAt(j) === 0x2b || s.charCodeAt(j) === 0x2d)) j++;
    const digitsStart = j;
    while (j < n && isDigit(s.charCodeAt(j))) j++;
    if (j > digitsStart) {
      exponentStart = i + 1;
      exponentEnd = j;
      i = j;
    }
  }
  return { length: i, negative, radix: false, radixValue: 0, mantissaStart, mantissaEnd, pointIndex: point, exponentStart, exponentEnd };
}

/** The number of significant decimal digits a conversion keeps (the rest only contributes a sticky digit); see `value`. */
export const maxSignificantDigits = 800;

/**
 * The value of a scanned number: decimal text correctly rounded to the nearest Double (ties to even; ±Infinity when it rounds beyond
 * the largest finite Double; a zero keeps the written sign); hexadecimal and octal as 32-bit two's complement (+Infinity for an octal
 * value above &O37777777777, which does not fit 32 bits).
 */
export function value(s: string, n: NumberSyntax): number {
  if (n.radix) return n.radixValue > 0xffffffff ? Infinity : n.radixValue | 0;
  // Significant digits and the decimal exponent of value = M × 10^E. At most `maxSignificantDigits` digits are kept, plus one sticky
  // digit 1 when any later digit is non-zero, so the cost is bounded independently of the text length. Every binary64 value and every
  // midpoint between adjacent binary64 values has at most 768 significant decimal digits, so the truncated text with the sticky digit
  // lies on the same side of every midpoint as the exact value: the result is bit-identical to the exact conversion of all digits.
  let digits = '';
  let significant = 0;                                                   // all significant digits, kept or not
  let sticky = false;
  let fractionDigits = 0;
  let afterPoint = false;
  let runStart = -1;                                                     // start of the current run of kept digits
  for (let i = n.mantissaStart; i < n.mantissaEnd; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x2e) {
      if (runStart >= 0) { digits += s.slice(runStart, i); runStart = -1; }
      afterPoint = true;
      continue;
    }
    if (significant === 0 && c === 0x30) {                               // leading zeros
      if (afterPoint) fractionDigits++;
      continue;
    }
    if (significant < maxSignificantDigits) {
      if (runStart < 0) runStart = i;
    } else {
      if (runStart >= 0) { digits += s.slice(runStart, i); runStart = -1; }
      if (c !== 0x30) sticky = true;
    }
    significant++;
    if (afterPoint) fractionDigits++;
  }
  if (runStart >= 0) digits += s.slice(runStart, n.mantissaEnd);
  let exponent = 0;
  if (n.exponentEnd > n.exponentStart) {
    let i = n.exponentStart;
    const negativeExponent = s.charCodeAt(i) === 0x2d;
    if (s.charCodeAt(i) === 0x2b || s.charCodeAt(i) === 0x2d) i++;
    for (; i < n.exponentEnd; i++) exponent = Math.min(exponent * 10 + (s.charCodeAt(i) - 0x30), 100_000_000);   // saturates
    if (negativeExponent) exponent = -exponent;
  }
  if (significant === 0) return n.negative ? -0 : 0;
  const magnitude = exponent - fractionDigits + significant;            // value in [10^(magnitude−1), 10^magnitude)
  if (magnitude > 310) return n.negative ? -Infinity : Infinity;
  if (magnitude < -330) return n.negative ? -0 : 0;
  if (sticky) digits += '1';
  const e = magnitude - digits.length;
  const m = BigInt(digits);
  return e >= 0 ? toDouble(m * powerOfTen(e), 1n, n.negative) : toDouble(m, powerOfTen(-e), n.negative);
}

function isBlank(c: number): boolean {
  return c === 0x20 || c === 0x09;
}

/** `text` without leading and trailing spaces and tabs. */
export function trimmedBlanks(text: string): string {
  let start = 0, end = text.length;
  while (start < end && isBlank(text.charCodeAt(start))) start++;
  while (end > start && isBlank(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/** A whole number string (§11.2: leading and trailing spaces and tabs removed first); undefined when the text is not one. */
export function parseNumberString(text: string): number | undefined {
  const s = trimmedBlanks(text);
  const n = scan(s, true);
  if (n.length === 0 || n.length !== s.length) return undefined;
  return value(s, n);
}

/** `Val` (§11.2): spaces, tabs, CR and LF are removed, then the longest number-string prefix is converted (0 when there is none). */
export function val(text: string): number {
  let compact = '';
  let runStart = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0a) {
      if (i > runStart) compact += text.slice(runStart, i);
      runStart = i + 1;
    }
  }
  if (runStart < text.length) compact += text.slice(runStart);
  const n = scan(compact, true);
  return n.length === 0 ? 0 : value(compact, n);
}

/**
 * A floating literal's text (§4.2): digits with a `.` and/or an exponent, no sign; plain digits are accepted too (decimal integer
 * literals above the Long range). undefined when the text is not such a literal or rounds to infinity.
 */
export function parseFloatLiteral(text: string): number | undefined {
  const n = scan(text, false);
  if (n.length === 0 || n.length !== text.length || n.radix) return undefined;
  const v = value(text, n);
  return Number.isFinite(v) ? v : undefined;
}
