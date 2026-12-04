// Translated from CharacterRuntime.NET (MIT).

/**
 * A value of the minimal strict JSON reader (RFC 8259) for host interface descriptions (CharacterScript.md §10.2): objects keep their
 * members in order, numbers keep their spelling.
 */
export type StrictJson =
  | { readonly kind: 'null' }
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'number'; readonly raw: string }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'array'; readonly items: readonly StrictJson[] }
  | { readonly kind: 'object'; readonly members: readonly { readonly key: string; readonly value: StrictJson }[] };

/** A JSON text the strict reader refuses. */
export class StrictJsonFailure extends Error {
  constructor(readonly reason: string, readonly offset: number) {
    super(`${reason} (at offset ${offset})`);
    this.name = 'StrictJsonFailure';
  }
}

/** Nesting limit of arrays and objects (as `System.Text.Json`'s default). */
export const STRICT_JSON_MAX_DEPTH = 64;

/**
 * Parses JSON strictly: a key repeated in one object, comments, trailing commas, unpaired surrogates (escaped or raw) and nesting
 * deeper than 64 levels are refused with `StrictJsonFailure`. Iterative over strings; recursion depth is bounded by the nesting limit.
 */
export function parseStrictJson(text: string): StrictJson {
  const reader = new Reader(text);
  reader.skipWhitespace();
  const value = reader.value(0);
  reader.skipWhitespace();
  if (reader.position !== text.length) throw reader.fail('unexpected text after the JSON value');
  return value;
}

/** The member `key` of an object (exact key match), or undefined. */
export function jsonMember(element: StrictJson, key: string): StrictJson | undefined {
  if (element.kind !== 'object') return undefined;
  return element.members.find((m) => m.key === key)?.value;
}

class Reader {
  position = 0;

  constructor(private readonly text: string) {}

  fail(message: string): StrictJsonFailure {
    return new StrictJsonFailure(message, this.position);
  }

  private at(i: number): number {
    return i < this.text.length ? this.text.charCodeAt(i) : -1;
  }

  skipWhitespace(): void {
    for (;;) {
      const c = this.at(this.position);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) this.position++;
      else return;
    }
  }

  value(depth: number): StrictJson {
    if (this.position >= this.text.length) throw this.fail('unexpected end of the text');
    const c = this.at(this.position);
    switch (c) {
      case 0x7b: { // {
        if (depth >= STRICT_JSON_MAX_DEPTH) throw this.fail('the JSON nesting is too deep');
        this.position++;
        const members: { key: string; value: StrictJson }[] = [];
        const keys = new Set<string>();
        this.skipWhitespace();
        if (this.at(this.position) === 0x7d) {
          this.position++;
          return { kind: 'object', members };
        }
        for (;;) {
          this.skipWhitespace();
          if (this.at(this.position) !== 0x22) throw this.fail('a property name is expected');
          const key = this.string();
          if (keys.has(key)) throw this.fail(`the property '${key}' is repeated`);
          keys.add(key);
          this.skipWhitespace();
          if (this.at(this.position) !== 0x3a) throw this.fail("':' is expected");
          this.position++;
          this.skipWhitespace();
          members.push({ key, value: this.value(depth + 1) });
          this.skipWhitespace();
          const d = this.at(this.position);
          if (d < 0) throw this.fail('unexpected end of the text');
          if (d === 0x2c) { this.position++; continue; }
          if (d === 0x7d) { this.position++; return { kind: 'object', members }; }
          throw this.fail("',' or '}' is expected");
        }
      }
      case 0x5b: { // [
        if (depth >= STRICT_JSON_MAX_DEPTH) throw this.fail('the JSON nesting is too deep');
        this.position++;
        const items: StrictJson[] = [];
        this.skipWhitespace();
        if (this.at(this.position) === 0x5d) {
          this.position++;
          return { kind: 'array', items };
        }
        for (;;) {
          this.skipWhitespace();
          items.push(this.value(depth + 1));
          this.skipWhitespace();
          const d = this.at(this.position);
          if (d < 0) throw this.fail('unexpected end of the text');
          if (d === 0x2c) { this.position++; continue; }
          if (d === 0x5d) { this.position++; return { kind: 'array', items }; }
          throw this.fail("',' or ']' is expected");
        }
      }
      case 0x22: return { kind: 'string', value: this.string() };
      case 0x74: this.literal('true'); return { kind: 'bool', value: true };
      case 0x66: this.literal('false'); return { kind: 'bool', value: false };
      case 0x6e: this.literal('null'); return { kind: 'null' };
      default: return { kind: 'number', raw: this.number() };
    }
  }

  private literal(word: string): void {
    if (this.text.substring(this.position, this.position + word.length) !== word) throw this.fail('invalid literal');
    this.position += word.length;
  }

  private digit(i: number): boolean {
    const c = this.at(i);
    return c >= 0x30 && c <= 0x39;
  }

  private number(): string {
    const start = this.position;
    if (this.at(this.position) === 0x2d) this.position++;
    if (!this.digit(this.position)) throw this.fail('invalid value');
    if (this.at(this.position) === 0x30) this.position++;
    else while (this.digit(this.position)) this.position++;
    if (this.at(this.position) === 0x2e) {
      this.position++;
      if (!this.digit(this.position)) throw this.fail('invalid number');
      while (this.digit(this.position)) this.position++;
    }
    const e = this.at(this.position);
    if (e === 0x65 || e === 0x45) {
      this.position++;
      const sign = this.at(this.position);
      if (sign === 0x2b || sign === 0x2d) this.position++;
      if (!this.digit(this.position)) throw this.fail('invalid number');
      while (this.digit(this.position)) this.position++;
    }
    return this.text.substring(start, this.position);
  }

  private hex4(): number {
    if (this.position + 4 > this.text.length) throw this.fail('invalid escape');
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const c = this.at(this.position);
      let d: number;
      if (c >= 0x30 && c <= 0x39) d = c - 0x30;
      else if (c >= 0x41 && c <= 0x46) d = c - 0x41 + 10;
      else if (c >= 0x61 && c <= 0x66) d = c - 0x61 + 10;
      else throw this.fail('invalid escape');
      v = v * 16 + d;
      this.position++;
    }
    return v;
  }

  private string(): string {
    this.position++; // the opening quote
    let result = '';
    let from = this.position;
    for (;;) {
      const c = this.at(this.position);
      if (c < 0) throw this.fail('unterminated string');
      if (c === 0x22) {
        result += this.text.substring(from, this.position);
        this.position++;
        return result;
      }
      if (c < 0x20) throw this.fail('a control character in a string');
      if (c >= 0xd800 && c <= 0xdfff) {
        const d = this.at(this.position + 1);
        if (c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff) { this.position += 2; continue; }
        throw this.fail('an unpaired surrogate');
      }
      if (c !== 0x5c) { this.position++; continue; }
      result += this.text.substring(from, this.position);
      this.position++;
      const e = this.at(this.position);
      if (e < 0) throw this.fail('unterminated string');
      this.position++;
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
          const v = this.hex4();
          if (v >= 0xd800 && v < 0xdc00) {
            if (this.at(this.position) !== 0x5c || this.at(this.position + 1) !== 0x75) throw this.fail('an unpaired surrogate escape');
            this.position += 2;
            const low = this.hex4();
            if (low < 0xdc00 || low >= 0xe000) throw this.fail('an unpaired surrogate escape');
            result += String.fromCharCode(v, low);
          } else if (v >= 0xdc00 && v < 0xe000) {
            throw this.fail('an unpaired surrogate escape');
          } else {
            result += String.fromCharCode(v);
          }
          break;
        }
        default: throw this.fail('invalid escape');
      }
      from = this.position;
    }
  }
}
