// Translated from CharacterRuntime.NET (MIT).
//
// Strings as sequences of Unicode scalar values (CharacterScript.md §6.1, §11.1) on top of JavaScript's UTF-16 strings. Script strings
// are well-formed UTF-16 (ScriptValue.string rejects unpaired surrogates), so every surrogate is half of a pair, and ordinal UTF-16
// matching (indexOf, lastIndexOf, ===) of well-formed strings matches whole scalars. Lengths, positions and comparisons are by scalar.

import { backward, commonPrefix, countScalars, forward } from './scalar-scan.js';
import { ScriptRuntimeError, ScriptErrors } from './script-errors.js';

export { isWellFormedText as isWellFormed } from './script-value.js';

/** The maximum length of a String in scalar values (§6.1, error 14 above it). */
export const maxLength = 65536;

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}

/** The number of scalar values of a well-formed string (a String value caches it: `ScriptValue.stringLength`). */
export function length(s: string): number {
  return countScalars(s, 0, s.length);
}

/** The scalar values of a well-formed string as code points. */
export function scalars(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isHighSurrogate(c) && i + 1 < s.length) {
      out.push(((c - 0xd800) << 10) + (s.charCodeAt(i + 1) - 0xdc00) + 0x10000);
      i++;
    } else {
      out.push(c);
    }
  }
  return out;
}

/** A string from code points that are scalar values (surrogate code points and values above U+10FFFF are skipped). */
export function fromScalars(codes: ArrayLike<number>): string {
  let out = '';
  const chunk: number[] = [];
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!;
    if (c < 0 || c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) continue;
    chunk.push(c);
    if (chunk.length === 4096) {
      out += String.fromCodePoint(...chunk);
      chunk.length = 0;
    }
  }
  return chunk.length > 0 ? out + String.fromCodePoint(...chunk) : out;
}

// The positions below take the string's scalar length `total` when it is known (`ScriptValue.stringLength`; −1 otherwise): a string
// without surrogates, or of supplementary scalars only, needs no walk, and other strings are walked from the nearer end.

/** The UTF-16 offset of the scalar with the 0-based index `scalarIndex` (s.length when it is at or past the end). */
export function offset(s: string, scalarIndex: number, total = -1): number {
  if (scalarIndex <= 0) return 0;
  if (total >= 0) {
    if (scalarIndex >= total) return s.length;
    if (total === s.length) return scalarIndex;
    if (total * 2 === s.length) return scalarIndex * 2;
    if (scalarIndex > total >> 1) return backward(s, s.length, total - scalarIndex);
  }
  return forward(s, 0, scalarIndex);
}

/** The 0-based scalar index of a UTF-16 offset that starts a scalar. */
export function scalarIndex(s: string, utf16Offset: number, total = -1): number {
  if (total >= 0) {
    if (total === s.length) return utf16Offset;
    if (total * 2 === s.length) return utf16Offset >> 1;
    if (utf16Offset > s.length >> 1) return total - countScalars(s, utf16Offset, s.length);
  }
  return countScalars(s, 0, utf16Offset);
}

/** The scalars from the 0-based index `start`, at most `count` of them. */
export function substring(s: string, start: number, count: number, total = -1): string {
  if (count <= 0) return '';
  const from = offset(s, start, total);
  return s.slice(from, total < 0 ? forward(s, from, count) : offset(s, Math.max(start, 0) + count, total));
}

/**
 * Binary comparison by Unicode scalar values, element by element; a proper prefix is smaller (§6.5). UTF-16 code-unit order differs
 * from scalar order when a supplementary scalar meets U+E000…U+FFFF, so surrogate pairs are decoded. −1, 0 or 1.
 */
export function compare(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  const i = commonPrefix(a, b, n);
  if (i === n) return a.length < b.length ? -1 : 1;                    // a ≠ b, so one is a proper prefix of the other
  // The first differing code units are at the same offset i of two well-formed strings: either both start a scalar there, or both
  // are the low surrogates of pairs with the same high surrogate (which compare as the scalars do).
  const x = a.charCodeAt(i), y = b.charCodeAt(i);
  return scalarRank(x) < scalarRank(y) ? -1 : 1;
}

/** A code unit's position in scalar order: surrogates (which start or continue scalars above U+FFFF) sort after U+E000…U+FFFF. */
function scalarRank(c: number): number {
  return c >= 0xd800 && c <= 0xdfff ? c + 0x10000 : c;
}

/** Exact scalar equality (not canonical equivalence). */
export function equal(a: string, b: string): boolean {
  return a === b;
}

/** Error 14 when a result would exceed `maxLength` scalar values. */
export function checkLength(scalarCount: number): void {
  if (scalarCount > maxLength) throw new ScriptRuntimeError(ScriptErrors.outOfStringSpace);
}
