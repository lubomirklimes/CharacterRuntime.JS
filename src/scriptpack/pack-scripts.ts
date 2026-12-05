// Translated from CharacterRuntime.NET (MIT).

import { CharacterScript, type ScriptCharacterDescription, type ScriptResourceDescription } from '../basic/binding/index.js';
import type { ScriptDiagnostic, ScriptLimits, ScriptSyntaxTree } from '../basic/syntax/index.js';
import {
  PackCodes, PackVersion, type CharacterPack, type PackCharacterResult, type PackDiagnostic, type PackResourceEntry, type PackResourceResult,
  type PackScriptEntry, type PackScriptResult,
} from '../pack/index.js';
import {
  ScriptBindings, ScriptCreateResult, ScriptHostMisuseError, ScriptResource, ScriptResourceError, type ScriptHost, type ScriptInstanceOptions,
  type ScriptResolver,
} from '../script/index.js';

/** A character source of the package (the runtime's `CharacterSource`). */
type CharacterSource = NonNullable<PackCharacterResult['source']>;

function isMpeg(type: string): boolean {
  return type.length === 10 && type.replace(/[A-Z]/g, (c) => c.toLowerCase()) === 'audio/mpeg';
}

function equalsIgnoringAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && a.replace(/[A-Z]/g, (c) => c.toLowerCase()) === b.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function resourceError(id: string, result: PackResourceResult | null, error?: unknown): ScriptResourceError {
  if (result?.error) return new ScriptResourceError(`${result.error.code}: ${result.error.message}`);
  if (error !== undefined) return new ScriptResourceError(`Resource "${id}" was first used after its package was closed.`);
  return new ScriptResourceError(`Resource "${id}" could not be read.`);
}

function scriptResource(entry: PackResourceEntry, read: () => Uint8Array): ScriptResource {
  return new ScriptResource({
    id: entry.id, mediaType: entry.type, language: entry.language, durationMs: isMpeg(entry.type) ? (entry.durationMs ?? 0) : null, read,
  });
}

/**
 * Running scripts from an opened package (CharacterPack.md §12.2): the bridge reads a script variant, refuses a package that requires a
 * newer CharacterScript level (`script-unsupported`, CP §14, without parsing), parses the verified text and builds the CharacterScript
 * resolver (CharacterScript.md §8.1, §10.3) over the package: `LoadCharacter` opens the package's characters, `LoadResource` and
 * `LoadResString` read its resources with the language selection of CP §9 for the running variant: a variant in language L selects with
 * `[L]` only (then the neutral variant, then the package's `languages`), so it gets the variants deep validation describes for it
 * (CP §12.1); the language-neutral variant selects with the host's preferences (null: the package's `languages`).
 *
 * Statements run synchronously inside the script host's `advance`, so the resolver is synchronous. A package opened from a synchronous
 * input is read lazily, at first use; for a package opened from an asynchronous input (a `Blob`), `loadScriptAsync` reads the characters
 * and resources the script can name (its constant `LoadCharacter`, `LoadResource` and `LoadResString` ids, CS §8.1, §10.3) before the
 * instance is created.
 */
const SUPPORTED = PackVersion.of(CharacterScript.supportedMajor, CharacterScript.supportedMinor);

export const PackScripts = {
  /** The CharacterScript level this bridge runs (CS §3.1). */
  supportedVersion: SUPPORTED,

  /**
   * The resolver of a script running from `pack` (CP §12.2), reading lazily (a package opened from a synchronous input). `languages` is the
   * language preference list of the running variant (CP §9, *Scripts from a package*): for a variant in language L, `[L]` only; for the
   * language-neutral variant, the host's preferences (null: the package's `languages`). An unknown or unopenable character resolves to
   * nothing (CS §8.1: error 1031); an unknown resource to nothing (CS §10.3: error 1040). A resource's bytes are read and verified at its
   * first use; an entry that fails its integrity or content check, or a package closed before that use, is error 1042 then (CP §10.2). The
   * resolver keeps the package alive.
   */
  createResolver(pack: CharacterPack, languages: readonly string[] | null = null): ScriptResolver {
    return {
      characters: (id) => {
        try {
          const result = pack.openCharacter(id);
          return result.error ? null : result.source;
        } catch {
          return null;
        }
      },
      resources: (id) => {
        const entry = pack.selectResource(id, languages);
        if (!entry) return null;
        return scriptResource(entry, () => {
          let result: PackResourceResult;
          try {
            result = pack.readResource(id, languages);
          } catch (error) {
            throw resourceError(id, null, error);
          }
          if (result.error || !result.bytes) throw resourceError(id, result);
          return result.bytes;
        });
      },
    };
  },

  /**
   * Reads, checks and parses the variant of script `id` that CP §9 selects for `languages`, and builds its resolver (package opened from a
   * synchronous input). Errors (`PackScriptLoadResult.error`): `script-unsupported` (the package requires a CharacterScript level above
   * `supportedVersion`; the script is not read or parsed), the read errors of `CharacterPack.readScript` (`unknown-id`, `decompression`,
   * `integrity`), and `script-invalid` carrying the first CharacterScript parse error (CP §12.2), whose diagnostics are in `diagnostics`.
   * @throws the pack's `DisposedError` when the package is closed; `ScriptLimitsOutOfRange` for invalid `limits` (SDK misuse).
   */
  loadScript(pack: CharacterPack, id: string, languages: readonly string[] | null = null, limits: ScriptLimits | null = null,
    supported: PackVersion = SUPPORTED): PackScriptLoadResult {
    const unsupported = pack.checkScriptSupport(supported);
    if (unsupported) return PackScriptLoadResult.failed(null, null, [], unsupported);
    const read = pack.readScript(id, languages);
    const parsed = parseVariant(read, limits);
    if (parsed instanceof PackScriptLoadResult) return parsed;
    const preferences = runningPreferences(read.language, languages);
    return new PackScriptLoadResult(read.entry, read.language, parsed.tree, PackScripts.createResolver(pack, preferences), parsed.diagnostics, null,
      describeCharacters(pack, (cid) => pack.openCharacter(cid).source), describeResources(pack, read.language));
  },

  /**
   * `loadScript` for a package opened from an asynchronous input (or any package): reads the script variant asynchronously, then opens
   * every character the script can load and reads every resource it can use (the constant ids of its `LoadCharacter`, `LoadResource` and
   * `LoadResString` calls) with the running variant's language selection. A character that cannot be opened resolves to nothing (1031);
   * a resource that fails its check is kept as a failure (1042 at its first use). The characters of the package are opened to describe
   * them to the validator (CP §12.1).
   */
  async loadScriptAsync(pack: CharacterPack, id: string, languages: readonly string[] | null = null, limits: ScriptLimits | null = null,
    supported: PackVersion = SUPPORTED): Promise<PackScriptLoadResult> {
    const unsupported = pack.checkScriptSupport(supported);
    if (unsupported) return PackScriptLoadResult.failed(null, null, [], unsupported);
    const read = await pack.readScriptAsync(id, languages);
    const parsed = parseVariant(read, limits);
    if (parsed instanceof PackScriptLoadResult) return parsed;
    const preferences = runningPreferences(read.language, languages);
    const facts = CharacterScript.inspect(parsed.tree);
    const sources = new Map<string, CharacterSource | null>();
    for (const c of pack.characters) {
      if (sources.has(c.id)) continue;
      try {
        const result = await pack.openCharacterAsync(c.id);
        sources.set(c.id, result.error ? null : result.source);
      } catch {
        sources.set(c.id, null);
      }
    }
    const resources = new Map<string, ScriptResource>();
    for (const rid of [...facts.resourceIds, ...facts.resStringIds]) {
      if (resources.has(rid)) continue;
      const entry = pack.selectResource(rid, preferences);
      if (!entry) continue;
      let outcome: Uint8Array | ScriptResourceError;
      try {
        const result = await pack.readResourceAsync(rid, preferences);
        outcome = result.error || !result.bytes ? resourceError(rid, result) : result.bytes;
      } catch (error) {
        outcome = resourceError(rid, null, error);
      }
      resources.set(rid, scriptResource(entry, () => {
        if (outcome instanceof ScriptResourceError) throw outcome;
        return outcome;
      }));
    }
    const resolver: ScriptResolver = {
      characters: (cid) => sources.get(cid) ?? null,
      resources: (rid) => resources.get(rid) ?? null,
    };
    return new PackScriptLoadResult(read.entry, read.language, parsed.tree, resolver, parsed.diagnostics, null,
      describeCharacters(pack, (cid) => sources.get(cid) ?? null), describeResources(pack, read.language));
  },
} as const;

function parseVariant(read: PackScriptResult, limits: ScriptLimits | null): { tree: ScriptSyntaxTree; diagnostics: readonly ScriptDiagnostic[] } | PackScriptLoadResult {
  const entry = read.entry;
  if (read.error || !entry || !read.bytes) return PackScriptLoadResult.failed(entry, read.language, [], read.error);
  const parsed = CharacterScript.parse(read.bytes, limits ?? undefined);
  if (!parsed.success || !parsed.tree) {
    const first = parsed.diagnostics.find((d) => d.isError);
    const error: PackDiagnostic = Object.freeze({
      code: PackCodes.scriptInvalid, severity: 'error', path: entry.path, message: first?.message ?? 'The script does not parse.',
      detail: first?.code ?? null, line: first?.span.startLine ?? 0, column: first?.span.startColumn ?? 0,
    });
    return PackScriptLoadResult.failed(entry, read.language, parsed.diagnostics, error);
  }
  return { tree: parsed.tree, diagnostics: parsed.diagnostics };
}

/**
 * The preference list of the running variant (CP §9, *Scripts from a package*): a variant in language L resolves with `[L]` only, so it
 * gets the variants deep validation describes for it (CP §12.1); the language-neutral variant uses the host's preferences (null: the
 * package's `languages`). Used by `loadScript` and `loadScriptAsync`.
 */
function runningPreferences(language: string | null, languages: readonly string[] | null): readonly string[] | null {
  return language !== null ? [language] : languages;
}

/** The package's characters as CP §12.1 describes them to the validator: ids with animation and state names. */
function describeCharacters(pack: CharacterPack, open: (id: string) => CharacterSource | null): ScriptCharacterDescription[] {
  return pack.characters.map((c) => {
    let source: CharacterSource | null = null;
    try {
      source = open(c.id);
    } catch {
      source = null;
    }
    if (source) return { id: c.id, animations: source.character.animations.map((a) => a.name), states: [...source.character.states.keys()] };
    return { id: c.id, animations: [], states: [], isInvalid: true };
  });
}

/** The resources visible to a script variant (CP §12.1). */
function describeResources(pack: CharacterPack, language: string | null): ScriptResourceDescription[] {
  let visible: readonly PackResourceEntry[];
  if (language !== null) {
    const ids = [...new Set(pack.resources.map((r) => r.id))];
    visible = ids.map((id) => pack.selectResource(id, [language])).filter((r): r is PackResourceEntry => r !== null);
  } else {
    visible = pack.resources;
  }
  return visible.map((r) => ({
    id: r.id, type: r.type, ...(r.language === null ? {} : { language: r.language }), ...(r.durationMs === null ? {} : { durationMs: r.durationMs }),
  }));
}

/** A script variant loaded from a package by `PackScripts.loadScript` or `loadScriptAsync`. */
export class PackScriptLoadResult {
  /** @internal */
  constructor(
    /** The selected variant's manifest entry (null when no script has the id or the package was refused). */
    readonly entry: PackScriptEntry | null,
    /** The variant's language, or null for the language-neutral variant. */
    readonly language: string | null,
    /** The parsed script (null on error). */
    readonly tree: ScriptSyntaxTree | null,
    /** The resolver over the package for this variant (null on error). */
    readonly resolver: ScriptResolver | null,
    /** The CharacterScript parse diagnostics (warnings when the load succeeded). */
    readonly diagnostics: readonly ScriptDiagnostic[],
    /** The CharacterPack diagnostic that refused the load, or null. */
    readonly error: PackDiagnostic | null,
    /**
     * The package's characters with their animation and state names from the ACS headers (CP §12.1); a character that cannot be opened is
     * described as invalid.
     */
    readonly characterDescriptions: readonly ScriptCharacterDescription[] | null = null,
    /**
     * The resources visible to this variant (CP §12.1): for a variant in language L the variant of each id that CP §9 selects for L; for
     * the language-neutral variant every resource variant.
     */
    readonly resourceDescriptions: readonly ScriptResourceDescription[] | null = null,
  ) {}

  /** @internal */
  static failed(entry: PackScriptEntry | null, language: string | null, diagnostics: readonly ScriptDiagnostic[], error: PackDiagnostic | null): PackScriptLoadResult {
    return new PackScriptLoadResult(entry, language, null, null, diagnostics, error);
  }

  get succeeded(): boolean {
    return this.error === null && this.tree !== null;
  }

  /** The parsed script; throws the refusing `PackDiagnostic` (wrapped in a `PackScriptLoadError`) when the load failed. */
  get(): ScriptSyntaxTree {
    if (this.error) throw new PackScriptLoadError(this.error);
    if (!this.tree) {
      throw new PackScriptLoadError(Object.freeze({
        code: PackCodes.scriptInvalid, severity: 'error', path: this.entry?.path ?? '', message: 'The script was not loaded.', detail: null, line: 0, column: 0,
      }));
    }
    return this.tree;
  }

  /**
   * Creates an instance of the loaded script on `host` with the host's `bindings` and this variant's resolver (any resolver in `bindings`
   * is replaced). The manifest's host requirements (CP §5.4 `hostCharacters`, `hostObjects`) are checked first: a name the host does not
   * bind — names are data and match exactly (CS §4.2, §10.1) — or a host object bound with another interface (interface names compare
   * ignoring ASCII case), refuses the instance with `script-requirements` (CP §15). The binding then validates the script against an
   * environment made of the package (its characters with animations and states, the resources visible to this variant) and the host's
   * bindings: an unresolved `LoadCharacter` or `LoadResource` id, or an unknown animation or state, is a diagnostic and no instance is
   * created (CS §14).
   * @throws ScriptHostMisuseError when the script was not loaded, or for misuse of `createInstance`.
   */
  createInstance(host: ScriptHost, bindings: ScriptBindings = new ScriptBindings(), options: ScriptInstanceOptions = {}): ScriptCreateResult {
    const tree = this.tree, entry = this.entry;
    if (!this.succeeded || !tree || !entry)
      throw ScriptHostMisuseError.operation('The script was not loaded: ' + (this.error ? `${this.error.code}: ${this.error.message}` : 'no tree'));
    const characters = bindings.characters, objects = bindings.hostObjects;
    const met = entry.hostCharacters.every((name) => characters.some((c) => c.name === name))
      && entry.hostObjects.every((required) => objects.some((o) => o.name === required.name && equalsIgnoringAsciiCase(o.object.interfaceDescription.name, required.interface)));
    if (!met) return new ScriptCreateResult(null, this.diagnostics, [PackCodes.scriptRequirements]);
    const withResolver = bindings.clone();
    withResolver.resolver = this.resolver;
    withResolver.characterDescriptions = this.characterDescriptions;
    withResolver.resourceDescriptions = this.resourceDescriptions;
    return host.createInstance(tree, withResolver, options);
  }
}

/** A failed `PackScriptLoadResult.get()`: the CharacterPack diagnostic that refused the load (invalid package input). */
export class PackScriptLoadError extends Error {
  constructor(readonly diagnostic: PackDiagnostic) {
    super(`${diagnostic.code}: ${diagnostic.message}`);
    this.name = 'PackScriptLoadError';
  }
}
