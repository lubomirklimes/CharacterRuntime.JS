// Typed script values of the CharacterScript suite (Conformance.md §12.3): `["Byte", n]`, `["Integer", n]`, `["Long", n]`,
// `["Boolean", b]`, `["String", "…"]`, `["Single", "xxxxxxxx"]` and `["Double", "xxxxxxxxxxxxxxxx"]` (lowercase hexadecimal of the IEEE
// bits, so the sign of zero is kept). A value in a fixture input that does not have this form is a fixture error.
import { ScriptScalarType, ScriptValue, isWellFormedText } from '../../src/basic/values/index.js';
import { ConformanceError, serialize, type Value } from './canonical.js';

const bits = new DataView(new ArrayBuffer(8));

/** The binary32 bits of a Single value as 8 lowercase hexadecimal digits. */
export function singleBits(value: number): string {
  bits.setFloat32(0, value);
  return bits.getUint32(0).toString(16).padStart(8, '0');
}

/** The binary64 bits of a Double value as 16 lowercase hexadecimal digits. */
export function doubleBits(value: number): string {
  bits.setFloat64(0, value);
  return bits.getUint32(0).toString(16).padStart(8, '0') + bits.getUint32(4).toString(16).padStart(8, '0');
}

/** The Double whose bits are the 16 lowercase hexadecimal digits `hex`. */
export function doubleFromBits(hex: string): number {
  bits.setUint32(0, parseInt(hex.substring(0, 8), 16));
  bits.setUint32(4, parseInt(hex.substring(8, 16), 16));
  return bits.getFloat64(0);
}

function singleFromBits(hex: string): number {
  bits.setUint32(0, parseInt(hex, 16));
  return bits.getFloat32(0);
}

function isHex(v: Value, digits: number): v is string {
  return typeof v === 'string' && v.length === digits && /^[0-9a-f]+$/.test(v);
}

/** The canonical form of a script value. */
export function toTyped(value: ScriptValue): Value {
  switch (value.type) {
    case ScriptScalarType.byte: return ['Byte', value.byteValue!];
    case ScriptScalarType.integer: return ['Integer', value.integerValue!];
    case ScriptScalarType.long: return ['Long', value.longValue!];
    case ScriptScalarType.boolean: return ['Boolean', value.booleanValue!];
    case ScriptScalarType.string: return ['String', value.stringValue!];
    case ScriptScalarType.single: return ['Single', singleBits(value.singleValue!)];
    case ScriptScalarType.double: return ['Double', doubleBits(value.doubleValue!)];
  }
}

function invalid(what: string): ConformanceError {
  return new ConformanceError('fixture', `Invalid typed script value: ${what}.`);
}

/** The script value of a typed fixture value. */
export function fromTyped(typed: Value | undefined): ScriptValue {
  if (!Array.isArray(typed) || typed.length !== 2 || typeof typed[0] !== 'string') throw invalid('a typed value is a list [type, value]');
  const [type, v] = typed as [string, Value];
  const integer = (min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
  switch (type) {
    case 'Byte': if (integer(0, 255)) return ScriptValue.byte(v as number); break;
    case 'Integer': if (integer(-32768, 32767)) return ScriptValue.integer(v as number); break;
    case 'Long': if (integer(-2147483648, 2147483647)) return ScriptValue.long(v as number); break;
    case 'Boolean': if (typeof v === 'boolean') return ScriptValue.boolean(v); break;
    case 'String': if (typeof v === 'string' && isWellFormedText(v)) return ScriptValue.string(v); break;
    case 'Single': if (isHex(v, 8)) { const s = ScriptValue.single(singleFromBits(v)); if (s) return s; } break;
    case 'Double': if (isHex(v, 16)) { const d = ScriptValue.double(doubleFromBits(v)); if (d) return d; } break;
  }
  throw invalid(`["${type}", ${serialize(v)}] is not a typed value of CF §12.3`);
}
