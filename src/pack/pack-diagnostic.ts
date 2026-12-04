// CharacterPack diagnostics (CharacterPack.md §15): codes with fixed severities.

/** Severity of a diagnostic (fixed by its code, §15). */
export type PackSeverity = 'error' | 'warning';

/** The diagnostic codes of CharacterPack.md §15. */
export const PackCodes = {
  archiveStructure: 'archive-structure',
  unsupportedArchiveFeature: 'unsupported-archive-feature',
  entryLimit: 'entry-limit',
  sizeLimit: 'size-limit',
  invalidPath: 'invalid-path',
  invalidEntry: 'invalid-entry',
  symlink: 'symlink',
  duplicateEntry: 'duplicate-entry',
  overlappingEntries: 'overlapping-entries',
  decompression: 'decompression',
  integrity: 'integrity',
  missingManifest: 'missing-manifest',
  manifestSyntax: 'manifest-syntax',
  unsupportedVersion: 'unsupported-version',
  manifestInvalid: 'manifest-invalid',
  unknownMember: 'unknown-member',
  duplicateId: 'duplicate-id',
  duplicatePath: 'duplicate-path',
  missingEntry: 'missing-entry',
  sizeMismatch: 'size-mismatch',
  undeclaredEntry: 'undeclared-entry',
  unknownId: 'unknown-id',
  invalidReference: 'invalid-reference',
  unsupportedMediaType: 'unsupported-media-type',
  contentTypeMismatch: 'content-type-mismatch',
  emptyPackage: 'empty-package',
  characterInvalid: 'character-invalid',
  characterMismatch: 'character-mismatch',
  scriptInvalid: 'script-invalid',
  scriptReference: 'script-reference',
  scriptEntries: 'script-entries',
  scriptVersion: 'script-version',
  scriptRequirements: 'script-requirements',
  scriptVariantMismatch: 'script-variant-mismatch',
  scriptUnsupported: 'script-unsupported',
  scriptUnchecked: 'script-unchecked',
  pathCollision: 'path-collision',
  reservedPath: 'reserved-path',
  audioDurationMismatch: 'audio-duration-mismatch',
} as const;

/** A code of {@link PackCodes}. */
export type PackCode = (typeof PackCodes)[keyof typeof PackCodes];

/** Every code of CharacterPack.md §15, in the order the section lists them. */
export const ALL_PACK_CODES: readonly PackCode[] = Object.freeze(Object.values(PackCodes));
const CODE_SET: ReadonlySet<string> = new Set(ALL_PACK_CODES);
const WARNING_CODES: ReadonlySet<string> = new Set<string>([
  PackCodes.unknownMember, PackCodes.scriptVariantMismatch, PackCodes.scriptUnchecked, PackCodes.audioDurationMismatch,
]);

/**
 * The fixed severity of a code (§15): `unknown-member`, `script-variant-mismatch`, `script-unchecked` and `audio-duration-mismatch` are
 * warnings; every other pack code is an error (`undeclared-entry` and `unsupported-media-type` are warnings only under the newer-minor
 * rule of §14, which creates them explicitly). Codes that are not pack codes (passed-through CharacterScript warnings) are warnings.
 */
export function packSeverityOf(code: string): PackSeverity {
  return WARNING_CODES.has(code) || !CODE_SET.has(code) ? 'warning' : 'error';
}

/** True for a code of CharacterPack.md §15. */
export function isPackCode(code: string): code is PackCode {
  return CODE_SET.has(code);
}

/**
 * One diagnostic: a code, its severity, the entry path (no leading `/`), manifest JSON pointer (RFC 6901, `""` or starting with `/`) or
 * `""` for the archive as a whole, and a non-normative message. `detail` is the code of the component that refused the content (the ACS
 * reader's code for `character-invalid`, the CharacterScript code for `script-invalid` and passed-through script warnings), otherwise
 * null; `line` and `column` locate a script diagnostic (1-based), otherwise 0.
 */
export interface PackDiagnostic {
  readonly code: string;
  readonly severity: PackSeverity;
  readonly path: string;
  readonly message: string;
  readonly detail: string | null;
  readonly line: number;
  readonly column: number;
}

/** A diagnostic with the severity fixed by its code. */
export function packDiagnostic(code: string, path: string, message: string, detail: string | null = null, line = 0, column = 0): PackDiagnostic {
  return Object.freeze({ code, severity: packSeverityOf(code), path, message, detail, line, column });
}

/** A diagnostic of `code` as a warning: the newer-minor forms of `undeclared-entry` and `unsupported-media-type` (§14). */
export function packWarning(code: string, path: string, message: string, detail: string | null = null, line = 0, column = 0): PackDiagnostic {
  return Object.freeze({ code, severity: 'warning' as const, path, message, detail, line, column });
}

/** `code (severity) at 'path': message`. */
export function formatPackDiagnostic(d: PackDiagnostic): string {
  return `${d.code} (${d.severity}) at '${d.path}': ${d.message}`;
}
