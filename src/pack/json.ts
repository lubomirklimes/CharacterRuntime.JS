// The manifest's strict JSON reader (CharacterPack.md §5.1), the RFC 8259 check of `application/json` resources (§8) and the canonical
// serialization behind the package digest (§11.2, Conformance.md §3.2).
import { sha256Hex } from './sha256.js';

/** A JSON value of the manifest profile: null, a boolean, a 64-bit integer, a string, a list or an object with unique keys. */
export type JValue =
  | { readonly kind: 'null' }
  | { readonly kind: 'boolean'; readonly value: boolean }
  | { readonly kind: 'integer'; readonly value: bigint }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'array'; readonly items: readonly JValue[] }
  | JObject;

/** An object: members in document order and a lookup by key. */
export interface JObject {
  readonly kind: 'object';
  readonly members: readonly (readonly [string, JValue])[];
  readonly lookup: ReadonlyMap<string, JValue>;
}

/** `a boolean`, `an object`, …: for messages. */
export function kindName(value: JValue): string {
  switch (value.kind) {
    case 'null': return 'null';
    case 'boolean': return 'a boolean';
    case 'integer': return 'an integer';
    case 'string': return 'a string';
    case 'array': return 'an array';
    default: return 'an object';
  }
}

/** Thrown by {@link parseStrictJson} (becomes `manifest-syntax`). */
export class JsonSyntaxError extends Error {}

/** True for strictly valid UTF-8: no overlong forms, no surrogates, nothing above U+10FFFF, no truncated sequence. */
export function isValidUtf8(b: Uint8Array): boolean {
  const n = b.length;
  let i = 0;
  while (i < n) {
    const c = b[i]!;
    if (c < 0x80) { i++; continue; }
    if (c >= 0xc2 && c <= 0xdf) {
      if (i + 1 >= n || (b[i + 1]! & 0xc0) !== 0x80) return false;
      i += 2;
    } else if (c >= 0xe0 && c <= 0xef) {
      if (i + 2 >= n) return false;
      const c1 = b[i + 1]!;
      const lo = c === 0xe0 ? 0xa0 : 0x80, hi = c === 0xed ? 0x9f : 0xbf;
      if (c1 < lo || c1 > hi || (b[i + 2]! & 0xc0) !== 0x80) return false;
      i += 3;
    } else if (c >= 0xf0 && c <= 0xf4) {
      if (i + 3 >= n) return false;
      const c1 = b[i + 1]!;
      const lo = c === 0xf0 ? 0x90 : 0x80, hi = c === 0xf4 ? 0x8f : 0xbf;
      if (c1 < lo || c1 > hi || (b[i + 2]! & 0xc0) !== 0x80 || (b[i + 3]! & 0xc0) !== 0x80) return false;
      i += 4;
    } else return false;
  }
  return true;
}

const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });
const INT64_MIN = -(2n ** 63n), INT64_MAX = 2n ** 63n - 1n;

function isWhitespace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
}

/**
 * RFC 8259 over strictly valid UTF-8 without a byte-order mark; nesting depth at most `maxDepth` (an object or array at the top is
 * depth 1); duplicate keys refused; numbers are integers in the 64-bit signed range without fraction or exponent; `\u` escapes must
 * form Unicode scalar values (no unpaired surrogate). Throws {@link JsonSyntaxError}.
 */
export function parseStrictJson(text: Uint8Array, maxDepth: number): JValue {
  if (text.length >= 3 && text[0] === 0xef && text[1] === 0xbb && text[2] === 0xbf) throw new JsonSyntaxError('The manifest starts with a byte-order mark.');
  if (!isValidUtf8(text)) throw new JsonSyntaxError('The manifest is not valid UTF-8.');
  const parser = new StrictJson(text, maxDepth);
  parser.skipWhitespace();
  const value = parser.readValue(0);
  parser.skipWhitespace();
  if (parser.pos !== text.length) throw parser.error('Unexpected data after the JSON value');
  return value;
}

class StrictJson {
  pos = 0;
  constructor(private readonly text: Uint8Array, private readonly maxDepth: number) {}

  error(message: string): JsonSyntaxError {
    return new JsonSyntaxError(`${message} at byte ${this.pos}.`);
  }

  skipWhitespace(): void {
    while (this.pos < this.text.length && isWhitespace(this.text[this.pos]!)) this.pos++;
  }

  private peek(): number {
    if (this.pos >= this.text.length) throw this.error('Unexpected end of the JSON text');
    return this.text[this.pos]!;
  }

  readValue(depth: number): JValue {
    const c = this.peek();
    switch (c) {
      case 0x7b: return this.readObject(depth + 1);
      case 0x5b: return this.readArray(depth + 1);
      case 0x22: return { kind: 'string', value: this.readString() };
      case 0x74: this.literal('true'); return { kind: 'boolean', value: true };
      case 0x66: this.literal('false'); return { kind: 'boolean', value: false };
      case 0x6e: this.literal('null'); return { kind: 'null' };
      default:
        if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return this.readInteger();
        throw this.error('Unexpected character');
    }
  }

  private literal(word: string): void {
    for (let i = 0; i < word.length; i++)
      if (this.text[this.pos + i] !== word.charCodeAt(i)) throw this.error('Invalid literal');
    this.pos += word.length;
  }

  private readObject(depth: number): JValue {
    if (depth > this.maxDepth) throw this.error(`Nesting deeper than ${this.maxDepth}`);
    this.pos++;
    const members: (readonly [string, JValue])[] = [];
    const lookup = new Map<string, JValue>();
    this.skipWhitespace();
    if (this.peek() === 0x7d) {
      this.pos++;
      return { kind: 'object', members, lookup };
    }
    for (;;) {
      this.skipWhitespace();
      if (this.peek() !== 0x22) throw this.error('Expected a member name');
      const keyAt = this.pos;
      const key = this.readString();
      if (lookup.has(key)) {
        this.pos = keyAt;
        throw this.error(`Duplicate key "${key}"`);
      }
      this.skipWhitespace();
      if (this.peek() !== 0x3a) throw this.error("Expected ':'");
      this.pos++;
      this.skipWhitespace();
      const value = this.readValue(depth);
      members.push([key, value]);
      lookup.set(key, value);
      this.skipWhitespace();
      const c = this.peek();
      this.pos++;
      if (c === 0x7d) return { kind: 'object', members, lookup };
      if (c !== 0x2c) {
        this.pos--;
        throw this.error("Expected ',' or '}'");
      }
    }
  }

  private readArray(depth: number): JValue {
    if (depth > this.maxDepth) throw this.error(`Nesting deeper than ${this.maxDepth}`);
    this.pos++;
    const items: JValue[] = [];
    this.skipWhitespace();
    if (this.peek() === 0x5d) {
      this.pos++;
      return { kind: 'array', items };
    }
    for (;;) {
      this.skipWhitespace();
      items.push(this.readValue(depth));
      this.skipWhitespace();
      const c = this.peek();
      this.pos++;
      if (c === 0x5d) return { kind: 'array', items };
      if (c !== 0x2c) {
        this.pos--;
        throw this.error("Expected ',' or ']'");
      }
    }
  }

  private readInteger(): JValue {
    const t = this.text, start = this.pos;
    if (t[this.pos] === 0x2d) this.pos++;
    const digit = (i: number) => i < t.length && t[i]! >= 0x30 && t[i]! <= 0x39;
    if (!digit(this.pos)) throw this.error('Invalid number');
    if (t[this.pos] === 0x30) this.pos++;
    else while (digit(this.pos)) this.pos++;
    const next = this.pos < t.length ? t[this.pos]! : -1;
    if (next === 0x2e || next === 0x65 || next === 0x45) throw this.error('A number has a fraction or exponent (manifest numbers are integers)');
    if (digit(this.pos)) throw this.error('A number has a leading zero');
    // At most 19 digits fit in 64 bits; longer literals are refused before conversion.
    const value = this.pos - start <= 20 ? BigInt(utf8.decode(t.subarray(start, this.pos))) : null;
    if (value === null || value < INT64_MIN || value > INT64_MAX) throw this.error('An integer is outside the 64-bit signed range');
    return { kind: 'integer', value };
  }

  private readString(): string {
    const t = this.text;
    this.pos++;
    let result = '';
    for (;;) {
      const c = this.peek();
      if (c === 0x22) {
        this.pos++;
        return result;
      }
      if (c < 0x20) throw this.error('A control character inside a string');
      if (c !== 0x5c) {
        const start = this.pos;
        while (this.pos < t.length && t[this.pos] !== 0x22 && t[this.pos] !== 0x5c && t[this.pos]! >= 0x20) this.pos++;
        result += utf8.decode(t.subarray(start, this.pos));
        continue;
      }
      this.pos++;
      const e = this.peek();
      this.pos++;
      switch (e) {
        case 0x22: result += '"'; break;
        case 0x5c: result += '\\'; break;
        case 0x2f: result += '/'; break;
        case 0x62: result += '\b'; break;
        case 0x66: result += '\f'; break;
        case 0x6e: result += '\n'; break;
        case 0x72: result += '\r'; break;
        case 0x74: result += '\t'; break;
        case 0x75: {
          const unit = this.readHex4();
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (t[this.pos] !== 0x5c || t[this.pos + 1] !== 0x75) throw this.error('An unpaired surrogate escape');
            this.pos += 2;
            const low = this.readHex4();
            if (low < 0xdc00 || low > 0xdfff) throw this.error('An unpaired surrogate escape');
            result += String.fromCharCode(unit, low);
          } else if (unit >= 0xdc00 && unit <= 0xdfff) throw this.error('An unpaired surrogate escape');
          else result += String.fromCharCode(unit);
          break;
        }
        default:
          this.pos--;
          throw this.error('Invalid escape');
      }
    }
  }

  private readHex4(): number {
    if (this.pos + 4 > this.text.length) throw this.error('Truncated \\u escape');
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const d = hexDigit(this.text[this.pos + i]!);
      if (d < 0) throw this.error('Invalid \\u escape');
      value = value * 16 + d;
    }
    this.pos += 4;
    return value;
  }
}

/**
 * The content check of `application/json` resources (CharacterPack.md §8): valid UTF-8 and the RFC 8259 grammar, nothing more (any
 * number form, duplicate keys and surrogate escapes are grammatical; no byte-order mark). Iterative: any nesting depth is checked in
 * bounded stack space.
 */
export function isRfc8259Json(s: Uint8Array): boolean {
  if ((s.length >= 3 && s[0] === 0xef && s[1] === 0xbb && s[2] === 0xbf) || !isValidUtf8(s)) return false;
  const stack: boolean[] = []; // true = object
  const n = s.length;
  let p = 0;
  const ws = () => { while (p < n && isWhitespace(s[p]!)) p++; };
  const digits = () => { const start = p; while (p < n && s[p]! >= 0x30 && s[p]! <= 0x39) p++; return p > start; };
  const string = (): boolean => {
    p++;
    while (p < n) {
      const c = s[p++]!;
      if (c === 0x22) return true;
      if (c < 0x20) return false;
      if (c !== 0x5c) continue;
      if (p >= n) return false;
      const e = s[p++]!;
      if (e === 0x22 || e === 0x5c || e === 0x2f || e === 0x62 || e === 0x66 || e === 0x6e || e === 0x72 || e === 0x74) continue;
      if (e !== 0x75 || p + 4 > n) return false;
      for (let i = 0; i < 4; i++) if (hexDigit(s[p + i]!) < 0) return false;
      p += 4;
    }
    return false;
  };
  const word = (w: string): boolean => {
    for (let i = 0; i < w.length; i++) if (s[p + i] !== w.charCodeAt(i)) return false;
    p += w.length;
    return true;
  };
  const number = (): boolean => {
    if (p < n && s[p] === 0x2d) p++;
    if (p >= n) return false;
    if (s[p] === 0x30) p++;
    else if (s[p]! >= 0x31 && s[p]! <= 0x39) digits();
    else return false;
    if (p < n && s[p] === 0x2e) {
      p++;
      if (!digits()) return false;
    }
    if (p < n && (s[p] === 0x65 || s[p] === 0x45)) {
      p++;
      if (p < n && (s[p] === 0x2b || s[p] === 0x2d)) p++;
      if (!digits()) return false;
    }
    return true;
  };
  const key = (): boolean => {
    ws();
    if (p >= n || s[p] !== 0x22 || !string()) return false;
    ws();
    if (p >= n || s[p] !== 0x3a) return false;
    p++;
    return true;
  };
  /** One scalar value, or the opening bracket of a container (pushed): 1 = scalar, 2 = opened, 0 = invalid. */
  const value = (): number => {
    ws();
    if (p >= n) return 0;
    switch (s[p]) {
      case 0x7b: p++; stack.push(true); return 2;
      case 0x5b: p++; stack.push(false); return 2;
      case 0x22: return string() ? 1 : 0;
      case 0x74: return word('true') ? 1 : 0;
      case 0x66: return word('false') ? 1 : 0;
      case 0x6e: return word('null') ? 1 : 0;
      default: return number() ? 1 : 0;
    }
  };
  for (;;) {
    const v = value();
    if (v === 0) return false;
    if (v === 2) {
      ws();
      const obj = stack[stack.length - 1]!;
      if (p < n && s[p] === (obj ? 0x7d : 0x5d)) {
        p++;
        stack.pop();
      } else {
        if (obj && !key()) return false;
        continue;
      }
    }
    // After a complete value: close containers or continue with ','.
    for (;;) {
      ws();
      if (stack.length === 0) return p === n;
      if (p >= n) return false;
      const obj = stack[stack.length - 1]!;
      if (s[p] === 0x2c) {
        p++;
        if (obj && !key()) return false;
        break;
      }
      if (s[p] === (obj ? 0x7d : 0x5d)) {
        p++;
        stack.pop();
        continue;
      }
      return false;
    }
  }
}

function writeCanonicalString(out: string[], value: string): void {
  let text = '"';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0x22) text += '\\"';
    else if (c === 0x5c) text += '\\\\';
    else if (c < 0x20) text += '\\u00' + c.toString(16).padStart(2, '0');
    else text += value[i];
  }
  out.push(text + '"');
}

function writeCanonical(out: string[], value: JValue): void {
  switch (value.kind) {
    case 'null': out.push('null'); break;
    case 'boolean': out.push(value.value ? 'true' : 'false'); break;
    case 'integer': out.push(value.value.toString()); break;
    case 'string': writeCanonicalString(out, value.value); break;
    case 'array':
      out.push('[');
      value.items.forEach((item, k) => {
        if (k > 0) out.push(',');
        writeCanonical(out, item);
      });
      out.push(']');
      break;
    case 'object': {
      out.push('{');
      const sorted = [...value.members].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      sorted.forEach(([key, member], k) => {
        if (k > 0) out.push(',');
        writeCanonicalString(out, key);
        out.push(':');
        writeCanonical(out, member);
      });
      out.push('}');
      break;
    }
  }
}

/**
 * The canonical serialization of Conformance.md §3.2 (UTF-8, no whitespace, members sorted by ordinal UTF-16 key order, integers in
 * plain decimal, only the mandatory string escapes with `\u00xx` in lowercase).
 */
export function canonicalJson(value: JValue): Uint8Array {
  const out: string[] = [];
  writeCanonical(out, value);
  return new TextEncoder().encode(out.join(''));
}

/** The package digest (CharacterPack.md §11.2): SHA-256 of the canonical serialization, 64 lowercase hexadecimal digits. */
export function canonicalDigest(value: JValue): string {
  return sha256Hex(canonicalJson(value));
}
