// The CharacterScript value system (CharacterScript.md §6, §11).

export {
  ScriptScalarType, ScriptValue, allScriptScalarTypes, isIntegerType, isNumericType, isWellFormedText, scalarTypeName,
} from './script-value.js';
export type { BuiltinFunction } from './value-contracts.js';
export {
  Builtins, Fdlibm, ScriptBinaryOperator, ScriptConversions, ScriptErrors, ScriptFormatting, ScriptOperators,
  ScriptRandom, ScriptRuntimeError, ScriptValueContractViolation, allBuiltinFunctions, splitMix64,
} from './value-contracts.js';

// Package-level helpers for the binder and the interpreter (scalar-indexed strings, exact numbers, case mapping).
export * as ScalarText from './scalar-text.js';
export * as NumberText from './number-text.js';
export * as ExactReal from './exact-real.js';
export * as UnicodeCaseMapping from './unicode-case-mapping.js';
export { finiteDouble, finiteSingle, integerResult, trustedString } from './operator-evaluation.js';
export { fromDouble as singleFromDouble, roundHalfEven } from './conversion-evaluation.js';
