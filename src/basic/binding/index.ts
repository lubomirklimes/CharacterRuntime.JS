// Public surface of the CharacterScript binder: validation entry points, environment, facts, and the bound tree consumed by the
// interpreter.

export { CharacterScript, validateScript, analyzeScript, inspectScript, bindScript, type ScriptBindResult } from './character-script.js';
export { ScriptSemanticModel, type ScriptSignatureHelp } from './semantic-model.js';
export {
  ScriptSemanticSymbol, type ScriptSemanticSymbolKind, type ScriptSemanticParameter, type ScriptParameterPassing, type ScriptArrayBound,
} from './semantic-symbols.js';
export {
  ScriptInterfaceDescription, type ScriptEnvironment, type ScriptCharacterDescription, type ScriptResourceDescription,
  type ScriptHostObjectDescription, type ScriptInterfaceMemberKind, type ScriptInterfaceParameter, type ScriptInterfaceMember,
  type ScriptInterfaceEvent, type ScriptInterfaceResult,
} from './script-environment.js';
export type { ScriptFacts, ScriptEntryFact, ScriptParameterFact, ScriptEventFact, ScriptObservedEventFact } from './script-facts.js';
export { parseStrictJson, jsonMember, StrictJsonFailure, STRICT_JSON_MAX_DEPTH, type StrictJson } from './strict-json.js';
export {
  BoundType, ScalarType, ObjectType, NothingType, RecordType, RecordField, ArrayType, ErrorType, UncheckedType, VoidType, TypeFacts,
  SATURATED_COUNT, saturatingAdd, saturatingMultiply, type ObjectKind, type ArrayBounds,
} from './bound-types.js';
export {
  ScriptSymbol, VariableSymbol, ConstantSymbol, EventSymbol, RecordSymbol, ProcedureSymbol, EventKind,
  type VariableKind, type ParameterPassing, type EventParameter, type LabelInfo,
} from './symbols.js';
export {
  MemberCatalog, MemberParameter, ObjectMember, type MemberKind, type CharacterMember, type ResourceMember, type ObjectEvent,
} from './members.js';
export * from './bound-nodes.js';
export { containsCall, blocks } from './binder-analysis.js';
