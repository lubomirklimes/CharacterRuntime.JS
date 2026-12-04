// CharacterPack 1.0 (CharacterPack.md): the distribution container for characters, CharacterScript documents and their resources.
// The Pack module depends on the ACS readers and the runtime core only; script checking goes through the port of §12.2.
export { CharacterPack, PackOpenResult, type PackSource, type AsyncPackSource } from './character-pack.js';
export {
  type PackInput, type AsyncPackInput, packInputFromBytes, packInputFromBlob,
} from './pack-input.js';
export { type PackLimits, type PackOptions, PackVersion, DEFAULT_PACK_LIMITS, resolvePackLimits } from './pack-limits.js';
export {
  type PackDiagnostic, type PackSeverity, type PackCode, PackCodes, ALL_PACK_CODES, packSeverityOf, isPackCode, formatPackDiagnostic,
} from './pack-diagnostic.js';
export {
  LocalizedText, type Translation, type PackAuthor, type PackHostObject, type PackEntry, type PackCharacterEntry, type PackScriptEntry,
  type PackResourceEntry, type PackManifest,
} from './pack-manifest.js';
export {
  type PackCharacterResult, type PackScriptResult, type PackResourceResult, type PackValidationResult, type PackValidationReport,
  MAX_REPORT_DIAGNOSTICS,
} from './pack-results.js';
export type {
  PackValidationLevel, PackScriptChecker, ScriptCheckRequest, ScriptCheckEnvironment, ScriptCheckCharacter, ScriptCheckResource,
  ScriptCheckResult, ScriptCheckDiagnostic, ScriptCheckFacts, ScriptCheckProcedure, ScriptCheckParameter,
} from './script-checker-port.js';
export { PACK_MEDIA_TYPES } from './content-checks.js';
export { MANIFEST_PATH, isValidPackPath } from './pack-paths.js';
export { isWellFormedLanguageTag, lookupLanguage } from './language-tags.js';
