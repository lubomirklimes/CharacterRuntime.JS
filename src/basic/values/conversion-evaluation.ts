// Translated from CharacterRuntime.NET (MIT).
//
// The evaluation of ScriptConversions and ScriptFormatting.toText (CharacterScript.md §6.2, §11.2, §11.3).

import * as NumberText from './number-text.js';
import { finiteDouble, finiteSingle, integerResult, trustedString } from './operator-evaluation.js';
import { ScriptErrors, ScriptRuntimeError, ScriptValueContractViolation } from './script-errors.js';
import { ScriptScalarType, ScriptValue } from './script-value.js';

const T = ScriptScalarType;

/** §6.2 numeric conversion of a numeric value. */
export function toNumeric(value: ScriptValue, target: ScriptScalarType): ScriptValue {
  const numeric = value.numericValue;
  if (numeric === undefined) throw new ScriptValueContractViolation('Numeric conversion of a non-numeric value.');
  switch (target) {
    case T.byte:
    case T.integer:
    case T.long:
      if (value.type === target) return value;
      return integerResult(target, value.isInteger ? numeric : roundHalfEven(numeric));
    case T.single:
      if (value.type === T.single) return value;
      if (value.type === T.double) return fromDouble(numeric);
      return finiteSingle(Math.fround(numeric));                         // correctly rounded (a Long may round, never overflows)
    case T.double:
      return value.type === T.double ? value : finiteDouble(numeric);    // exact
    default:
      throw new ScriptValueContractViolation('Not a numeric type.');
  }
}

/**
 * IEEE roundToIntegralTiesToEven of a finite double (exact; a zero keeps its sign). Math.round rounds ties toward +∞; its result r
 * differs from x by exactly 0.5 only at a tie (r − x is exact: Sterbenz, or −x when r is ±0), and then an odd r steps down to even.
 */
export function roundHalfEven(x: number): number {
  const r = Math.round(x);
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r;
}

/** The Single nearest to a Double (IEEE conversion: ties to even); error 6 when it rounds beyond the largest finite Single. */
export function fromDouble(x: number): ScriptValue {
  const f = Math.fround(x);
  if (!Number.isFinite(f)) throw new ScriptRuntimeError(ScriptErrors.overflow);
  return finiteSingle(f);
}

/** §11.2 `CByte CInt CLng CSng CDbl CBool CStr` from any scalar. */
export function explicit(value: ScriptValue, target: ScriptScalarType): ScriptValue {
  if (target === T.string) return value.type === T.string ? value : trustedString(toText(value));
  if (target === T.boolean) {
    switch (value.type) {
      case T.boolean: return value;
      case T.string: return ScriptValue.boolean(stringToBoolean(value.stringValue!));
      default: return ScriptValue.boolean(value.numericValue! !== 0);
    }
  }
  switch (value.type) {
    case T.boolean: return toNumeric(ScriptValue.unchecked(T.integer, value.booleanValue ? -1 : 0), target);
    case T.string: return toNumeric(finiteDouble(parseNumberString(value.stringValue!)), target);
    default: return toNumeric(value, target);
  }
}

/**
 * A number string's Double value; error 13 when the text is not a number string, error 6 when its value is outside the Double range
 * (or an octal value does not fit 32 bits).
 */
export function parseNumberString(text: string): number {
  const v = NumberText.parseNumberString(text);
  if (v === undefined) throw new ScriptRuntimeError(ScriptErrors.typeMismatch);
  if (!Number.isFinite(v)) throw new ScriptRuntimeError(ScriptErrors.overflow);
  return v;
}

/**
 * §11.2 `CBool` of a String: "True"/"False" ignoring ASCII case, or a number string (≠ 0); blanks around the text are ignored as for
 * number strings; error 13 otherwise. The match folds A–Z only: no non-ASCII text ("falſe", fullwidth letters) matches.
 */
function stringToBoolean(text: string): boolean {
  const s = NumberText.trimmedBlanks(text);
  if (asciiCaseInsensitiveEquals(s, 'true')) return true;
  if (asciiCaseInsensitiveEquals(s, 'false')) return false;
  return parseNumberString(text) !== 0;
}

function asciiCaseInsensitiveEquals(s: string, lowercase: string): boolean {
  if (s.length !== lowercase.length) return false;
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0x41 && c <= 0x5a) c += 32;
    if (c !== lowercase.charCodeAt(i)) return false;
  }
  return true;
}

/** §11.2 `Val`. */
export function val(text: string): ScriptValue {
  const v = NumberText.val(text);
  if (!Number.isFinite(v)) throw new ScriptRuntimeError(ScriptErrors.overflow);
  return finiteDouble(v);
}

/** `CStr` (§11.2, §11.3). */
export function toText(value: ScriptValue): string {
  switch (value.type) {
    case T.byte:
    case T.integer:
    case T.long: return String(value.exactInteger!);                     // integers below 2^31: plain decimal digits
    case T.single: return NumberText.formatSingle(value.singleValue!);
    case T.double: return NumberText.formatDouble(value.doubleValue!);
    case T.boolean: return value.booleanValue ? 'True' : 'False';
    default: return value.stringValue!;
  }
}
