// Strings built from UTF-16 code units in typed arrays, for the string built-ins that produce one output unit (or a fixed number) per
// input unit: building a 65,536-scalar result this way avoids an array of code points or of tens of thousands of small strings.
//
// The loops take care of V8's on-stack replacement as scalar-scan.ts describes: they return their loop variable directly.

/** The code units passed to String.fromCharCode at once (when there is no little-endian UTF-16 TextDecoder). */
const CHUNK = 8192;

/** A UTF-16 decoder of Uint16Array memory, when the platform has one and is little-endian; a leading U+FEFF is kept (ignoreBOM). */
const utf16: TextDecoder | undefined =
  typeof TextDecoder === 'function' && new Uint8Array(Uint16Array.of(1).buffer)[0] === 1
    ? new TextDecoder('utf-16le', { ignoreBOM: true })
    : undefined;

/** The string of well-formed UTF-16 code units (the decoder never meets an unpaired surrogate, so it replaces nothing). */
export function decode(units: Uint16Array): string {
  if (utf16 !== undefined) return utf16.decode(units);
  const parts: string[] = [];
  for (let i = 0; i < units.length; i += CHUNK) parts.push(String.fromCharCode.apply(null, units.subarray(i, i + CHUNK) as unknown as number[]));
  return parts.join('');
}

// A one-scalar `find` is given by its code units: `first`, and `second` for a supplementary scalar (−1 for a BMP scalar). In a well-formed
// text a match of a BMP scalar (not a surrogate) or of a high surrogate followed by the low one is always a whole scalar.

/** The occurrences of a one-scalar `find` in `text`, at most `limit` of them (−1: all). */
export function countScalar(text: string, first: number, second: number, limit: number): number {
  return second < 0 ? countUnit(text, first, limit) : countPair(text, first, second, limit);
}

function countUnit(text: string, unit: number, limit: number): number {
  let n = 0;
  for (let i = 0; i < text.length && n !== limit; i++) n += text.charCodeAt(i) === unit ? 1 : 0;
  return n;
}

function countPair(text: string, high: number, low: number, limit: number): number {
  let n = 0;
  for (let i = 0; i < text.length && n !== limit; i++) {
    if (text.charCodeAt(i) === high && text.charCodeAt(i + 1) === low) {
      n++;
      i++;
    }
  }
  return n;
}

/**
 * Writes `text` into `out` with the first `hits` occurrences of a one-scalar `find` replaced by the code units `replacement` (`out` has
 * the length of the result).
 */
export function replaceScalar(text: string, first: number, second: number, hits: number, replacement: Uint16Array, out: Uint16Array): number {
  if (second < 0 && replacement.length === 1) return substituteUnit(text, first, hits, replacement[0]!, out);
  return splice(text, first, second, hits, replacement, out);
}

/** A BMP `find` and a one-unit replacement: the result has the code units of `text`, so the offsets are the same. */
function substituteUnit(text: string, unit: number, hits: number, replacement: number, out: Uint16Array): number {
  let i = 0;
  for (let k = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const hit = c === unit && k < hits;
    out[i] = hit ? replacement : c;
    k += hit ? 1 : 0;
  }
  return i;
}

function splice(text: string, first: number, second: number, hits: number, replacement: Uint16Array, out: Uint16Array): number {
  const extra = second < 0 ? 0 : 1;                                     // the code units of `find` after the first
  let i = 0;
  for (let o = 0, k = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === first && k < hits && (second < 0 || text.charCodeAt(i + 1) === second)) {
      if (replacement.length === 1) out[o] = replacement[0]!;
      else for (let j = 0; j < replacement.length; j++) out[o + j] = replacement[j]!;
      o += replacement.length;
      i += extra;
      k++;
    } else {
      out[o] = c;
      o++;
    }
  }
  return i;
}

/** The code units of a string. */
export function units(s: string): Uint16Array {
  const out = new Uint16Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
