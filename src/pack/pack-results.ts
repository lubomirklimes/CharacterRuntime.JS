// Results of the CharacterPack operations (CharacterPack.md §12, §12.1, §15).
import { AcsFormatError } from '../acs/errors.js';
import type { CharacterSource } from '../core/source.js';
import { type PackDiagnostic, PackCodes, packDiagnostic } from './pack-diagnostic.js';
import type { PackCharacterEntry, PackResourceEntry, PackScriptEntry } from './pack-manifest.js';

/** The result of `openCharacter`. `format` is the format the ACS reader detected (null when the entry could not be read). */
export interface PackCharacterResult {
  readonly entry: PackCharacterEntry | null;
  readonly source: CharacterSource | null;
  readonly format: 'acs2' | 'acs15' | null;
  readonly error: PackDiagnostic | null;
  readonly succeeded: boolean;
}

/** The result of `readScript`: the verified script of the selected language variant. */
export interface PackScriptResult {
  readonly entry: PackScriptEntry | null;
  /** The variant's language, or null for the language-neutral variant. */
  readonly language: string | null;
  /** The bytes decoded as UTF-8 without a leading BOM (invalid sequences replaced by U+FFFD; the parser checks the encoding on `bytes`). */
  readonly text: string | null;
  readonly bytes: Uint8Array | null;
  readonly error: PackDiagnostic | null;
  readonly succeeded: boolean;
}

/** The result of `readResource`: the verified bytes of the selected language variant. */
export interface PackResourceResult {
  readonly entry: PackResourceEntry | null;
  readonly type: string | null;
  readonly language: string | null;
  readonly bytes: Uint8Array | null;
  readonly error: PackDiagnostic | null;
  readonly succeeded: boolean;
}

/** The result of a validation (§12.1): `valid-unchecked` = no error, but some part could not be checked. */
export type PackValidationResult = 'valid' | 'invalid' | 'valid-unchecked';

/** The most diagnostics a report lists (§15). */
export const MAX_REPORT_DIAGNOSTICS = 1000;

/** A validation report: the result and at most {@link MAX_REPORT_DIAGNOSTICS} diagnostics, with the total number found (§15). */
export interface PackValidationReport {
  readonly result: PackValidationResult;
  readonly diagnostics: readonly PackDiagnostic[];
  readonly totalDiagnostics: number;
  /** True when more diagnostics were found than the report lists. */
  readonly isTruncated: boolean;
}

/** @internal */
export function createReport(found: readonly PackDiagnostic[], uncheckedParts: boolean): PackValidationReport {
  const result: PackValidationResult = found.some((d) => d.severity === 'error') ? 'invalid'
    : uncheckedParts || found.some((d) => d.code === 'script-unchecked') ? 'valid-unchecked' : 'valid';
  const diagnostics = Object.freeze(found.slice(0, MAX_REPORT_DIAGNOSTICS));
  return Object.freeze({ result, diagnostics, totalDiagnostics: found.length, isTruncated: found.length > diagnostics.length });
}

const textDecoder = new TextDecoder('utf-8');

/** The verified bytes decoded as UTF-8 without a leading BOM (invalid sequences replaced by U+FFFD). */
export function decodePackText(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/** @internal The `character-invalid` diagnostic of a reader refusal: its code, or `malformed` for any other failure of the reader. */
export function characterFailure(entry: PackCharacterEntry, e: unknown): PackDiagnostic {
  const code = e instanceof AcsFormatError ? e.code : 'malformed';
  const message = e instanceof Error ? e.message : String(e);
  return packDiagnostic(PackCodes.characterInvalid, entry.path, `The ACS reader refuses the character (${code}): ${message}`, code);
}
