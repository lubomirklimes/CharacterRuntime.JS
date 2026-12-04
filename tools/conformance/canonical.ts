// The canonical value model, serialization and hash of conformance results (Conformance.md §3).
import { sha256Hex } from './sha256.js';

export type Value = null | boolean | number | string | Value[] | { [key: string]: Value };

/** A problem of the conformance infrastructure (never an expected outcome): `{"runnerError": code}`. */
export class ConformanceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const encoder = new TextEncoder();

/** The canonical rounding ⌊x + 0.5⌋, refusing non-finite values and values within 10⁻³ of a half. */
export function round(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > 9.0e15) throw new ConformanceError('non-finite', 'A trace quantity is not finite.');
  const fraction = value - Math.floor(value);
  if (Math.abs(fraction - 0.5) < 1e-3) throw new ConformanceError('rounding-tie', 'A trace quantity lies half-way between two integers.');
  return Math.floor(value + 0.5);
}

/** A real quantity in thousandths of its unit. */
export function milli(value: number): number {
  return round(value * 1000);
}

function writeString(out: string[], s: string): void {
  let text = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) {
      const n = s.charCodeAt(i + 1);
      if (c > 0xdbff || !(n >= 0xdc00 && n <= 0xdfff)) throw new ConformanceError('value-string', 'Unpaired surrogate in a canonical string.');
      text += s[i]! + s[i + 1]!;
      i++;
      continue;
    }
    if (c === 0x22) text += '\\"';
    else if (c === 0x5c) text += '\\\\';
    else if (c < 0x20) text += '\\u' + c.toString(16).padStart(4, '0');
    else text += s[i]!;
  }
  out.push(text + '"');
}

function write(out: string[], value: Value): void {
  if (value === null) out.push('null');
  else if (typeof value === 'boolean') out.push(value ? 'true' : 'false');
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new ConformanceError('value-type', 'Canonical numbers are integers.');
    out.push(String(value === 0 ? 0 : value));
  } else if (typeof value === 'string') writeString(out, value);
  else if (Array.isArray(value)) {
    out.push('[');
    value.forEach((item, i) => {
      if (i > 0) out.push(',');
      write(out, item);
    });
    out.push(']');
  } else {
    out.push('{');
    Object.keys(value).sort().forEach((key, i) => {
      if (i > 0) out.push(',');
      writeString(out, key);
      out.push(':');
      write(out, value[key]!);
    });
    out.push('}');
  }
}

/** The canonical serialization. */
export function serialize(value: Value): string {
  const out: string[] = [];
  write(out, value);
  return out.join('');
}

/** SHA-256 of the canonical UTF-8 bytes. */
export function hash(value: Value): string {
  return sha256Hex(encoder.encode(serialize(value)));
}

/** SHA-256 of bytes. */
export function sha256(bytes: Uint8Array | Uint8ClampedArray): string {
  return sha256Hex(bytes);
}

/** SHA-256 of UTF-8 text. */
export function sha256Text(text: string): string {
  return sha256Hex(encoder.encode(text));
}

/** Parses JSON text into the value model (numbers must be integers). */
export function parse(text: string): Value {
  const value = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.substring(1) : text) as Value;
  check(value);
  return value;
}

function check(value: Value): void {
  if (typeof value === 'number' && !Number.isInteger(value)) throw new ConformanceError('value-type', 'Numbers in conformance files are integers.');
  if (Array.isArray(value)) value.forEach(check);
  else if (value !== null && typeof value === 'object') Object.values(value).forEach(check);
}

/** The path of the first difference between two values, or null when they are equal. */
export function firstDifference(expected: Value, actual: Value, path = '$'): string | null {
  const isObject = (v: Value): v is { [key: string]: Value } => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObject(expected) && isObject(actual)) {
    for (const key of [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()) {
      if (!Object.hasOwn(expected, key)) return `${path}.${key}: unexpected member ${short(actual[key]!)}`;
      if (!Object.hasOwn(actual, key)) return `${path}.${key}: missing member (expected ${short(expected[key]!)})`;
      const d = firstDifference(expected[key]!, actual[key]!, `${path}.${key}`);
      if (d) return d;
    }
    return null;
  }
  if (Array.isArray(expected) && Array.isArray(actual)) {
    for (let i = 0; i < Math.min(expected.length, actual.length); i++) {
      const d = firstDifference(expected[i]!, actual[i]!, `${path}[${i}]`);
      if (d) return d;
    }
    if (expected.length === actual.length) return null;
    return expected.length > actual.length
      ? `${path}[${actual.length}]: missing item (expected ${short(expected[actual.length]!)}); ${expected.length} expected, ${actual.length} actual`
      : `${path}[${expected.length}]: unexpected item ${short(actual[expected.length]!)}; ${expected.length} expected, ${actual.length} actual`;
  }
  return serialize(expected) === serialize(actual) ? null : `${path}: expected ${short(expected)}, actual ${short(actual)}`;
}

function short(value: Value): string {
  const s = serialize(value);
  return s.length <= 200 ? s : s.substring(0, 200) + '…';
}
