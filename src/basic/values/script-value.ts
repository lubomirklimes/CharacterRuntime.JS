// Translated from CharacterRuntime.NET (MIT).

import { countScalars } from './scalar-scan.js';

/** The scalar types of CharacterScript (CharacterScript.md §6.1), in numeric rank order for the numeric ones. */
export const ScriptScalarType = { byte: 0, integer: 1, long: 2, single: 3, double: 4, boolean: 5, string: 6 } as const;
export type ScriptScalarType = (typeof ScriptScalarType)[keyof typeof ScriptScalarType];

/** Every scalar type in rank order. */
export const allScriptScalarTypes: readonly ScriptScalarType[] = [0, 1, 2, 3, 4, 5, 6];

const TYPE_NAMES = ['Byte', 'Integer', 'Long', 'Single', 'Double', 'Boolean', 'String'] as const;

/** The language name of a scalar type (`Byte`, `Integer`, …). */
export function scalarTypeName(type: ScriptScalarType): string {
  return TYPE_NAMES[type];
}

/** True for Byte, Integer, Long, Single and Double. */
export function isNumericType(type: ScriptScalarType): boolean {
  return type <= ScriptScalarType.double;
}

/** True for Byte, Integer and Long. */
export function isIntegerType(type: ScriptScalarType): boolean {
  return type <= ScriptScalarType.long;
}

/**
 * True when `s` is well-formed UTF-16 (every surrogate is half of a pair), i.e. a sequence of Unicode scalar values.
 */
export function isWellFormedText(s: string): boolean {
  return !UNPAIRED_SURROGATE.test(s);
}

/** An unpaired surrogate (in Unicode mode a surrogate pair is one code point, outside this range). */
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

type Raw = number | boolean | string;

/**
 * One scalar value with its language-level type (CharacterScript.md §6.1). Immutable.
 *
 * Byte, Integer and Long keep their exact integer; Single keeps its binary32 value (stored exactly as a JS number) and Double its
 * binary64 value; neither is ever NaN or infinite. Strings are sequences of Unicode scalar values: well-formed UTF-16 (no unpaired
 * surrogate). **CharacterScript strings have Unicode scalar semantics**: never use `.length`, `<`, `localeCompare`, `toUpperCase` or
 * UTF-16 indexing on them for language operations; use the scalar-text helpers of the value system.
 *
 * Arithmetic, conversion and formatting live in the value operations; this type never converts implicitly.
 */
export class ScriptValue {
  /** A String's length in scalar values once known (−1 before): a cache, invisible to operations and to structural equality. */
  #scalars: number;

  private constructor(
    /** The scalar type. */
    readonly type: ScriptScalarType,
    private readonly raw: Raw,
    scalars = -1,
  ) {
    this.#scalars = scalars;
  }

  /** A Byte (an integer 0 … 255; RangeError otherwise). */
  static byte(value: number): ScriptValue {
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError(`${value} is not a Byte value.`);
    return new ScriptValue(ScriptScalarType.byte, value === 0 ? 0 : value);
  }

  /** An Integer (an integer −32,768 … 32,767; RangeError otherwise). */
  static integer(value: number): ScriptValue {
    if (!Number.isInteger(value) || value < -32768 || value > 32767) throw new RangeError(`${value} is not an Integer value.`);
    return new ScriptValue(ScriptScalarType.integer, value === 0 ? 0 : value);
  }

  /** A Long (an integer −2^31 … 2^31 − 1; RangeError otherwise). */
  static long(value: number): ScriptValue {
    if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw new RangeError(`${value} is not a Long value.`);
    return new ScriptValue(ScriptScalarType.long, value === 0 ? 0 : value);
  }

  /**
   * A Single; undefined for NaN and infinities (they are never script values). The number must already be a binary32 value
   * (`Math.fround(value) === value`): a RangeError otherwise, so that no rounding happens implicitly.
   */
  static single(value: number): ScriptValue | undefined {
    if (typeof value !== 'number') throw new RangeError('A Single is a number.');
    if (!Number.isFinite(value)) return undefined;
    if (Math.fround(value) !== value) throw new RangeError(`${value} is not a binary32 value.`);
    return new ScriptValue(ScriptScalarType.single, value);
  }

  /** A Double; undefined for NaN and infinities (they are never script values). */
  static double(value: number): ScriptValue | undefined {
    if (typeof value !== 'number') throw new RangeError('A Double is a number.');
    return Number.isFinite(value) ? new ScriptValue(ScriptScalarType.double, value) : undefined;
  }

  static boolean(value: boolean): ScriptValue {
    return value ? TRUE : FALSE;
  }

  /**
   * A String. The text must be well-formed UTF-16 (no unpaired surrogate): a RangeError otherwise. The length limit (65,536 scalars)
   * is checked by the interpreter (error 14), not here.
   */
  static string(value: string): ScriptValue {
    if (typeof value !== 'string') throw new RangeError('A String is a string.');
    if (!isWellFormedText(value)) throw new RangeError('Strings are sequences of Unicode scalar values (no unpaired surrogates).');
    return new ScriptValue(ScriptScalarType.string, value);
  }

  /**
   * A value whose payload the value system has already checked (finite binary32/binary64, in-range integer, well-formed string).
   * @internal
   */
  static unchecked(type: ScriptScalarType, raw: Raw): ScriptValue {
    return new ScriptValue(type, raw);
  }

  /**
   * A well-formed string whose length in scalar values the value system already knows (concatenation, substrings).
   * @internal
   */
  static uncheckedString(value: string, scalarLength: number): ScriptValue {
    return new ScriptValue(ScriptScalarType.string, value, scalarLength);
  }

  /** The default value of a scalar type (§5.1): 0, False or "". */
  static defaultValue(type: ScriptScalarType): ScriptValue {
    return DEFAULTS[type];
  }

  get isNumeric(): boolean {
    return this.type <= ScriptScalarType.double;
  }

  get isInteger(): boolean {
    return this.type <= ScriptScalarType.long;
  }

  get byteValue(): number | undefined {
    return this.type === ScriptScalarType.byte ? (this.raw as number) : undefined;
  }

  get integerValue(): number | undefined {
    return this.type === ScriptScalarType.integer ? (this.raw as number) : undefined;
  }

  get longValue(): number | undefined {
    return this.type === ScriptScalarType.long ? (this.raw as number) : undefined;
  }

  /** The binary32 value of a Single (as a number). */
  get singleValue(): number | undefined {
    return this.type === ScriptScalarType.single ? (this.raw as number) : undefined;
  }

  get doubleValue(): number | undefined {
    return this.type === ScriptScalarType.double ? (this.raw as number) : undefined;
  }

  get booleanValue(): boolean | undefined {
    return this.type === ScriptScalarType.boolean ? (this.raw as boolean) : undefined;
  }

  get stringValue(): string | undefined {
    return this.type === ScriptScalarType.string ? (this.raw as string) : undefined;
  }

  /** A String's length in Unicode scalar values (§6.1), counted at most once per value; undefined for other types. */
  get stringLength(): number | undefined {
    if (this.type !== ScriptScalarType.string) return undefined;
    let n = this.#scalars;
    if (n < 0) {
      const s = this.raw as string;
      this.#scalars = n = countScalars(s, 0, s.length);
    }
    return n;
  }

  /** The exact integer of a Byte, Integer or Long value; undefined otherwise. */
  get exactInteger(): number | undefined {
    return this.type <= ScriptScalarType.long ? (this.raw as number) : undefined;
  }

  /** The exact value of any numeric value as a Double (every Byte, Integer, Long and Single converts exactly, §6.5); undefined otherwise. */
  get numericValue(): number | undefined {
    return this.type <= ScriptScalarType.double ? (this.raw as number) : undefined;
  }

  /**
   * Identity of type and bits: Single and Double compare bit patterns (−0 differs from 0), strings compare code unit by code unit
   * (equal to scalar by scalar for well-formed strings). This is not the language's `=`.
   */
  equals(other: ScriptValue): boolean {
    return this.type === other.type && Object.is(this.raw, other.raw);
  }

  /** A diagnostic rendering (type and value; Single and Double as round-trip text). Not the language's `CStr`. */
  toString(): string {
    switch (this.type) {
      case ScriptScalarType.string: return `String "${this.raw as string}"`;
      case ScriptScalarType.boolean: return this.raw ? 'Boolean True' : 'Boolean False';
      case ScriptScalarType.single:
      case ScriptScalarType.double: return `${TYPE_NAMES[this.type]} ${Object.is(this.raw, -0) ? '-0' : String(this.raw)}`;
      default: return `${TYPE_NAMES[this.type]} ${String(this.raw)}`;
    }
  }
}

const TRUE = ScriptValue.unchecked(ScriptScalarType.boolean, true);
const FALSE = ScriptValue.unchecked(ScriptScalarType.boolean, false);
const DEFAULTS: readonly ScriptValue[] = [
  ScriptValue.unchecked(ScriptScalarType.byte, 0),
  ScriptValue.unchecked(ScriptScalarType.integer, 0),
  ScriptValue.unchecked(ScriptScalarType.long, 0),
  ScriptValue.unchecked(ScriptScalarType.single, 0),
  ScriptValue.unchecked(ScriptScalarType.double, 0),
  FALSE,
  ScriptValue.unchecked(ScriptScalarType.string, ''),
];
