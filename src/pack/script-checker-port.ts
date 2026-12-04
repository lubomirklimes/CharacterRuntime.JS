// The script checker port of CharacterPack.md §12.2. The Pack module defines it and never depends on the CharacterScript module; the pack
// bridge of the integration layer implements it with the CharacterScript `parse` and `validate` operations.
import type { PackSeverity } from './pack-diagnostic.js';
import type { PackVersion } from './pack-limits.js';
import type { PackHostObject, PackScriptEntry } from './pack-manifest.js';

/** The validation levels of CharacterPack.md §12.1. */
export type PackValidationLevel = 'structure' | 'content' | 'deep';

/** A script checker (§12.2). */
export interface PackScriptChecker {
  /** The highest CharacterScript `major.minor` the checker implements. */
  readonly supportedVersion: PackVersion;
  /** Analyses one script variant. Never throws for problems in the script: they are diagnostics of the result. */
  check(request: ScriptCheckRequest): ScriptCheckResult;
}

/** One script variant to check (plain data, §12.2). */
export interface ScriptCheckRequest {
  /** The verified bytes of the `.charscript` entry (§10.2). The parser decides their encoding (CharacterScript.md §4.1). */
  readonly bytes: Uint8Array;
  /** The bytes decoded as UTF-8 without a leading BOM (invalid sequences replaced by U+FFFD). */
  readonly text: string;
  /** The script entry: id, language, `entries`, `hostCharacters`, `hostObjects`. */
  readonly script: PackScriptEntry;
  /** `content` (parse) or `deep` (parse and validate). */
  readonly level: 'content' | 'deep';
  /** For `deep`: the package environment of this variant; null for `content`. */
  readonly environment: ScriptCheckEnvironment | null;
}

/**
 * The environment of a deep check (§12.1, §12.2): the package's characters, the resources this script variant can receive (§9) and the
 * host interface descriptions the caller supplied. `resources`: for a variant with a language, for each resource id the variant §9
 * selects for that language; for a language-neutral script variant, which a host may run with any language, every variant of every
 * resource id. `interfaceDescriptions`: interface descriptions (CharacterScript.md §10.2) as JSON texts, passed through unchanged; empty
 * when the caller supplied none (host members are then unchecked).
 */
export interface ScriptCheckEnvironment {
  readonly characters: readonly ScriptCheckCharacter[];
  readonly resources: readonly ScriptCheckResource[];
  readonly interfaceDescriptions: readonly string[];
}

/** A character of the package with the animation and state names of its ACS header. */
export interface ScriptCheckCharacter {
  readonly id: string;
  readonly animations: readonly string[];
  readonly states: readonly string[];
}

/** A resource variant visible to the script: id, resolved language (null for neutral), media type, declared duration. */
export interface ScriptCheckResource {
  readonly id: string;
  readonly language: string | null;
  readonly type: string;
  readonly durationMs: number | null;
}

/** The result of {@link PackScriptChecker.check} (plain data, §12.2). `facts` is null when the script could not be parsed far enough. */
export interface ScriptCheckResult {
  readonly diagnostics: readonly ScriptCheckDiagnostic[];
  readonly facts: ScriptCheckFacts | null;
}

/** One CharacterScript diagnostic: code, severity and the 1-based line and column of the start of its span. */
export interface ScriptCheckDiagnostic {
  readonly code: string;
  readonly severity: PackSeverity;
  readonly line: number;
  readonly column: number;
  readonly message: string;
}

/** The facts of one script (§12.2). */
export interface ScriptCheckFacts {
  /** The `Version` header; null when the script has none. */
  readonly version: PackVersion | null;
  /** The `Public Sub` procedures (the entry points, CharacterScript.md §3.2) with their parameters. */
  readonly publicSubs: readonly ScriptCheckProcedure[];
  readonly loadCharacterIds: readonly string[];
  readonly loadResourceIds: readonly string[];
  readonly loadResStringIds: readonly string[];
  /** The `HostCharacter` names the script uses. */
  readonly hostCharacters: readonly string[];
  /** The `HostObject` names with the interface types of the variables they are assigned to. */
  readonly hostObjects: readonly PackHostObject[];
}

/** A procedure and its parameters. */
export interface ScriptCheckProcedure {
  readonly name: string;
  readonly parameters: readonly ScriptCheckParameter[];
}

/** A parameter: name, declared type name (as CharacterScript spells it, compared ignoring case), passing mode, whether it is optional and
 * whether it is an array parameter. */
export interface ScriptCheckParameter {
  readonly name: string;
  readonly type: string;
  readonly byRef: boolean;
  readonly optional: boolean;
  readonly isArray: boolean;
}
