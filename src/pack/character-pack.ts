// An opened CharacterPack package (CharacterPack.md §12): the verified archive structure and manifest, with lazy, verified reads of its
// characters, scripts and resources.
import { detectFormat } from '../acs/document.js';
import { AcsFormatError, DisposedError } from '../acs/errors.js';
import { CharacterSource } from '../core/source.js';
import { checkContent, PACK_MEDIA_TYPES } from './content-checks.js';
import { readEntryData } from './entry-inflater.js';
import { canonicalDigest, JsonSyntaxError, parseStrictJson, type JValue } from './json.js';
import { languageTagsEqual, lookupLanguage } from './language-tags.js';
import { readManifest } from './manifest-reader.js';
import { type PackDiagnostic, PackCodes, packDiagnostic } from './pack-diagnostic.js';
import {
  type AsyncPackInput, type Io, type PackInput, packInputFromBlob, packInputFromBytes, runAsync, runSync,
} from './pack-input.js';
import { type PackLimits, type PackOptions, PackVersion, resolvePackLimits } from './pack-limits.js';
import type { PackCharacterEntry, PackEntry, PackManifest, PackResourceEntry, PackScriptEntry } from './pack-manifest.js';
import { MANIFEST_PATH } from './pack-paths.js';
import {
  characterFailure, createReport, decodePackText, type PackCharacterResult, type PackResourceResult, type PackScriptResult, type PackValidationReport,
} from './pack-results.js';
import { validatePack } from './pack-validator.js';
import type { PackScriptChecker, PackValidationLevel } from './script-checker-port.js';
import { sha256Hex } from './sha256.js';
import { readZipDirectory, ZipDirectory, type ZipEntry } from './zip-reader.js';

/** Bytes, a synchronous {@link PackInput}. */
export type PackSource = Uint8Array | ArrayBuffer | ArrayBufferView | PackInput;
/** Anything {@link CharacterPack.openAsync} accepts: a `Blob`/`File`, an asynchronous or synchronous input, or bytes. */
export type AsyncPackSource = Blob | AsyncPackInput | PackSource;

/** The result of opening a package: the pack, or the first error in the order of CharacterPack.md §10 (§15). */
export class PackOpenResult {
  /** The first error (open stops at it), or null. */
  readonly error: PackDiagnostic | null;
  /** Warnings of opening (`unknown-member`, and under the newer-minor rule `undeclared-entry` and `unsupported-media-type`, §14). */
  readonly warnings: readonly PackDiagnostic[];

  /** @internal */
  constructor(
    /** The opened package, or null when {@link error} is set. */
    readonly pack: CharacterPack | null,
    /** Everything opening found: for an archive that passed §10.1, every manifest diagnostic; otherwise the one structural error. */
    readonly diagnostics: readonly PackDiagnostic[],
  ) {
    this.error = diagnostics.find((d) => d.severity === 'error') ?? null;
    this.warnings = Object.freeze(diagnostics.filter((d) => d.severity !== 'error'));
  }

  get succeeded(): boolean {
    return this.pack !== null;
  }

  /** Validates at `level` (§12.1). A package that could not be opened is `invalid` with the diagnostics opening found. */
  validate(level: PackValidationLevel, scriptChecker?: PackScriptChecker | null, interfaceDescriptions?: readonly string[]): PackValidationReport {
    return this.pack ? this.pack.validate(level, scriptChecker, interfaceDescriptions) : createReport(this.diagnostics, false);
  }

  /** {@link validate} for a pack of any input. */
  async validateAsync(level: PackValidationLevel, scriptChecker?: PackScriptChecker | null, interfaceDescriptions?: readonly string[]): Promise<PackValidationReport> {
    return this.pack ? this.pack.validateAsync(level, scriptChecker, interfaceDescriptions) : createReport(this.diagnostics, false);
  }
}

/** What opening found: the pack's parts, or the diagnostics. */
interface Loaded {
  readonly directory: ZipDirectory;
  readonly manifest: PackManifest;
  readonly digest: string;
  readonly diagnostics: readonly PackDiagnostic[];
  readonly unavailableResources: readonly PackResourceEntry[];
  readonly undeclaredEntries: readonly ZipEntry[];
}

function* load(size: number, limits: PackLimits): Io<Loaded | readonly PackDiagnostic[]> {
  const directory = yield* readZipDirectory(size, limits);
  if (!(directory instanceof ZipDirectory)) return [directory];
  const manifestEntry = directory.find(MANIFEST_PATH);
  if (!manifestEntry) return [packDiagnostic(PackCodes.missingManifest, MANIFEST_PATH, 'The archive has no characterpack.json at its root.')];
  if (manifestEntry.uncompressedSize > limits.maxManifestBytes)
    return [packDiagnostic(PackCodes.manifestSyntax, MANIFEST_PATH, `The manifest's declared size ${manifestEntry.uncompressedSize} exceeds ${limits.maxManifestBytes} bytes.`)];
  const manifestBytes = yield* readEntryData(manifestEntry);
  if (!(manifestBytes instanceof Uint8Array)) return [manifestBytes];
  let root: JValue;
  try {
    root = parseStrictJson(manifestBytes, limits.maxJsonDepth);
  } catch (e) {
    if (e instanceof JsonSyntaxError) return [packDiagnostic(PackCodes.manifestSyntax, MANIFEST_PATH, e.message)];
    throw e;
  }
  const read = readManifest(root, directory, limits);
  if (!read.manifest || read.diagnostics.some((d) => d.severity === 'error')) return read.diagnostics;
  return {
    directory, manifest: read.manifest, digest: canonicalDigest(root), diagnostics: read.diagnostics, unavailableResources: read.unavailableResources,
    undeclaredEntries: read.undeclaredEntries,
  };
}

/**
 * An opened CharacterPack package (CharacterPack.md §12).
 *
 * Opening reads the end record, the central directory, the local headers and data descriptors, and inflates the manifest only (§10.1,
 * §10.3); nothing else is inflated or decoded until it is requested. Nothing is ever written anywhere. Every entry read inflates with
 * bounds on both sides and verifies size, CRC-32, SHA-256 and the content check of its media type (§10.2); a failed read makes only that
 * entry unavailable. Problems in the package are values ({@link PackDiagnostic}); only misuse (a read after {@link close}, a synchronous
 * read of a pack opened from an asynchronous input) and failures of the input itself throw.
 *
 * Reads are synchronous for packs opened from bytes or a synchronous {@link PackInput} ({@link open}); the `…Async` operations work for
 * every pack, including packs opened from a `Blob` with {@link openAsync} (random access with `slice`). A pack is immutable.
 * {@link close} releases the input; characters, scripts and resources already returned stay valid (they own their bytes).
 */
export class CharacterPack {
  private closed = false;
  private inflated = 1;

  private constructor(
    private readonly syncInput: PackInput | null,
    private readonly asyncInput: AsyncPackInput,
    /** @internal */ readonly directory: ZipDirectory,
    /** The parsed manifest. */
    readonly manifest: PackManifest,
    /** The package digest (§11.2): SHA-256 of the manifest's canonical serialization, lowercase hex. */
    readonly digest: string,
    /** Warnings found by opening (§14). */
    readonly warnings: readonly PackDiagnostic[],
    /** @internal */ readonly unavailableResources: readonly PackResourceEntry[],
    /** @internal */ readonly undeclaredEntries: readonly ZipEntry[],
  ) {}

  get characters(): readonly PackCharacterEntry[] {
    return this.manifest.characters;
  }
  get scripts(): readonly PackScriptEntry[] {
    return this.manifest.scripts;
  }
  get resources(): readonly PackResourceEntry[] {
    return this.manifest.resources;
  }
  /** @internal Number of entries inflated so far (the manifest included); lets tests prove lazy loading. */
  get inflatedEntries(): number {
    return this.inflated;
  }

  /**
   * Opens a package held in memory (not copied: the caller must not change it while the pack is open) or behind a synchronous
   * {@link PackInput}. Problems in the package are diagnostics in the result; limits above the defaults are misuse (`RangeError`).
   */
  static open(source: PackSource, options: PackOptions = {}): PackOpenResult {
    const limits = resolvePackLimits(options.limits);
    const input = isInput(source) ? source : packInputFromBytes(source);
    let result: PackOpenResult | null = null;
    try {
      const loaded = runSync(load(input.length, limits), input);
      result = CharacterPack.result(input, wrapSync(input), loaded);
      return result;
    } finally {
      if (!result?.pack) input.close?.();
    }
  }

  /**
   * Opens a package from a `Blob`/`File` (read with `slice`, never as a whole), an asynchronous or synchronous input, or bytes. A pack
   * opened from bytes or a {@link PackInput} given as such also allows the synchronous reads; any other pack only the `…Async` ones.
   */
  static async openAsync(source: AsyncPackSource, options: PackOptions = {}): Promise<PackOpenResult> {
    const limits = resolvePackLimits(options.limits);
    let input: AsyncPackInput, sync: PackInput | null = null;
    if (typeof Blob !== 'undefined' && source instanceof Blob) input = packInputFromBlob(source);
    else if (isInput(source)) input = source as unknown as AsyncPackInput;
    else {
      sync = packInputFromBytes(source as Uint8Array | ArrayBuffer | ArrayBufferView);
      input = wrapSync(sync);
    }
    let result: PackOpenResult | null = null;
    try {
      const loaded = await runAsync(load(input.length, limits), input);
      result = CharacterPack.result(sync, input, loaded);
      return result;
    } finally {
      if (!result?.pack) input.close?.();
    }
  }

  private static result(sync: PackInput | null, input: AsyncPackInput, loaded: Loaded | readonly PackDiagnostic[]): PackOpenResult {
    if (!('manifest' in loaded)) return new PackOpenResult(null, Object.freeze([...(loaded as readonly PackDiagnostic[])]));
    const l = loaded as Loaded;
    const warnings = Object.freeze([...l.diagnostics]);
    const pack = new CharacterPack(sync, input, l.directory, l.manifest, l.digest, warnings, l.unavailableResources, l.undeclaredEntries);
    return new PackOpenResult(pack, warnings);
  }

  /** The variant of script `id` that §9 selects for `languages` (default: the package's languages), or null when no script has the id. */
  selectScript(id: string, languages?: readonly string[] | null): PackScriptEntry | null {
    return this.selectVariant(this.scripts.filter((s) => s.id === id), languages);
  }

  /** The variant of resource `id` that §9 selects for `languages`, or null. */
  selectResource(id: string, languages?: readonly string[] | null): PackResourceEntry | null {
    return this.selectVariant(this.resources.filter((r) => r.id === id), languages);
  }

  /**
   * Language selection (§9): RFC 4647 lookup of each preferred tag in order; the language-neutral variant; the variant whose language
   * comes first in the package's `languages`; otherwise none.
   */
  /** @internal */
  selectVariant<T extends { readonly language: string | null }>(variants: readonly T[], languages?: readonly string[] | null): T | null {
    if (variants.length === 0) return null;
    const tags = variants.map((v) => v.language ?? '');
    for (const preferred of languages ?? this.manifest.languages) {
      if (typeof preferred !== 'string') continue;
      const k = lookupLanguage(preferred, tags);
      if (k >= 0) return variants[k]!;
    }
    const neutral = variants.find((v) => v.language === null);
    if (neutral) return neutral;
    for (const packageLanguage of this.manifest.languages)
      for (const v of variants) if (languageTagsEqual(v.language, packageLanguage)) return v;
    return null;
  }

  /**
   * Reads and verifies character `id` (§10.2), then opens it with the existing ACS readers (ACS 2.x or ACS 1.5 by signature, §7). Errors:
   * `unknown-id`, `decompression`, `integrity`, `character-invalid` (with the reader's code in `detail`), `character-mismatch` (the ACS
   * GUID differs from `guid`).
   */
  openCharacter(id: string): PackCharacterResult {
    return this.run(this.openCharacterIo(id));
  }
  async openCharacterAsync(id: string): Promise<PackCharacterResult> {
    return this.runAsync(this.openCharacterIo(id));
  }

  /** Reads and verifies the variant of script `id` that §9 selects for `languages`. Errors: `unknown-id`, `decompression`, `integrity`.
   * Parsing is the CharacterScript module's job. */
  readScript(id: string, languages?: readonly string[] | null): PackScriptResult {
    return this.run(this.readScriptIo(id, languages));
  }
  async readScriptAsync(id: string, languages?: readonly string[] | null): Promise<PackScriptResult> {
    return this.runAsync(this.readScriptIo(id, languages));
  }

  /**
   * Reads and verifies the variant of resource `id` that §9 selects for `languages`, including the content check of its media type (§8).
   * Errors: `unknown-id`, `unsupported-media-type` (a media type of a newer minor version, §14), `decompression`, `integrity`,
   * `content-type-mismatch`.
   */
  readResource(id: string, languages?: readonly string[] | null): PackResourceResult {
    return this.run(this.readResourceIo(id, languages));
  }
  async readResourceAsync(id: string, languages?: readonly string[] | null): Promise<PackResourceResult> {
    return this.runAsync(this.readResourceIo(id, languages));
  }

  /** `script-unsupported` (§14) when the package requires a CharacterScript level above `supported`, otherwise null: what the pack bridge
   * reports, without parsing, when a host asks it to run a script it cannot run. */
  checkScriptSupport(supported: PackVersion): PackDiagnostic | null {
    const required = this.manifest.requiredScriptVersion;
    if (!required || PackVersion.compare(required, supported) <= 0) return null;
    return packDiagnostic(PackCodes.scriptUnsupported, '/requires/characterScript',
      `The package requires CharacterScript ${PackVersion.format(required)}; the installed module supports ${PackVersion.format(supported)}.`);
  }

  /** Validates the package at `level` (§12.1) with an optional script checker (§12.2) and host interface descriptions (CharacterScript.md
   * §10.2, JSON texts) passed through to it. */
  validate(level: PackValidationLevel, scriptChecker?: PackScriptChecker | null, interfaceDescriptions?: readonly string[]): PackValidationReport {
    return this.run(validatePack(this, level, scriptChecker ?? null, interfaceDescriptions ?? []));
  }
  async validateAsync(level: PackValidationLevel, scriptChecker?: PackScriptChecker | null, interfaceDescriptions?: readonly string[]): Promise<PackValidationReport> {
    return this.runAsync(validatePack(this, level, scriptChecker ?? null, interfaceDescriptions ?? []));
  }

  /** Releases the input. Results already returned stay valid; later reads throw `DisposedError`; the manifest and metadata stay available. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.asyncInput.close?.();
  }

  private run<T>(io: Io<T>): T {
    if (this.closed) throw new DisposedError('The character pack is closed.');
    if (!this.syncInput) throw new TypeError('The pack was opened from an asynchronous input; use the …Async operations.');
    return runSync(io, this.syncInput);
  }

  private async runAsync<T>(io: Io<T>): Promise<T> {
    if (this.closed) throw new DisposedError('The character pack is closed.');
    return runAsync(io, this.asyncInput);
  }

  private *openCharacterIo(id: string): Io<PackCharacterResult> {
    const entry = this.characters.find((c) => c.id === id);
    if (!entry) return characterResult(null, null, null, packDiagnostic(PackCodes.unknownId, '', `No character has the id "${id}".`));
    return yield* this.openCharacterEntry(entry);
  }

  /** @internal */
  *openCharacterEntry(entry: PackCharacterEntry): Io<PackCharacterResult> {
    const bytes = yield* this.readEntry(entry, null);
    if (!(bytes instanceof Uint8Array)) return characterResult(entry, null, null, bytes);
    const format = detectFormat(bytes);
    let source: CharacterSource;
    try {
      if (format === null) throw new AcsFormatError('signature', 'The entry is neither an ACS 2.x file (C3 AB CD AB) nor an ACS 1.5 compound file.');
      source = CharacterSource.fromBytes(bytes, this.manifest.id + '/' + entry.id);
    } catch (e) {
      return characterResult(entry, null, format, characterFailure(entry, e));
    }
    if (entry.guid !== null && source.character.guid !== entry.guid)
      return characterResult(entry, null, format, packDiagnostic(PackCodes.characterMismatch, entry.path,
        `The ACS GUID ${source.character.guid} differs from the manifest's guid ${entry.guid}.`));
    return characterResult(entry, source, format, null);
  }

  private *readScriptIo(id: string, languages?: readonly string[] | null): Io<PackScriptResult> {
    const entry = this.selectScript(id, languages);
    if (!entry) return scriptResult(null, null, null, packDiagnostic(PackCodes.unknownId, '', `No script has the id "${id}".`));
    const bytes = yield* this.readEntry(entry, null);
    if (!(bytes instanceof Uint8Array)) return scriptResult(entry, entry.language, null, bytes);
    return scriptResult(entry, entry.language, bytes, null);
  }

  private *readResourceIo(id: string, languages?: readonly string[] | null): Io<PackResourceResult> {
    const entry = this.selectResource(id, languages);
    if (!entry) {
      const unavailable = this.unavailableResources.find((r) => r.id === id);
      return resourceResult(null, null, null, null, unavailable
        ? packDiagnostic(PackCodes.unsupportedMediaType, unavailable.pointer + '/type', `Resource "${id}" has the media type "${unavailable.type}", which this reader does not support.`)
        : packDiagnostic(PackCodes.unknownId, '', `No resource has the id "${id}".`));
    }
    const bytes = yield* this.readEntry(entry, entry.type);
    return bytes instanceof Uint8Array ? resourceResult(entry, entry.type, entry.language, bytes, null) : resourceResult(entry, entry.type, entry.language, null, bytes);
  }

  /**
   * @internal Steps 1–4 of §10.2 for a declared entry: bounded inflation, size and CRC-32 (`decompression`), SHA-256 (`integrity`), and the
   * content check of `mediaType` when given (`content-type-mismatch`).
   */
  *readEntry(entry: PackEntry, mediaType: string | null): Io<Uint8Array | PackDiagnostic> {
    const zip = this.directory.find(entry.path);
    if (!zip) throw new Error('A declared entry is missing from a verified archive.');
    const bytes = yield* this.inflate(zip);
    if (!(bytes instanceof Uint8Array)) return bytes;
    if (sha256Hex(bytes) !== entry.sha256) return packDiagnostic(PackCodes.integrity, entry.path, "The SHA-256 of the entry differs from the manifest's sha256.");
    if (mediaType !== null && PACK_MEDIA_TYPES.has(mediaType)) {
      const problem = checkContent(mediaType, bytes);
      if (problem !== null) return packDiagnostic(PackCodes.contentTypeMismatch, entry.path, `The content is not ${mediaType}: ${problem}`);
    }
    return bytes;
  }

  /** @internal Steps 1–2 of §10.2 for any archive entry. */
  *inflate(zip: ZipEntry): Io<Uint8Array | PackDiagnostic> {
    if (this.closed) throw new DisposedError('The character pack is closed.');
    this.inflated++;
    return yield* readEntryData(zip);
  }
}

function isInput(source: unknown): source is PackInput {
  return typeof source === 'object' && source !== null && !ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)
    && typeof (source as PackInput).read === 'function' && typeof (source as PackInput).length === 'number';
}

function wrapSync(input: PackInput): AsyncPackInput {
  return {
    length: input.length,
    read: async (offset, length) => input.read(offset, length),
    close: () => input.close?.(),
  };
}

function characterResult(entry: PackCharacterEntry | null, source: CharacterSource | null, format: 'acs2' | 'acs15' | null, error: PackDiagnostic | null): PackCharacterResult {
  return Object.freeze({ entry, source, format, error, succeeded: source !== null });
}

function scriptResult(entry: PackScriptEntry | null, language: string | null, bytes: Uint8Array | null, error: PackDiagnostic | null): PackScriptResult {
  return Object.freeze({ entry, language, text: bytes ? decodePackText(bytes) : null, bytes, error, succeeded: error === null });
}

function resourceResult(entry: PackResourceEntry | null, type: string | null, language: string | null, bytes: Uint8Array | null, error: PackDiagnostic | null): PackResourceResult {
  return Object.freeze({ entry, type, language, bytes, error, succeeded: error === null });
}
