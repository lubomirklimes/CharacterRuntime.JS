// Linear walks over the Unicode scalar values of well-formed UTF-16 strings.
//
// These loops run over strings of up to 131,072 code units, so V8 usually compiles them on-stack (OSR) during their first long call.
// Code that runs only after such a loop then has no type feedback, and the optimized code deoptimizes on reaching it — on every later
// call too, because the cached OSR code is reused (observed with Node 22: hundreds of times slower walks). So each walk does all its
// arithmetic inside the loop body on every iteration, branches only between constants, and returns its loop variable directly;
// callers do any further arithmetic.

/** The number of scalars in the code units [from, to) of a well-formed string; `from` and `to` are scalar boundaries. */
export function countScalars(s: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; n++) i += (s.charCodeAt(i) & 0xfc00) === 0xd800 ? 2 : 1;
  return n;
}

/** The UTF-16 offset `count` scalars after the scalar boundary `from`, stopping at the end of the string. */
export function forward(s: string, from: number, count: number): number {
  let o = from;
  for (let i = 0; i < count && o < s.length; i++) o += (s.charCodeAt(o) & 0xfc00) === 0xd800 ? 2 : 1;
  return o;
}

/** The UTF-16 offset `count` scalars before the scalar boundary `to`, stopping at the start of the string. */
export function backward(s: string, to: number, count: number): number {
  let o = to;
  for (let i = 0; i < count && o > 0; i++) o -= (s.charCodeAt(o - 1) & 0xfc00) === 0xdc00 ? 2 : 1;
  return o;
}

/** The code units compared natively at once when looking for the first difference. */
const CHUNK = 1024;

/** The length of the longest common prefix of `a` and `b` within their first `n` code units (n ≤ both lengths). */
export function commonPrefix(a: string, b: string, n: number): number {
  const from = equalChunks(a, b, n);
  return equalUnits(a, b, from, Math.min(from + CHUNK, n));
}

/** The start of the first CHUNK-sized block of [0, n) that differs (native string equality), or of the incomplete last block. */
function equalChunks(a: string, b: string, n: number): number {
  let i = 0;
  while (i + CHUNK <= n && a.slice(i, i + CHUNK) === b.slice(i, i + CHUNK)) i += CHUNK;
  return i;
}

/** The first offset in [from, to) where `a` and `b` differ, or `to`. */
function equalUnits(a: string, b: string, from: number, to: number): number {
  let i = from;
  while (i < to && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}
