import {
  CharacterPack, type PackCharacterResult, type PackDiagnostic, type PackOpenResult, type PackScriptResult, type PackValidationLevel,
  type PackValidationReport,
} from '@lubomirklimes/character-runtime/pack';
import { ScriptPackChecker } from '@lubomirklimes/character-runtime/scriptpack';

/** The validation levels in the order the Package view offers them. */
export const VALIDATION_LEVELS: readonly PackValidationLevel[] = ['structure', 'content', 'deep'];

/** One diagnostic row of the Package view: where it came from (open, a validation or a single entry) and the SDK diagnostic. */
export interface PackageDiagnosticRow {
  /** `open`, `validate (level)`, `character id` or `script id`. */
  readonly source: string;
  readonly diagnostic: PackDiagnostic;
  /** `line:column` of a script diagnostic, otherwise empty. */
  readonly position: string;
}

/** Called before the current pack is closed or replaced (the player ends a script instance that reads from it). */
export type PackageClosing = (pack: CharacterPack, reason: string) => void;

function row(source: string, diagnostic: PackDiagnostic): PackageDiagnosticRow {
  return { source, diagnostic, position: diagnostic.line > 0 ? `${diagnostic.line}:${diagnostic.column}` : '' };
}

/**
 * The player's one active package: opened from bytes with `CharacterPack.open` (what opening checks: the structure), validated on
 * request, its characters opened and its scripts read on request. Nothing is unzipped or parsed here; the SDK reports every problem and
 * reads entries lazily. Opening another package replaces this one; `closing` runs before a pack is closed so a dependent script instance
 * can end first. `generation` changes on every open and close, so an asynchronous caller can tell whether its package is still current.
 */
export class PackageSession {
  /** Called before the current pack is closed or replaced. */
  closing: PackageClosing | null = null;
  /** The Resource language: null = "Package default" (the package's languages), otherwise that language first (selection by the SDK). */
  language: string | null = null;

  private openResult: PackOpenResult | null = null;
  private validation: PackValidationReport | null = null;
  private validationLevel: PackValidationLevel | null = null;
  private entryRows: PackageDiagnosticRow[] = [];
  private currentFileName: string | null = null;
  private byteCount = 0;
  private counter = 0;

  /** The file name of the opened (or refused) package. */
  get fileName(): string | null {
    return this.currentFileName;
  }

  /** The size of the opened (or refused) package in bytes. */
  get bytes(): number {
    return this.byteCount;
  }

  /** The open result: the pack, or the error that refused it (with warnings). */
  get opened(): PackOpenResult | null {
    return this.openResult;
  }

  get pack(): CharacterPack | null {
    return this.openResult?.pack ?? null;
  }

  /** The latest explicit validation, or null. */
  get report(): PackValidationReport | null {
    return this.validation;
  }

  get reportLevel(): PackValidationLevel | null {
    return this.validationLevel;
  }

  /** The preferred languages for the SDK's selection: null (the package's own) or the Resource language. */
  get languages(): readonly string[] | null {
    return this.language === null ? null : [this.language];
  }

  /** Changes on every open and close. */
  get generation(): number {
    return this.counter;
  }

  /** True while `token` still denotes the current package: a generation read before an asynchronous step (no open or close since), or a
   * pack that is still the open one. */
  isCurrent(token: number | CharacterPack | null): boolean {
    if (typeof token === 'number') return token === this.counter;
    return token !== null && token === this.pack;
  }

  /** `No package`, `Refused`, `Valid (level)`, `Invalid (level)`, `Valid, unchecked parts (level)` or `Opened (structure checked)`. */
  get status(): string {
    if (!this.openResult) return 'No package';
    if (!this.openResult.pack) return 'Refused';
    switch (this.validation?.result) {
      case 'valid': return `Valid (${this.validationLevel})`;
      case 'invalid': return `Invalid (${this.validationLevel})`;
      case 'valid-unchecked': return `Valid, unchecked parts (${this.validationLevel})`;
      default: return 'Opened (structure checked)';
    }
  }

  /** The package name for the language selection, else the file name. */
  get name(): string {
    return this.pack?.manifest.name.resolve(this.languages ?? undefined) ?? this.currentFileName ?? '';
  }

  /** Open diagnostics (error and warnings), validation diagnostics and per-entry errors, in that order. */
  get diagnostics(): PackageDiagnosticRow[] {
    const level = `validate (${this.validationLevel})`;
    return [
      ...(this.openResult?.diagnostics ?? []).map((d) => row('open', d)),
      ...(this.validation?.diagnostics ?? []).map((d) => row(level, d)),
      ...this.entryRows,
    ];
  }

  /** The total and listed diagnostics of a truncated validation report, otherwise null. */
  get truncation(): { readonly total: number; readonly shown: number } | null {
    const report = this.validation;
    return report?.isTruncated ? { total: report.totalDiagnostics, shown: report.diagnostics.length } : null;
  }

  /** Opens a package from its bytes, closing the previous one first. Returns the open result. */
  open(bytes: Uint8Array, fileName: string): PackOpenResult {
    this.close(`replaced by ${fileName}`);
    this.currentFileName = fileName;
    this.byteCount = bytes.byteLength;
    this.language = null;
    this.openResult = CharacterPack.open(bytes);
    this.counter++;
    return this.openResult;
  }

  /** Validates the open package; `deep` also checks the scripts with the CharacterScript checker. Null without a pack. */
  validate(level: PackValidationLevel = 'deep'): PackValidationReport | null {
    const pack = this.pack;
    if (!pack) return null;
    this.validation = pack.validate(level, new ScriptPackChecker());
    this.validationLevel = level;
    return this.validation;
  }

  /** `pack.openCharacter(id)`; an error is kept as that entry's diagnostic (the package stays usable). Null without a pack. */
  openCharacter(id: string): PackCharacterResult | null {
    const pack = this.pack;
    if (!pack) return null;
    const result = pack.openCharacter(id);
    this.note(`character ${id}`, result.error);
    return result;
  }

  /** `pack.readScript(id, languages)` for the Resource language; an error is kept as that entry's diagnostic. Null without a pack. */
  readScript(id: string): PackScriptResult | null {
    const pack = this.pack;
    if (!pack) return null;
    const result = pack.readScript(id, this.languages);
    this.note(`script ${id}`, result.error);
    return result;
  }

  /** Closes the package (results already returned stay valid). `closing` runs first, while the pack is still open. */
  close(reason = 'closed'): void {
    const pack = this.pack;
    const had = this.openResult !== null;
    if (pack) {
      try {
        this.closing?.(pack, reason);
      } finally {
        pack.close();
      }
    }
    this.openResult = null;
    this.validation = null;
    this.validationLevel = null;
    this.currentFileName = null;
    this.byteCount = 0;
    this.language = null;
    this.entryRows = [];
    if (had) this.counter++;
  }

  private note(source: string, error: PackDiagnostic | null): void {
    this.entryRows = this.entryRows.filter((r) => r.source !== source);
    if (error) this.entryRows.push(row(source, error));
  }
}
