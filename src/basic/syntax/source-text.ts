// Translated from CharacterRuntime.NET (MIT).

/**
 * A source range (CharacterScript.md §4.1, §16.1): offsets are 0-based UTF-16 code units of the decoded text (without a byte-order
 * mark); lines and columns are 1-based, columns counting UTF-16 code units. `end` is exclusive, and `endLine`/`endColumn` give the
 * position of `end`.
 */
export class SourceSpan {
  constructor(
    readonly start: number,
    readonly end: number,
    readonly startLine: number,
    readonly startColumn: number,
    readonly endLine: number,
    readonly endColumn: number,
  ) {}

  /** The span at the very start of a text (1:1). */
  static readonly origin = new SourceSpan(0, 0, 1, 1, 1, 1);

  /** The number of UTF-16 code units covered. */
  get length(): number {
    return this.end - this.start;
  }

  equals(other: SourceSpan): boolean {
    return this.start === other.start && this.end === other.end && this.startLine === other.startLine
      && this.startColumn === other.startColumn && this.endLine === other.endLine && this.endColumn === other.endColumn;
  }

  toString(): string {
    return `${this.startLine}:${this.startColumn}-${this.endLine}:${this.endColumn}`;
  }
}

/** The decoded script text as UTF-16 code units (the offsets of §4.1) with its line table. */
export class SourceText {
  private readonly lineStarts: number[];

  /** `text` must be well-formed UTF-16 (the parse entry refuses unpaired surrogates first). */
  constructor(readonly text: string) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0x0a) starts.push(i + 1);
    this.lineStarts = starts;
  }

  get length(): number {
    return this.text.length;
  }

  get lineCount(): number {
    return this.lineStarts.length;
  }

  lineStart(line: number): number {
    return this.lineStarts[line - 1];
  }

  /** The code unit at `index`. */
  unit(index: number): number {
    return this.text.charCodeAt(index);
  }

  /** The text of the code units `start ..< end`. */
  slice(start: number, end: number): string {
    return this.text.substring(start, end);
  }

  /** The 1-based line and column of an offset (an offset at a line end belongs to that line). */
  position(offset: number): { line: number; column: number } {
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - this.lineStarts[lo] + 1 };
  }

  span(start: number, end: number): SourceSpan {
    const s = this.position(start);
    const e = end === start ? s : this.position(end);
    return new SourceSpan(start, end, s.line, s.column, e.line, e.column);
  }
}

// ───────────────────────────── ASCII helpers (identifiers are ASCII, §4.2) ─────────────────────────────

/** ASCII-only case operations: other code units are left unchanged (CharacterScript.md §4.2 "Names and case"). */
export const ASCII = {
  /** ASCII lower case of a string; other characters unchanged. */
  lower(s: string): string {
    let result = '';
    let from = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0x41 && c <= 0x5a) {
        result += s.substring(from, i) + String.fromCharCode(c + 0x20);
        from = i + 1;
      }
    }
    return from === 0 ? s : result + s.substring(from);
  },

  /** ASCII upper case of a string; other characters unchanged. */
  upper(s: string): string {
    let result = '';
    let from = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c >= 0x61 && c <= 0x7a) {
        result += s.substring(from, i) + String.fromCharCode(c - 0x20);
        from = i + 1;
      }
    }
    return from === 0 ? s : result + s.substring(from);
  },

  /** Equality ignoring ASCII case (code unit by code unit otherwise). */
  equalsIgnoringCase(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      let p = a.charCodeAt(i);
      let q = b.charCodeAt(i);
      if (p === q) continue;
      if (p >= 0x41 && p <= 0x5a) p += 0x20;
      if (q >= 0x41 && q <= 0x5a) q += 0x20;
      if (p !== q) return false;
    }
    return true;
  },

  /** Ordinal (UTF-16 code unit) comparison, as .NET `StringComparer.Ordinal`. */
  ordinalLess(a: string, b: string): boolean {
    return a < b;
  },

  /** Ordinal comparison result (−1, 0, 1). */
  ordinalCompare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
  },

  /** Scalar-exact equality (never canonical equivalence). */
  exactEquals(a: string, b: string): boolean {
    return a === b;
  },
} as const;

/** The key of a name in a case-insensitive table (`StringComparer.OrdinalIgnoreCase` for identifiers). */
export function caseKey(name: string): string {
  return ASCII.lower(name);
}

/** A map keyed by names compared ignoring ASCII case. */
export class CaseInsensitiveMap<V> {
  private readonly map = new Map<string, V>();

  get(name: string): V | undefined {
    return this.map.get(caseKey(name));
  }

  has(name: string): boolean {
    return this.map.has(caseKey(name));
  }

  set(name: string, value: V): void {
    this.map.set(caseKey(name), value);
  }

  get size(): number {
    return this.map.size;
  }

  values(): IterableIterator<V> {
    return this.map.values();
  }
}
