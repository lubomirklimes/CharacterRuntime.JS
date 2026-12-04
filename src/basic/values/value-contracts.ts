// Translated from CharacterRuntime.NET (MIT).
//
// Shared contract between the binder (static typing) and the value system (evaluation). The binder decides every static type
// (CharacterScript.md §6.3 result-type tables, §6.5, §6.6, §11) and inserts explicit conversion nodes, so every operation below
// receives operands that ALREADY have the operation type stated in its comment. The value system evaluates exactly, with the run-time
// errors of §12.3, thrown as ScriptRuntimeError. A violated operand contract throws ScriptValueContractViolation. Constant folding in
// the binder calls the same functions (§5.1 Const: "evaluated by the binder with the run-time rules").

import * as BuiltinEvaluation from './builtin-evaluation.js';
import * as ConversionEvaluation from './conversion-evaluation.js';
import * as FdlibmPort from './fdlibm.js';
import * as NumberText from './number-text.js';
import * as OperatorEvaluation from './operator-evaluation.js';
import type { ScriptScalarType, ScriptValue } from './script-value.js';

export { ScriptErrors, ScriptRuntimeError, ScriptValueContractViolation } from './script-errors.js';
export { ScriptRandom, splitMix64 } from './random.js';

/** Binary operators of §6.3–§6.6 (the binder maps the syntax to these after typing). */
export type ScriptBinaryOperator =
  | 'add' | 'subtract' | 'multiply' | 'divide' | 'integerDivide' | 'modulo' | 'power' | 'concatenate'
  | 'equal' | 'notEqual' | 'less' | 'greater' | 'lessOrEqual' | 'greaterOrEqual'
  | 'and' | 'or' | 'xor' | 'eqv' | 'imp';

export const ScriptBinaryOperator = {
  add: 'add', subtract: 'subtract', multiply: 'multiply', divide: 'divide', integerDivide: 'integerDivide', modulo: 'modulo',
  power: 'power', concatenate: 'concatenate',
  equal: 'equal', notEqual: 'notEqual', less: 'less', greater: 'greater', lessOrEqual: 'lessOrEqual', greaterOrEqual: 'greaterOrEqual',
  and: 'and', or: 'or', xor: 'xor', eqv: 'eqv', imp: 'imp',
} as const satisfies Record<ScriptBinaryOperator, ScriptBinaryOperator>;

/** Evaluation of operators. Every function documents the operand types the binder guarantees. */
export const ScriptOperators = {
  /**
   * `+ - * /`, `\`, `Mod`: both operands have the operation type T chosen by the binder (§6.3): for `+ - *` T = R (Single with Long →
   * Double); for `/` T = Single or Double; for `\` and `Mod` T = Byte, Integer or Long (operands already converted with Banker's
   * rounding by an inserted conversion). The result has type T. Errors 6, 11.
   */
  arithmetic(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
    return OperatorEvaluation.arithmetic(op, left, right);
  },
  /** `^` (§6.4): both operands Double; result Double, with the special cases and errors 5 and 6 of §6.4, using `Fdlibm.pow`. */
  power(left: ScriptValue, right: ScriptValue): ScriptValue {
    return OperatorEvaluation.power(left, right);
  },
  /** Unary minus: the operand has the result type (Byte was widened to Integer by the binder). Error 6 for the minimum Integer/Long. */
  negate(operand: ScriptValue): ScriptValue {
    return OperatorEvaluation.negate(operand);
  },
  /** `&` and String `+`: two Strings (the binder inserted `CStr` conversions for `&`). Error 14 above 65,536 scalars. */
  concatenate(left: ScriptValue, right: ScriptValue): ScriptValue {
    return OperatorEvaluation.concatenate(left, right);
  },
  /**
   * `= <> < > <= >=` (§6.5): two numeric operands (any numeric types; compared exactly), both String (scalar-value order) or both
   * Boolean (`=`, `<>` only). Result Boolean.
   */
  compare(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
    return OperatorEvaluation.compare(op, left, right);
  },
  /**
   * `And Or Xor Eqv Imp`: both Boolean (logical), or both of one integer type Byte, Integer or Long (bitwise on two's complement;
   * Single/Double operands were converted to Long by the binder). Result in the operand type.
   */
  logical(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
    return OperatorEvaluation.logical(op, left, right);
  },
  /** `Not`: Boolean, or Byte (255 − b), Integer, Long (−1 − x). */
  not(operand: ScriptValue): ScriptValue {
    return OperatorEvaluation.not(operand);
  },
} as const;

/** Conversions (§6.2, §11.2). */
export const ScriptConversions = {
  /**
   * Numeric conversion of a numeric value to a numeric type (assignment, ByVal arguments, indexes, CByte…CDbl of numbers): exact or
   * Banker's rounding then range check (error 6); Single rounding with overflow error 6 and silent underflow.
   */
  toNumeric(value: ScriptValue, target: ScriptScalarType): ScriptValue {
    return ConversionEvaluation.toNumeric(value, target);
  },
  /**
   * The explicit conversion functions `CByte CInt CLng CSng CDbl CBool CStr` from any scalar (§11.2): numbers, Booleans (True → −1)
   * and number strings (error 13 otherwise). `target` selects the function.
   */
  explicit(value: ScriptValue, target: ScriptScalarType): ScriptValue {
    return ConversionEvaluation.explicit(value, target);
  },
  /**
   * Parses a number string (§11.2) to the nearest Double, or undefined. Hex and octal forms are 32-bit two's complement. A number
   * string whose value rounds beyond the Double range (or an octal value above 32 bits) gives ±Infinity: callers raise error 6.
   */
  parseNumberString(text: string): number | undefined {
    return NumberText.parseNumberString(text);
  },
  /** `Val(s)` (§11.2): Double. */
  val(text: string): ScriptValue {
    return ConversionEvaluation.val(text);
  },
} as const;

/** Culture-invariant formatting (§11.3) and parsing of literals (§4.2). */
export const ScriptFormatting = {
  /**
   * `CStr` of any scalar: integers in decimal, Single with 7 and Double with 15 significant digits by the exact rules of §11.3,
   * Booleans "True"/"False", Strings unchanged.
   */
  toText(value: ScriptValue): string {
    return ConversionEvaluation.toText(value);
  },
  /**
   * A decimal floating literal's text (§4.2, e.g. "1.5E-3", ".5", "2.", or plain digits above the Long range) to the correctly
   * rounded Double; undefined when it is not such a text or rounds to infinity (`invalid-number`).
   */
  parseFloatLiteral(text: string): number | undefined {
    return NumberText.parseFloatLiteral(text);
  },
} as const;

/**
 * Pure built-in functions (§11.1–§11.4). The binder resolves names, `$` forms and argument counts, checks argument types statically,
 * converts numeric arguments to the parameter types listed below (§6.2 assignment rules) and fills documented defaults, so
 * `Builtins.evaluate` receives exactly the listed arguments. Optional trailing arguments without a default are passed only when written.
 *
 * - `len` (String) → Long
 * - `left`, `right` (String, Long n) → String
 * - `mid` (String, Long start[, Long length]) → String
 * - `inStr` (Long start, String s, String find) → Long (binder fills start = 1 when omitted)
 * - `inStrRev` (String s, String find, Long start) → Long (binder fills start = −1 when omitted)
 * - `uCase`, `lCase`, `trim`, `lTrim`, `rTrim` (String) → String
 * - `space` (Long n) → String
 * - `stringOfString` String$(Long n, String c) → String; `stringOfCode` String$(Long n, Long code) → String
 * - `replace` (String s, String find, String repl, Long start, Long count) → String (binder fills start = 1, count = −1)
 * - `asc` (String) → Long; `chr` (Long) → String
 * - `str` (numeric, any numeric type) → String; `val` (String) → Double; `hex`, `oct` (Long) → String
 * - `abs` (numeric T) → T; `sgn` (numeric) → Integer; `int`, `fix` (numeric T) → T; `round` (numeric T, Long digits) → T (digits = 0)
 * - `sqr`, `sin`, `cos`, `tan`, `atn`, `log`, `exp` (Double) → Double
 */
export type BuiltinFunction =
  | 'len' | 'left' | 'right' | 'mid' | 'inStr' | 'inStrRev' | 'uCase' | 'lCase' | 'trim' | 'lTrim' | 'rTrim' | 'space'
  | 'stringOfString' | 'stringOfCode' | 'replace' | 'asc' | 'chr'
  | 'str' | 'val' | 'hex' | 'oct'
  | 'abs' | 'sgn' | 'int' | 'fix' | 'round' | 'sqr' | 'sin' | 'cos' | 'tan' | 'atn' | 'log' | 'exp';

/** Every built-in function, in declaration order. */
export const allBuiltinFunctions: readonly BuiltinFunction[] = [
  'len', 'left', 'right', 'mid', 'inStr', 'inStrRev', 'uCase', 'lCase', 'trim', 'lTrim', 'rTrim', 'space',
  'stringOfString', 'stringOfCode', 'replace', 'asc', 'chr',
  'str', 'val', 'hex', 'oct',
  'abs', 'sgn', 'int', 'fix', 'round', 'sqr', 'sin', 'cos', 'tan', 'atn', 'log', 'exp',
];

export const Builtins = {
  /** Evaluates a pure built-in (errors 5, 6, 13, 14 as §11 states). */
  evaluate(fn: BuiltinFunction, args: readonly ScriptValue[]): ScriptValue {
    return BuiltinEvaluation.evaluate(fn, args);
  },
} as const;

/**
 * The fdlibm 5.3 port (§11.4, D-14): binary64, no fused multiply-add, no extended precision, never platform mathematics (except the
 * correctly rounded square root). Domain errors are decided by the callers (§6.4, §11.4), not here.
 */
export const Fdlibm = {
  sin: (x: number): number => FdlibmPort.sin(x),
  cos: (x: number): number => FdlibmPort.cos(x),
  tan: (x: number): number => FdlibmPort.tan(x),
  atan: (x: number): number => FdlibmPort.atan(x),
  log: (x: number): number => FdlibmPort.log(x),
  exp: (x: number): number => FdlibmPort.exp(x),
  pow: (x: number, y: number): number => FdlibmPort.pow(x, y),
} as const;
