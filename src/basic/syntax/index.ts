// Public surface of the CharacterScript syntax layer (lexer, parser, concrete tree, diagnostics, limits).

export { SourceSpan, SourceText, ASCII, CaseInsensitiveMap, caseKey } from './source-text.js';
export {
  ScriptTokenKind, ScriptToken, ScriptSyntaxElement, Keywords, isKeywordKind, tokenKindName,
  type ScriptTokenClass, type ScriptTrivia, type ScriptTriviaKind,
} from './script-token.js';
export {
  ScriptDiagnostic, ScriptDiagnosticCodes, ScriptLimits, ScriptLimitsOutOfRange,
  type ScriptDiagnosticCategory, type ScriptDiagnosticSeverity, type ScriptLimitValues,
} from './script-diagnostic.js';
export { ScriptCanonicalForm, type ScriptCanonicalValue, type ScriptCanonicalObject } from './script-canonical-form.js';
export * from './script-nodes.js';
export { ScriptSyntaxTree, ScriptParseResult } from './script-syntax-tree.js';
export { parseScript, checkedLimits, firstInvalidUtf8, type ScriptLimitsInput } from './character-script-parse.js';
export { SUPPORTED_MAJOR, SUPPORTED_MINOR } from './parser.js';
