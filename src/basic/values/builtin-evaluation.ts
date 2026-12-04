// Translated from CharacterRuntime.NET (MIT).
//
// The evaluation of the pure built-in functions (CharacterScript.md §11.1–§11.4). Arguments arrive with the parameter types documented
// on BuiltinFunction; a violation is an internal error (ScriptValueContractViolation).

import { toText, val } from './conversion-evaluation.js';
import { toDouble, toRational, toSingle, powerOfTen } from './exact-real.js';
import * as FdlibmPort from './fdlibm.js';
import { finiteDouble, finiteSingle, integerResult, trustedString } from './operator-evaluation.js';
import { mapCase } from './case-text.js';
import { countScalar, decode, replaceScalar, units } from './code-units.js';
import { checkLength, offset, scalarIndex, substring } from './scalar-text.js';
import { ScriptErrors, ScriptRuntimeError, ScriptValueContractViolation } from './script-errors.js';
import { ScriptScalarType, ScriptValue, scalarTypeName } from './script-value.js';
import type { BuiltinFunction } from './value-contracts.js';

const T = ScriptScalarType;

/** The trigonometric argument limit of §11.4 (decision D-14). */
export const trigonometricLimit = 500000.0;

function invalidCall(): ScriptRuntimeError {
  return new ScriptRuntimeError(ScriptErrors.invalidProcedureCall);
}

function long(v: number): ScriptValue {
  return ScriptValue.unchecked(T.long, v);
}

export function evaluate(fn: BuiltinFunction, a: readonly ScriptValue[]): ScriptValue {
  switch (fn) {
    // §11.1 Strings
    case 'len': count(a, 1); return long(scalarLength(a[0]!));
    case 'left': count(a, 2); return left(a[0]!, lng(a[1]!));
    case 'right': count(a, 2); return right(a[0]!, lng(a[1]!));
    case 'mid':
      if (a.length !== 2 && a.length !== 3) throw new ScriptValueContractViolation('Mid takes 2 or 3 arguments.');
      return mid(a[0]!, lng(a[1]!), a.length === 3 ? lng(a[2]!) : undefined);
    case 'inStr': count(a, 3); return long(inStr(lng(a[0]!), a[1]!, str(a[2]!)));
    case 'inStrRev': count(a, 3); return long(inStrRev(a[0]!, str(a[1]!), lng(a[2]!)));
    case 'uCase': count(a, 1); return caseMapped(a[0]!, true);
    case 'lCase': count(a, 1); return caseMapped(a[0]!, false);
    case 'trim': count(a, 1); return trustedString(trim(str(a[0]!), true, true));
    case 'lTrim': count(a, 1); return trustedString(trim(str(a[0]!), true, false));
    case 'rTrim': count(a, 1); return trustedString(trim(str(a[0]!), false, true));
    case 'space': { count(a, 1); const n = lng(a[0]!); return trustedString(repeated(n, ' '), n); }
    case 'stringOfString': {
      count(a, 2);
      const n = lng(a[0]!);
      const c = str(a[1]!);
      if (n < 0 || c.length === 0) throw invalidCall();
      return trustedString(repeated(n, firstScalar(c)), n);
    }
    case 'stringOfCode': {
      count(a, 2);
      const n = lng(a[0]!);
      const code = lng(a[1]!);
      if (n < 0) throw invalidCall();
      return trustedString(repeated(n, chr(code)), n);
    }
    case 'replace':
      count(a, 5);
      return replace(a[0]!, a[1]!, a[2]!, lng(a[3]!), lng(a[4]!));
    case 'asc': {
      count(a, 1);
      const s = str(a[0]!);
      if (s.length === 0) throw invalidCall();
      return long(s.codePointAt(0)!);
    }
    case 'chr': count(a, 1); return trustedString(chr(lng(a[0]!)), 1);

    // §11.2 Conversion and parsing
    case 'str': {
      count(a, 1);
      const v = a[0]!.numericValue;
      if (v === undefined) throw new ScriptValueContractViolation('Str takes a numeric argument.');
      const text = toText(a[0]!);
      return trustedString(v >= 0 ? ' ' + text : text);                  // −0 ≥ 0: Str$(-0) = " 0"
    }
    case 'val': count(a, 1); return val(str(a[0]!));
    case 'hex': count(a, 1); return trustedString(radixText(lng(a[0]!) >>> 0, 16));
    case 'oct': count(a, 1); return trustedString(radixText(lng(a[0]!) >>> 0, 8));

    // §11.4 Mathematics
    case 'abs': count(a, 1); return abs(a[0]!);
    case 'sgn': {
      count(a, 1);
      const v = a[0]!.numericValue;
      if (v === undefined) throw new ScriptValueContractViolation('Sgn takes a numeric argument.');
      return ScriptValue.unchecked(T.integer, v > 0 ? 1 : v < 0 ? -1 : 0);
    }
    case 'int': count(a, 1); return integral(a[0]!, true);
    case 'fix': count(a, 1); return integral(a[0]!, false);
    case 'round': count(a, 2); return round(a[0]!, lng(a[1]!));
    case 'sqr': {
      count(a, 1);
      const x = dbl(a[0]!);
      if (x < 0) throw invalidCall();
      return finiteDouble(Math.sqrt(x));                                 // IEEE 754 square root, correctly rounded (−0 → −0)
    }
    case 'sin': count(a, 1); return finiteDouble(FdlibmPort.sin(trigonometricArgument(a[0]!)));
    case 'cos': count(a, 1); return finiteDouble(FdlibmPort.cos(trigonometricArgument(a[0]!)));
    case 'tan': {
      count(a, 1);
      const r = FdlibmPort.tan(trigonometricArgument(a[0]!));
      if (!Number.isFinite(r)) throw new ScriptRuntimeError(ScriptErrors.overflow);   // never happens for |x| ≤ 500,000 (V-7)
      return finiteDouble(r);
    }
    case 'atn': count(a, 1); return finiteDouble(FdlibmPort.atan(dbl(a[0]!)));
    case 'log': {
      count(a, 1);
      const x = dbl(a[0]!);
      if (x <= 0) throw invalidCall();
      return finiteDouble(FdlibmPort.log(x));
    }
    case 'exp': {
      count(a, 1);
      const r = FdlibmPort.exp(dbl(a[0]!));
      if (!Number.isFinite(r)) throw new ScriptRuntimeError(ScriptErrors.overflow);
      return finiteDouble(r);
    }
    default:
      throw new ScriptValueContractViolation(`Unknown built-in function ${String(fn)}.`);
  }
}

// ── argument access (contract checks) ──────────────────────────────────────────────────────────────────────────────────────────

function count(a: readonly ScriptValue[], n: number): void {
  if (a.length !== n) throw new ScriptValueContractViolation(`The built-in takes ${n} argument(s), not ${a.length}.`);
}

function str(v: ScriptValue): string {
  const s = v.stringValue;
  if (s === undefined) throw new ScriptValueContractViolation(`A String argument is required, not ${scalarTypeName(v.type)}.`);
  return s;
}

/** A String argument's length in scalar values (cached on the value). */
function scalarLength(v: ScriptValue): number {
  const n = v.stringLength;
  if (n === undefined) throw new ScriptValueContractViolation(`A String argument is required, not ${scalarTypeName(v.type)}.`);
  return n;
}

function lng(v: ScriptValue): number {
  const n = v.longValue;
  if (n === undefined) throw new ScriptValueContractViolation(`A Long argument is required, not ${scalarTypeName(v.type)}.`);
  return n;
}

function dbl(v: ScriptValue): number {
  const d = v.doubleValue;
  if (d === undefined) throw new ScriptValueContractViolation(`A Double argument is required, not ${scalarTypeName(v.type)}.`);
  return d;
}

// ── §11.1 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}

/** The first scalar of a non-empty well-formed string. */
function firstScalar(s: string): string {
  return s.slice(0, isHighSurrogate(s.charCodeAt(0)) ? 2 : 1);
}

function left(v: ScriptValue, n: number): ScriptValue {
  if (n < 0) throw invalidCall();
  const s = str(v), total = scalarLength(v);
  return n >= total ? v : trustedString(substring(s, 0, n, total), n);
}

function right(v: ScriptValue, n: number): ScriptValue {
  if (n < 0) throw invalidCall();
  const s = str(v), total = scalarLength(v);
  return n >= total ? v : trustedString(s.slice(offset(s, total - n, total)), n);
}

function mid(v: ScriptValue, start: number, count: number | undefined): ScriptValue {
  if (start < 1 || (count ?? 0) < 0) throw invalidCall();
  const s = str(v), total = scalarLength(v);
  if (start > total) return trustedString('', 0);
  const rest = total - (start - 1);
  const n = count === undefined || count > rest ? rest : count;
  return trustedString(substring(s, start - 1, n, total), n);
}

function inStr(start: number, v: ScriptValue, find: string): number {
  if (start < 1) throw invalidCall();
  const s = str(v), total = scalarLength(v);
  if (start > total) return 0;                                           // also an empty s
  if (find.length === 0) return start;
  const hit = s.indexOf(find, offset(s, start - 1, total));             // ordinal UTF-16 match = whole scalars (well-formed)
  return hit < 0 ? 0 : scalarIndex(s, hit, total) + 1;
}

function inStrRev(v: ScriptValue, find: string, start: number): number {
  if (start !== -1 && start < 1) throw invalidCall();
  const s = str(v), total = scalarLength(v);
  if (total === 0) return 0;
  if (start === -1) start = total;
  if (start > total) return 0;
  if (find.length === 0) return start;
  // The occurrence must end at or before the scalar `start`: search in the first `start` scalars.
  const end = offset(s, start, total);
  if (find.length > end) return 0;
  const hit = s.lastIndexOf(find, end - find.length);
  return hit < 0 ? 0 : scalarIndex(s, hit, total) + 1;
}

/** The simple case mapping keeps the scalar length (case-text.ts), and an unchanged string is the argument itself. */
function caseMapped(v: ScriptValue, upper: boolean): ScriptValue {
  const s = str(v);
  const mapped = mapCase(s, upper);
  return mapped === s ? v : trustedString(mapped, scalarLength(v));
}

function trim(s: string, leading: boolean, trailing: boolean): string {
  let start = 0, end = s.length;
  if (leading) while (start < end && s.charCodeAt(start) === 0x20) start++;
  if (trailing) while (end > start && s.charCodeAt(end - 1) === 0x20) end--;
  return s.slice(start, end);
}

/** `n` copies of one scalar; error 5 for n < 0, error 14 above 65,536 scalars. */
function repeated(n: number, scalar: string): string {
  if (n < 0) throw invalidCall();
  checkLength(n);
  return scalar.repeat(n);
}

function chr(code: number): string {
  if (code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw invalidCall();
  return String.fromCodePoint(code);
}

function replace(v: ScriptValue, findValue: ScriptValue, replacementValue: ScriptValue, start: number, count: number): ScriptValue {
  if (start < 1 || count < -1) throw invalidCall();
  const s = str(v), find = str(findValue), replacement = str(replacementValue), total = scalarLength(v);
  if (start > total) return trustedString('', 0);                        // start past the end
  const restLength = total - (start - 1);
  const rest = trustedString(s.slice(offset(s, start - 1, total)), restLength);
  if (find.length === 0 || count === 0) return rest;
  const text = rest.stringValue!;
  if (text.indexOf(find) < 0) return rest;
  // Non-overlapping occurrences from left to right; ordinal UTF-16 matching of well-formed strings matches whole scalars. An
  // occurrence takes at least one code unit, so a count of at least text.length is no limit.
  const limit = count !== -1 && count < text.length ? count : -1;
  const replacementLength = scalarLength(replacementValue), findLength = scalarLength(findValue);
  // A one-scalar `find` with many occurrences: one pass to count them, one to write the result's code units.
  if (findLength === 1 && text.length >= 1024) {
    const first = find.charCodeAt(0), second = find.length === 2 ? find.charCodeAt(1) : -1;
    const hits = countScalar(text, first, second, limit);
    const n = restLength + hits * (replacementLength - 1);
    checkLength(n);
    if (hits >= text.length >> 4) {
      const out = new Uint16Array(text.length + hits * (replacement.length - find.length));
      replaceScalar(text, first, second, hits, units(replacement), out);
      return trustedString(decode(out), n);
    }
  }
  // Otherwise String.prototype.split with the string separator (ordinal). With a count, the split stops after count + 1 pieces, and
  // the last piece is then extended to the end of the text.
  const pieces = limit === -1 ? text.split(find) : text.split(find, limit + 1);
  const hits = pieces.length - 1;
  if (limit !== -1 && hits === limit) {
    let consumed = limit * find.length;
    for (let i = 0; i < limit; i++) consumed += pieces[i]!.length;
    pieces[limit] = text.slice(consumed);
  }
  const n = restLength + hits * (replacementLength - findLength);
  checkLength(n);
  return trustedString(pieces.join(replacement), n);
}

// ── §11.2 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** An unsigned 32-bit integer in base 16 (uppercase) or 8, without leading zeros. */
function radixText(v: number, radix: 16 | 8): string {
  const digits = '0123456789ABCDEF';
  if (v === 0) return '0';
  let out = '';
  while (v !== 0) {
    out = digits[v % radix]! + out;
    v = Math.floor(v / radix);
  }
  return out;
}

// ── §11.4 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

function abs(x: ScriptValue): ScriptValue {
  switch (x.type) {
    case T.byte: return x;
    case T.integer:
    case T.long: return integerResult(x.type, Math.abs(x.exactInteger!));
    case T.single: return finiteSingle(Math.abs(x.singleValue!));
    case T.double: return finiteDouble(Math.abs(x.doubleValue!));
    default: throw new ScriptValueContractViolation('Abs takes a numeric argument.');
  }
}

function integral(x: ScriptValue, floor: boolean): ScriptValue {
  switch (x.type) {
    case T.byte:
    case T.integer:
    case T.long: return x;
    // The integral part of a binary32 value is a binary32 value: exact, and a zero keeps the sign of x.
    case T.single: return finiteSingle(floor ? Math.floor(x.singleValue!) : Math.trunc(x.singleValue!));
    case T.double: return finiteDouble(floor ? Math.floor(x.doubleValue!) : Math.trunc(x.doubleValue!));
    default: throw new ScriptValueContractViolation('Int and Fix take a numeric argument.');
  }
}

/**
 * §11.4 `Round(x, digits)`: the exact x × 10^digits rounded half to even, then the value of the result type nearest to that integer ÷
 * 10^digits. A zero result keeps the sign of x (as `Int` and `Fix` do).
 */
function round(x: ScriptValue, digits: number): ScriptValue {
  if (digits < 0 || digits > 15) throw invalidCall();
  if (x.isInteger) return x;
  const v = x.numericValue;
  if (v === undefined) throw new ScriptValueContractViolation('Round takes a numeric argument.');
  if (v === 0) return x;
  const { numerator, denominator, negative } = toRational(v);
  const scale = powerOfTen(digits);
  const n = numerator * scale;
  let q = n / denominator;
  const twice = (n % denominator) << 1n;
  if (twice > denominator || (twice === denominator && (q & 1n) !== 0n)) q += 1n;
  // The nearest value of the result type never exceeds |x| rounded up within the format, so it is finite; checked anyway.
  if (x.type === T.single) {
    const f = toSingle(q, scale, negative);
    if (!Number.isFinite(f)) throw new ScriptRuntimeError(ScriptErrors.overflow);
    return finiteSingle(f);
  }
  const d = toDouble(q, scale, negative);
  if (!Number.isFinite(d)) throw new ScriptRuntimeError(ScriptErrors.overflow);
  return finiteDouble(d);
}

function trigonometricArgument(x: ScriptValue): number {
  const v = dbl(x);
  if (!(Math.abs(v) <= trigonometricLimit)) throw invalidCall();
  return v;
}
