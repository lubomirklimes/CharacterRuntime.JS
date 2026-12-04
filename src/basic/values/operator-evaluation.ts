// Translated from CharacterRuntime.NET (MIT).
//
// The evaluation of ScriptOperators (CharacterScript.md §6.3–§6.6). Operands arrive with the operation type the binder chose.

import { pow } from './fdlibm.js';
import { checkLength, compare as compareText } from './scalar-text.js';
import { ScriptErrors, ScriptRuntimeError, ScriptValueContractViolation } from './script-errors.js';
import { ScriptScalarType, ScriptValue } from './script-value.js';
import type { ScriptBinaryOperator } from './value-contracts.js';

const T = ScriptScalarType;

function contractViolation(): ScriptValueContractViolation {
  return new ScriptValueContractViolation('The operands do not have the operation type the binder guarantees.');
}

function error(number: number): ScriptRuntimeError {
  return new ScriptRuntimeError(number);
}

/** A Single the value system has already checked to be a finite binary32 value. */
export function finiteSingle(v: number): ScriptValue {
  return ScriptValue.unchecked(T.single, v);
}

/** A Double the value system has already checked to be finite. */
export function finiteDouble(v: number): ScriptValue {
  return ScriptValue.unchecked(T.double, v);
}

/** A well-formed string (the result of scalar operations on well-formed strings). */
export function trustedString(s: string, scalarLength = -1): ScriptValue {
  return scalarLength < 0 ? ScriptValue.unchecked(T.string, s) : ScriptValue.uncheckedString(s, scalarLength);
}

/** §6.3: `+ - * / \ Mod` on two operands of the operation type. */
export function arithmetic(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
  const type = left.type;
  if (type !== right.type) throw contractViolation();
  switch (type) {
    case T.byte:
    case T.integer:
    case T.long:
      return integerArithmetic(op, type, left.exactInteger!, right.exactInteger!);
    case T.single: {
      // §6.3: the correctly rounded binary32 value of the exact result. A binary64 operation rounded once to binary32 is exactly that
      // for + - * / (53 >= 2 × 24 + 2: the double rounding is innocuous).
      const a = left.singleValue!, b = right.singleValue!;
      checkDivision(op, a, b);
      const result = Math.fround(floatOperation(op, a, b));
      if (!Number.isFinite(result)) throw error(ScriptErrors.overflow);
      return finiteSingle(result);
    }
    case T.double: {
      const a = left.doubleValue!, b = right.doubleValue!;
      checkDivision(op, a, b);
      const result = floatOperation(op, a, b);
      if (!Number.isFinite(result)) throw error(ScriptErrors.overflow);
      return finiteDouble(result);
    }
    default:
      throw contractViolation();
  }
}

function checkDivision(op: ScriptBinaryOperator, a: number, b: number): void {
  // §6.3 "/": a zero divisor is error 11 when the dividend is non-zero, error 6 when it is also zero.
  if (op === 'divide' && b === 0) throw error(a === 0 ? ScriptErrors.overflow : ScriptErrors.divisionByZero);
}

function floatOperation(op: ScriptBinaryOperator, a: number, b: number): number {
  switch (op) {
    case 'add': return a + b;
    case 'subtract': return a - b;
    case 'multiply': return a * b;
    case 'divide': return a / b;
    default: throw new ScriptValueContractViolation(`${op} is not an arithmetic operator of Single or Double operands.`);
  }
}

function integerArithmetic(op: ScriptBinaryOperator, type: ScriptScalarType, a: number, b: number): ScriptValue {
  // |a|, |b| ≤ 2^31. Sums and differences are exact. A product is exact when its magnitude is at most 2^53; a larger one rounds to a
  // magnitude of at least 2^53 (rounding is monotonic and 2^53 is representable), so the range check below decides overflow exactly.
  let result: number;
  switch (op) {
    case 'add': result = a + b; break;
    case 'subtract': result = a - b; break;
    case 'multiply': result = a * b; break;
    case 'integerDivide':
      if (b === 0) throw error(ScriptErrors.divisionByZero);
      // Truncates toward zero. The binary64 quotient never rounds across an integer here: for |a| ≤ 2^31 the distance 1/|b| of a
      // non-integral quotient q from the next integer exceeds half an ulp of q. −2^31 \ −1 = 2^31 is error 6 below.
      result = Math.trunc(a / b);
      break;
    case 'modulo':
      if (b === 0) throw error(ScriptErrors.divisionByZero);
      result = a % b;                                                    // exact; the sign of the dividend
      break;
    default:
      throw new ScriptValueContractViolation(`${op} is not an arithmetic operator of integer operands.`);
  }
  return integerResult(type, result);
}

/** An exact integer as a value of an integer type, error 6 outside its range (−0 becomes 0). */
export function integerResult(type: ScriptScalarType, value: number): ScriptValue {
  switch (type) {
    case T.byte:
      if (!(value >= 0 && value <= 255)) throw error(ScriptErrors.overflow);
      break;
    case T.integer:
      if (!(value >= -32768 && value <= 32767)) throw error(ScriptErrors.overflow);
      break;
    case T.long:
      if (!(value >= -2147483648 && value <= 2147483647)) throw error(ScriptErrors.overflow);
      break;
    default:
      throw new ScriptValueContractViolation('Not an integer type.');
  }
  return ScriptValue.unchecked(type, value === 0 ? 0 : value);
}

/** §6.4: `a ^ b` on two Doubles. */
export function power(left: ScriptValue, right: ScriptValue): ScriptValue {
  const a = left.doubleValue, b = right.doubleValue;
  if (a === undefined || b === undefined) throw contractViolation();
  if (b === 0) return finiteDouble(1);                                   // also 0 ^ 0
  if (a === 0 && b < 0) throw error(ScriptErrors.invalidProcedureCall);
  if (a < 0 && Math.trunc(b) !== b) throw error(ScriptErrors.invalidProcedureCall);
  const result = pow(a, b);                                              // a = 0, b > 0 gives ±0 (−0 ^ odd = −0)
  if (!Number.isFinite(result)) throw error(ScriptErrors.overflow);
  return finiteDouble(result);
}

/** Unary minus (§6.3): Integer, Long, Single or Double; error 6 for the minimum Integer and Long. */
export function negate(operand: ScriptValue): ScriptValue {
  switch (operand.type) {
    case T.integer:
    case T.long: return integerResult(operand.type, -operand.exactInteger!);
    case T.single: return finiteSingle(-operand.singleValue!);
    case T.double: return finiteDouble(-operand.doubleValue!);
    default: throw contractViolation();
  }
}

/** §6.6: two Strings joined; error 14 above 65,536 scalar values. */
export function concatenate(left: ScriptValue, right: ScriptValue): ScriptValue {
  const a = left.stringValue, b = right.stringValue;
  if (a === undefined || b === undefined) throw contractViolation();
  const n = left.stringLength! + right.stringLength!;
  checkLength(n);
  return trustedString(a + b, n);
}

/**
 * §6.5: numeric comparison on the exact values (−0 = 0), scalar-value order for Strings, `=`/`<>` for Booleans. Numeric operands of
 * any numeric types are accepted (widening to Double is exact).
 */
export function compare(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
  let c: number;
  const x = left.numericValue, y = right.numericValue;
  if (x !== undefined && y !== undefined) {
    c = x < y ? -1 : x > y ? 1 : 0;
  } else {
    const s = left.stringValue, t = right.stringValue;
    if (s !== undefined && t !== undefined) {
      c = op === 'equal' || op === 'notEqual' ? (s === t ? 0 : 1) : compareText(s, t);
    } else {
      const p = left.booleanValue, q = right.booleanValue;
      if (p === undefined || q === undefined || (op !== 'equal' && op !== 'notEqual')) throw contractViolation();
      c = p === q ? 0 : 1;
    }
  }
  switch (op) {
    case 'equal': return ScriptValue.boolean(c === 0);
    case 'notEqual': return ScriptValue.boolean(c !== 0);
    case 'less': return ScriptValue.boolean(c < 0);
    case 'greater': return ScriptValue.boolean(c > 0);
    case 'lessOrEqual': return ScriptValue.boolean(c <= 0);
    case 'greaterOrEqual': return ScriptValue.boolean(c >= 0);
    default: throw new ScriptValueContractViolation(`${op} is not a comparison operator.`);
  }
}

/**
 * §6.5: `And Or Xor Eqv Imp` on two Booleans (logical) or two values of one integer type (bitwise on the two's complement
 * representation of that type).
 */
export function logical(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
  if (left.type !== right.type) throw contractViolation();
  const a = left.booleanValue, b = right.booleanValue;
  if (a !== undefined && b !== undefined) {
    switch (op) {
      case 'and': return ScriptValue.boolean(a && b);
      case 'or': return ScriptValue.boolean(a || b);
      case 'xor': return ScriptValue.boolean(a !== b);
      case 'eqv': return ScriptValue.boolean(a === b);
      case 'imp': return ScriptValue.boolean(!a || b);
      default: throw new ScriptValueContractViolation(`${op} is not a logical operator.`);
    }
  }
  const x = left.exactInteger, y = right.exactInteger;
  if (x === undefined || y === undefined) throw contractViolation();
  let bits: number;                                                      // 32-bit two's complement (the operands fit 32 bits)
  switch (op) {
    case 'and': bits = x & y; break;
    case 'or': bits = x | y; break;
    case 'xor': bits = x ^ y; break;
    case 'eqv': bits = ~(x ^ y); break;
    case 'imp': bits = ~x | y; break;
    default: throw new ScriptValueContractViolation(`${op} is not a logical operator.`);
  }
  switch (left.type) {
    case T.byte: return ScriptValue.unchecked(T.byte, bits & 0xff);
    case T.integer: return ScriptValue.unchecked(T.integer, (bits << 16) >> 16);
    default: return ScriptValue.unchecked(T.long, bits | 0);
  }
}

/** §6.5 `Not`: Boolean; Byte 255 − b; Integer and Long −1 − x. */
export function not(operand: ScriptValue): ScriptValue {
  switch (operand.type) {
    case T.boolean: return ScriptValue.boolean(!operand.booleanValue!);
    case T.byte: return ScriptValue.unchecked(T.byte, 255 - operand.byteValue!);
    case T.integer:
    case T.long: return ScriptValue.unchecked(operand.type, ~operand.exactInteger!);
    default: throw contractViolation();
  }
}
