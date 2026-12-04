// Reads and checks the manifest against the prose rules of CharacterPack.md §5–§6, §10.3 and §14 (the JSON Schema of §16 is not used).
// Diagnostics are grouped in the order of the §10.3 table: version, members and values (with `unknown-member`, `unsupported-media-type`
// and `empty-package`), duplicates, entry existence, undeclared entries, reserved paths, variant rules, references.
import { PACK_MEDIA_TYPES } from './content-checks.js';
import { kindName, type JObject, type JValue } from './json.js';
import { asciiLower, isUndeterminedLanguage, isWellFormedLanguageTag, languageTagsEqual } from './language-tags.js';
import {
  isGuidText, isHttpsUrl, isPackageId, isPackId, isScriptName, isSemVer, isSha256Text, isSpdxExpression, scalarLength,
} from './manifest-syntax.js';
import { type PackDiagnostic, PackCodes, packDiagnostic, packWarning } from './pack-diagnostic.js';
import { DEFAULT_PACK_LIMITS, type PackLimits, PackVersion } from './pack-limits.js';
import {
  LocalizedText, type PackAuthor, type PackCharacterEntry, type PackEntry, type PackHostObject, type PackManifest, type PackResourceEntry,
  type PackScriptEntry,
} from './pack-manifest.js';
import { isReservedPackPath, isValidPackPath, MANIFEST_PATH } from './pack-paths.js';
import type { ZipDirectory, ZipEntry } from './zip-reader.js';

/** The result of reading a manifest: the model (null when the format version is refused) and every diagnostic, in the order of §10.3. */
export interface ManifestResult {
  readonly manifest: PackManifest | null;
  readonly diagnostics: readonly PackDiagnostic[];
  /** Resources of media types of a newer minor version (§14). */
  readonly unavailableResources: readonly PackResourceEntry[];
  /** Archive entries no known member declares, in a package of a newer minor version (§14). */
  readonly undeclaredEntries: readonly ZipEntry[];
}

const MAX_DECLARED_SIZE = DEFAULT_PACK_LIMITS.maxEntryBytes;
const MAX_DURATION_MS = 600_000;
const IMAGES = ['image/png', 'image/jpeg'], TEXTS = ['text/plain', 'text/markdown'];

/** The check phases of §10.3, in reporting order. */
const Phase = { Version: 0, Members: 1, Duplicates: 2, Entries: 3, Undeclared: 4, Reserved: 5, Variants: 6, References: 7 } as const;
type Phase = (typeof Phase)[keyof typeof Phase];

function ptr(parent: string, member: string | number): string {
  return parent + '/' + (typeof member === 'number' ? String(member) : member.replace(/~/g, '~0').replace(/\//g, '~1'));
}

function sameSet(a: readonly string[], b: readonly string[], fold: (s: string) => string): boolean {
  const x = new Set(a.map(fold)), y = new Set(b.map(fold));
  return x.size === y.size && [...x].every((v) => y.has(v));
}

const identity = (s: string) => s;
const hostObjectKey = (h: PackHostObject) => h.name + '\n' + asciiLower(h.interface);

function str(value: JValue | undefined): string | null {
  return value !== undefined && value.kind === 'string' ? value.value : null;
}

/** Reads `root` as the manifest of `directory`. */
export function readManifest(root: JValue, directory: ZipDirectory, limits: PackLimits): ManifestResult {
  const reader = new ManifestReader(limits, directory);
  const result = reader.readRoot(root);
  const ordered = reader.diagnostics.map((d, order) => ({ ...d, order })).sort((a, b) => a.phase - b.phase || a.order - b.order).map((d) => d.diagnostic);
  return { ...result, diagnostics: ordered };
}

class ManifestReader {
  readonly diagnostics: { phase: Phase; diagnostic: PackDiagnostic }[] = [];
  private newer = false;
  private readonly languages: string[] = [];
  private languagesDeclared = false;
  /** Valid paths of every manifest item, including items with other errors: their entries are declared (no follow-on `undeclared-entry`). */
  private readonly namedPaths = new Set<string>();

  constructor(private readonly limits: PackLimits, private readonly directory: ZipDirectory) {}

  private add(phase: Phase, code: string, pointer: string, message: string): void {
    this.diagnostics.push({ phase, diagnostic: packDiagnostic(code, pointer, message) });
  }
  private warn(phase: Phase, code: string, pointer: string, message: string): void {
    this.diagnostics.push({ phase, diagnostic: packWarning(code, pointer, message) });
  }
  private invalid(pointer: string, message: string): void {
    this.add(Phase.Members, PackCodes.manifestInvalid, pointer, message);
  }

  readRoot(root: JValue): Omit<ManifestResult, 'diagnostics'> {
    const none = { manifest: null, unavailableResources: [], undeclaredEntries: [] };
    if (root.kind !== 'object') {
      this.invalid('', `The manifest is ${kindName(root)}, not an object.`);
      return none;
    }
    const o = root.lookup;
    // Version (§14) decides how everything else is read.
    const formatValue = o.get('characterpack');
    if (formatValue === undefined) {
      this.invalid('/characterpack', 'The required member is missing.');
      return none;
    }
    const format = PackVersion.tryParse(str(formatValue));
    if (!format) {
      this.invalid('/characterpack', 'The format version must be a string "major.minor".');
      return none;
    }
    if (format.major !== PackVersion.reader.major) {
      this.add(Phase.Version, PackCodes.unsupportedVersion, '/characterpack',
        `Format ${PackVersion.format(format)} is not supported (this reader implements ${PackVersion.format(PackVersion.reader)}).`);
      return none;
    }
    this.newer = format.minor > PackVersion.reader.minor;

    this.members(root, '', ['characterpack', 'id', 'version', 'name', 'description', 'authors', 'copyright', 'license', 'licenseText', 'languages',
      'preview', 'icon', 'defaultCharacter', 'defaultScript', 'requires', 'characters', 'scripts', 'resources']);
    // languages first: localized text depends on the first language.
    const languagesValue = o.get('languages');
    if (languagesValue !== undefined) {
      this.languagesDeclared = true;
      const list = this.array(languagesValue, '/languages', 1, 64);
      if (list) {
        const seen = new Set<string>();
        list.forEach((item, i) => {
          const pointer = ptr('/languages', i);
          const tag = this.tag(item, pointer);
          if (tag === null) return;
          if (isUndeterminedLanguage(tag)) return this.invalid(pointer, '"und" is not allowed.');
          if (seen.has(asciiLower(tag))) return this.invalid(pointer, `The language "${tag}" is listed twice.`);
          seen.add(asciiLower(tag));
          this.languages.push(tag);
        });
      }
    }
    const id = this.required(root, '', 'id', isPackageId, "a package id (ids joined by '.', at most 128 characters)") ?? '';
    const version = this.required(root, '', 'version', isSemVer, 'a SemVer 2.0.0 version of at most 64 characters') ?? '';
    let name: LocalizedText | null = null;
    const nameValue = o.get('name');
    if (nameValue !== undefined) name = this.text(nameValue, '/name', 200, true);
    else this.invalid('/name', 'The required member is missing.');
    const descriptionValue = o.get('description');
    const description = descriptionValue !== undefined ? this.text(descriptionValue, '/description', 4000, false) : null;
    const authors: PackAuthor[] = [];
    const authorsValue = o.get('authors');
    if (authorsValue !== undefined) {
      const list = this.array(authorsValue, '/authors', 0, 32);
      list?.forEach((item, i) => {
        const a = this.author(item, ptr('/authors', i));
        if (a) authors.push(a);
      });
    }
    const copyright = this.optional(root, '', 'copyright', (s) => scalarLength(s) <= 500, 'a string of at most 500 characters');
    const license = this.optional(root, '', 'license', (s) => s.length <= 200 && isSpdxExpression(s), 'an SPDX license expression of at most 200 characters');
    const licenseText = this.optional(root, '', 'licenseText', isPackId, 'a resource id');
    const preview = this.optional(root, '', 'preview', isPackId, 'a resource id');
    const icon = this.optional(root, '', 'icon', isPackId, 'a resource id');
    const defaultCharacter = this.optional(root, '', 'defaultCharacter', isPackId, 'a character id');
    const defaultScript = this.optional(root, '', 'defaultScript', isPackId, 'a script id');
    let requires: PackVersion | null = null;
    const requiresValue = o.get('requires');
    if (requiresValue !== undefined) {
      if (requiresValue.kind !== 'object') this.invalid('/requires', 'The member must be an object.');
      else {
        this.members(requiresValue, '/requires', ['characterScript']);
        const level = this.required(requiresValue, '/requires', 'characterScript', (s) => PackVersion.tryParse(s) !== null, 'a version "major.minor" (1–3 digits each)');
        if (level !== null) requires = PackVersion.parse(level);
      }
    }

    const characters: PackCharacterEntry[] = [];
    const cv = o.get('characters');
    const characterList = cv !== undefined ? this.array(cv, '/characters', 0, Number.MAX_SAFE_INTEGER) : null;
    if (cv === undefined) this.invalid('/characters', 'The required member is missing.');
    if (characterList) {
      if (characterList.length > this.limits.maxCharacters)
        this.invalid('/characters', `${characterList.length} characters exceed the limit of ${this.limits.maxCharacters}.`);
      characterList.forEach((item, i) => {
        const c = this.character(item, ptr('/characters', i));
        if (c) characters.push(c);
      });
    }
    const scripts: PackScriptEntry[] = [];
    const sv = o.get('scripts');
    const scriptList = sv !== undefined ? this.array(sv, '/scripts', 0, Number.MAX_SAFE_INTEGER) : null;
    if (scriptList) {
      if (scriptList.length > this.limits.maxScripts) this.invalid('/scripts', `${scriptList.length} scripts exceed the limit of ${this.limits.maxScripts}.`);
      scriptList.forEach((item, i) => {
        const s = this.script(item, ptr('/scripts', i));
        if (s) scripts.push(s);
      });
    }
    const resources: PackResourceEntry[] = [];
    const rv = o.get('resources');
    const resourceList = rv !== undefined ? this.array(rv, '/resources', 0, Number.MAX_SAFE_INTEGER) : null;
    if (resourceList) {
      if (resourceList.length > this.limits.maxResources) this.invalid('/resources', `${resourceList.length} resources exceed the limit of ${this.limits.maxResources}.`);
      resourceList.forEach((item, i) => {
        const r = this.resource(item, ptr('/resources', i));
        if (r) resources.push(r);
      });
    }
    if (characterList !== null && characterList.length === 0 && (scriptList === null || scriptList.length === 0))
      this.add(Phase.Members, PackCodes.emptyPackage, '/characters', 'The package declares no character and no script.');

    const entries: PackEntry[] = [...characters, ...scripts, ...resources];
    // Duplicates (§5.3–§5.5, §6.2): ids per kind (scripts and resources per language), paths across all entries.
    this.duplicates(characters, (c) => c.id, 'id');
    this.duplicates(scripts, (s) => s.id + '\n' + asciiLower(s.language ?? ''), '(id, language)');
    this.duplicates(resources, (r) => r.id + '\n' + asciiLower(r.language ?? ''), '(id, language)');
    const paths = new Set<string>();
    for (const e of entries) {
      if (paths.has(e.path)) this.add(Phase.Duplicates, PackCodes.duplicatePath, e.pointer + '/path', `The path "${e.path}" is declared twice.`);
      paths.add(e.path);
    }

    // Entries exist with the declared size (§10.3).
    for (const e of entries) {
      const zip = this.directory.find(e.path);
      if (!zip) this.add(Phase.Entries, PackCodes.missingEntry, e.pointer + '/path', `The archive has no entry "${e.path}".`);
      else if (zip.uncompressedSize !== e.size)
        this.add(Phase.Entries, PackCodes.sizeMismatch, e.pointer + '/size', `The declared size ${e.size} differs from the archive's ${zip.uncompressedSize}.`);
    }

    // Undeclared entries (§10.3; a warning under the newer-minor rule of §14) and reserved paths (§6.1).
    const undeclared: ZipEntry[] = [];
    for (const zip of this.directory.entries) {
      if (zip.isDirectory || zip.name === MANIFEST_PATH || paths.has(zip.name) || this.namedPaths.has(zip.name)) continue;
      if (this.newer) {
        undeclared.push(zip);
        this.warn(Phase.Undeclared, PackCodes.undeclaredEntry, zip.name, 'The entry is not declared by any member this reader knows; it is ignored.');
      } else if (!isReservedPackPath(zip.name)) this.add(Phase.Undeclared, PackCodes.undeclaredEntry, zip.name, 'The entry is not declared in the manifest.');
    }
    for (const e of entries)
      if (isReservedPackPath(e.path)) this.add(Phase.Reserved, PackCodes.reservedPath, e.pointer + '/path', 'Paths under signatures/ are reserved.');
    if (!this.newer)
      for (const zip of this.directory.entries)
        if (isReservedPackPath(zip.name)) this.add(Phase.Reserved, PackCodes.reservedPath, zip.name, 'A 1.0 package has no entry under signatures/.');

    // Variant rules, requires, durationMs (§5.2, §5.4, §5.5, §6.2).
    if (sv !== undefined && requiresValue === undefined)
      this.add(Phase.Variants, PackCodes.manifestInvalid, '/requires', '"requires" is required when "scripts" is present.');
    for (const e of [...scripts, ...resources]) {
      const language = e.language;
      if (language === null) continue;
      if (isUndeterminedLanguage(language))
        this.add(Phase.Variants, PackCodes.manifestInvalid, e.pointer + '/language', '"und" is not allowed; a language-neutral variant omits "language".');
      else if (!this.languages.some((l) => languageTagsEqual(l, language)))
        this.add(Phase.Variants, PackCodes.manifestInvalid, e.pointer + '/language', `The language "${language}" is not listed in the package's "languages".`);
    }
    for (const group of groupBy(scripts, (s) => s.id)) {
      const first = group[0]!;
      for (const s of group.slice(1)) {
        if (!sameSet(s.entries, first.entries, asciiLower))
          this.add(Phase.Variants, PackCodes.manifestInvalid, s.pointer + '/entries', `The variants of script "${s.id}" declare different entries.`);
        if (!sameSet(s.hostCharacters, first.hostCharacters, identity))
          this.add(Phase.Variants, PackCodes.manifestInvalid, s.pointer + '/hostCharacters', `The variants of script "${s.id}" declare different host characters.`);
        if (!sameSet(s.hostObjects.map(hostObjectKey), first.hostObjects.map(hostObjectKey), identity))
          this.add(Phase.Variants, PackCodes.manifestInvalid, s.pointer + '/hostObjects', `The variants of script "${s.id}" declare different host objects.`);
      }
    }
    for (const group of groupBy(resources, (r) => r.id)) {
      const first = group[0]!;
      for (const r of group.slice(1))
        if (r.type !== first.type) this.add(Phase.Variants, PackCodes.manifestInvalid, r.pointer + '/type', `The variants of resource "${r.id}" have different types.`);
    }
    for (const r of resources) {
      if (!PACK_MEDIA_TYPES.has(r.type)) continue;
      if (r.type === 'audio/mpeg' && r.durationMs === null)
        this.add(Phase.Variants, PackCodes.manifestInvalid, r.pointer + '/durationMs', 'An audio/mpeg resource requires "durationMs".');
      if (r.type !== 'audio/mpeg' && r.durationMs !== null)
        this.add(Phase.Variants, PackCodes.manifestInvalid, r.pointer + '/durationMs', '"durationMs" is allowed only on audio/mpeg resources.');
    }

    // References (§6.3, §10.3): unknown-id when no item of the referenced kind has the id (whatever other kinds have it);
    // invalid-reference only when a resource with the id exists and has a media type the member does not allow.
    const characterIds = new Set(characters.map((c) => c.id));
    const scriptIds = new Set(scripts.map((s) => s.id));
    const resourceTypes = new Map<string, string>();
    for (const r of resources) if (!resourceTypes.has(r.id)) resourceTypes.set(r.id, r.type);
    const reference = (value: string | null, pointer: string, kind: string, ids: ReadonlySet<string> | null, types: readonly string[] | null) => {
      if (value === null) return;
      if (ids !== null) {
        if (!ids.has(value)) this.add(Phase.References, PackCodes.unknownId, pointer, `No ${kind} has the id "${value}".`);
        return;
      }
      const type = resourceTypes.get(value);
      if (type !== undefined) {
        if (types!.includes(type) || !PACK_MEDIA_TYPES.has(type)) return;
        this.add(Phase.References, PackCodes.invalidReference, pointer, `Resource "${value}" has type ${type}; expected ${types!.join(' or ')}.`);
        return;
      }
      this.add(Phase.References, PackCodes.unknownId, pointer, `No resource has the id "${value}".`);
    };
    reference(defaultCharacter, '/defaultCharacter', 'character', characterIds, null);
    reference(defaultScript, '/defaultScript', 'script', scriptIds, null);
    reference(preview, '/preview', 'resource', null, IMAGES);
    reference(icon, '/icon', 'resource', null, IMAGES);
    reference(licenseText, '/licenseText', 'resource', null, TEXTS);
    for (const c of characters) {
      reference(c.preview, c.pointer + '/preview', 'resource', null, IMAGES);
      reference(c.icon, c.pointer + '/icon', 'resource', null, IMAGES);
    }

    const manifest: PackManifest = Object.freeze({
      formatVersion: format, id, version, name: name ?? new LocalizedText('', [], 'und'), description, authors: Object.freeze(authors),
      copyright, license, licenseText, languages: Object.freeze(this.languagesDeclared ? [...this.languages] : ['und']), preview, icon,
      defaultCharacter, defaultScript, requiredScriptVersion: requires, characters: Object.freeze(characters), scripts: Object.freeze(scripts),
      resources: Object.freeze(resources.filter((r) => PACK_MEDIA_TYPES.has(r.type))), isNewerMinorVersion: this.newer,
    });
    return { manifest, unavailableResources: resources.filter((r) => !PACK_MEDIA_TYPES.has(r.type)), undeclaredEntries: undeclared };
  }

  private duplicates<T extends PackEntry>(items: readonly T[], key: (item: T) => string, what: string): void {
    const seen = new Set<string>();
    for (const item of items) {
      const k = key(item);
      if (seen.has(k)) this.add(Phase.Duplicates, PackCodes.duplicateId, item.pointer + '/id', `Another entry of this kind has the same ${what}.`);
      seen.add(k);
    }
  }

  /** Unknown members: errors for a minor version up to the reader's, warnings (`unknown-member`) for a newer one (§14). */
  private members(o: JObject, pointer: string, known: readonly string[]): void {
    for (const [key] of o.members) {
      if (known.includes(key)) continue;
      if (this.newer) this.warn(Phase.Members, PackCodes.unknownMember, ptr(pointer, key), `Unknown member "${key}" (ignored: the package's minor version is newer).`);
      else this.invalid(ptr(pointer, key), `Unknown member "${key}".`);
    }
  }

  private array(value: JValue, pointer: string, min: number, max: number): readonly JValue[] | null {
    if (value.kind !== 'array') {
      this.invalid(pointer, `The member must be an array, not ${kindName(value)}.`);
      return null;
    }
    if (value.items.length < min) {
      this.invalid(pointer, `The array must have at least ${min} item(s).`);
      return null;
    }
    if (value.items.length > max) {
      this.invalid(pointer, `The array must have at most ${max} items.`);
      return null;
    }
    return value.items;
  }

  private readString(value: JValue, pointer: string, rule: (s: string) => boolean, expected: string): string | null {
    if (value.kind === 'string' && rule(value.value)) return value.value;
    this.invalid(pointer, value.kind === 'string' ? `The value must be ${expected}.` : `The value must be ${expected}, not ${kindName(value)}.`);
    return null;
  }

  private required(o: JObject, pointer: string, member: string, rule: (s: string) => boolean, expected: string): string | null {
    const v = o.lookup.get(member);
    if (v !== undefined) return this.readString(v, ptr(pointer, member), rule, expected);
    this.invalid(ptr(pointer, member), 'The required member is missing.');
    return null;
  }

  private optional(o: JObject, pointer: string, member: string, rule: (s: string) => boolean, expected: string): string | null {
    const v = o.lookup.get(member);
    return v !== undefined ? this.readString(v, ptr(pointer, member), rule, expected) : null;
  }

  private tag(value: JValue, pointer: string): string | null {
    return this.readString(value, pointer, isWellFormedLanguageTag, 'a well-formed BCP 47 language tag of at most 35 characters');
  }

  private size(o: JObject, pointer: string): number | null {
    const p = ptr(pointer, 'size');
    const v = o.lookup.get('size');
    if (v === undefined) {
      this.invalid(p, 'The required member is missing.');
      return null;
    }
    if (v.kind === 'integer' && v.value >= 0n && v.value <= BigInt(MAX_DECLARED_SIZE)) return Number(v.value);
    this.invalid(p, `The size must be an integer from 0 to ${MAX_DECLARED_SIZE}.`);
    return null;
  }

  /**
   * Localized text (§5.1): a string, or an object of language tags (well-formed, not `und`, unique ignoring case) to strings that contains
   * the package's first language. Lengths count Unicode scalar values.
   */
  private text(value: JValue, pointer: string, max: number, nonEmpty: boolean): LocalizedText | null {
    const fits = (s: string) => {
      const n = scalarLength(s);
      return n <= max && (!nonEmpty || n > 0);
    };
    const first = this.languagesDeclared && this.languages.length > 0 ? this.languages[0]! : 'und';
    const limit = nonEmpty ? `1 to ${max} characters` : `at most ${max} characters`;
    if (value.kind === 'string') {
      if (fits(value.value)) return new LocalizedText(value.value, [], first);
      this.invalid(pointer, `The text must have ${limit}.`);
      return null;
    }
    if (value.kind !== 'object') {
      this.invalid(pointer, `Localized text must be a string or an object, not ${kindName(value)}.`);
      return null;
    }
    if (value.members.length === 0) {
      this.invalid(pointer, 'Localized text must have at least one language.');
      return null;
    }
    let ok = true;
    const seen = new Set<string>();
    for (const [key, text] of value.members) {
      const p = ptr(pointer, key);
      if (!isWellFormedLanguageTag(key) || isUndeterminedLanguage(key)) {
        this.invalid(p, `"${key}" is not a language tag (well-formed BCP 47, not "und").`);
        ok = false;
      } else if (seen.has(asciiLower(key))) {
        this.invalid(p, `The language "${key}" appears twice (tags are compared ignoring case).`);
        ok = false;
      } else seen.add(asciiLower(key));
      if (text.kind !== 'string' || !fits(text.value)) {
        this.invalid(p, `The text must be a string of ${limit}.`);
        ok = false;
      }
    }
    if (ok && !seen.has(asciiLower(first))) {
      this.invalid(pointer, this.languagesDeclared ? `Localized text must contain the package's first language "${first}".`
        : 'The package declares no languages, so localized text must be a string.');
      ok = false;
    }
    return ok ? new LocalizedText(null, Object.freeze(value.members.map(([language, t]) => Object.freeze({ language, text: (t as { value: string }).value }))), first) : null;
  }

  private author(value: JValue, pointer: string): PackAuthor | null {
    if (value.kind !== 'object') {
      this.invalid(pointer, 'An author must be an object.');
      return null;
    }
    this.members(value, pointer, ['name', 'url', 'email']);
    const name = this.required(value, pointer, 'name', (s) => scalarLength(s) <= 200, 'a string of at most 200 characters');
    const url = this.optional(value, pointer, 'url', (s) => scalarLength(s) <= 500 && isHttpsUrl(s), 'an https:// URL of at most 500 characters');
    const email = this.optional(value, pointer, 'email', (s) => scalarLength(s) <= 200, 'a string of at most 200 characters');
    return name === null ? null : Object.freeze({ name, url, email });
  }

  /** The members every entry has: id, path, size, sha256 (§5.3–§5.5, §11.1); null when one of them is invalid. */
  private common(o: JObject, pointer: string): { id: string; path: string; size: number; sha256: string } | null {
    const id = this.required(o, pointer, 'id', isPackId, 'an id ([a-z][a-z0-9-]{0,63})');
    const path = this.required(o, pointer, 'path', (s) => isValidPackPath(s) && s !== MANIFEST_PATH, 'a valid entry path (CharacterPack.md §6.1) other than characterpack.json');
    const size = this.size(o, pointer);
    const sha256 = this.required(o, pointer, 'sha256', isSha256Text, '64 lowercase hexadecimal digits');
    if (path !== null) this.namedPaths.add(path);
    return id !== null && path !== null && size !== null && sha256 !== null ? { id, path, size, sha256 } : null;
  }

  private character(value: JValue, pointer: string): PackCharacterEntry | null {
    if (value.kind !== 'object') {
      this.invalid(pointer, 'A character entry must be an object.');
      return null;
    }
    const o = value.lookup;
    this.members(value, pointer, ['id', 'path', 'size', 'sha256', 'name', 'description', 'languages', 'preview', 'icon', 'guid']);
    const common = this.common(value, pointer);
    const n = o.get('name'), d = o.get('description');
    const name = n !== undefined ? this.text(n, pointer + '/name', 200, true) : null;
    const description = d !== undefined ? this.text(d, pointer + '/description', 4000, false) : null;
    const tags: string[] = [];
    const lv = o.get('languages');
    const list = lv !== undefined ? this.array(lv, pointer + '/languages', 0, 64) : null;
    list?.forEach((item, i) => {
      const p = ptr(pointer + '/languages', i);
      const tag = this.tag(item, p);
      if (tag === null) return;
      if (isUndeterminedLanguage(tag)) this.invalid(p, '"und" is not allowed.');
      else tags.push(tag);
    });
    const preview = this.optional(value, pointer, 'preview', isPackId, 'a resource id');
    const icon = this.optional(value, pointer, 'icon', isPackId, 'a resource id');
    const guid = this.optional(value, pointer, 'guid', isGuidText, 'a GUID in lowercase text form (8-4-4-4-12 hexadecimal digits)');
    return common ? Object.freeze({ kind: 'character' as const, ...common, pointer, name, description, languages: Object.freeze(tags), preview, icon, guid }) : null;
  }

  private script(value: JValue, pointer: string): PackScriptEntry | null {
    if (value.kind !== 'object') {
      this.invalid(pointer, 'A script entry must be an object.');
      return null;
    }
    const o = value.lookup;
    this.members(value, pointer, ['id', 'language', 'path', 'size', 'sha256', 'entries', 'title', 'hostCharacters', 'hostObjects']);
    const common = this.common(value, pointer);
    let ok = common !== null;
    const lv = o.get('language');
    const language = lv !== undefined ? this.tag(lv, pointer + '/language') : null;
    if (lv !== undefined && language === null) ok = false;
    const entries: string[] = [];
    const ev = o.get('entries');
    if (ev === undefined) {
      this.invalid(pointer + '/entries', 'The required member is missing.');
      ok = false;
    } else {
      const list = this.array(ev, pointer + '/entries', 1, 256);
      if (!list) ok = false;
      else {
        const seen = new Set<string>();
        list.forEach((item, i) => {
          const p = ptr(pointer + '/entries', i);
          const e = this.readString(item, p, isScriptName, 'a procedure name ([A-Za-z][A-Za-z0-9_]{0,254})');
          if (e === null) {
            ok = false;
            return;
          }
          if (seen.has(asciiLower(e))) {
            this.invalid(p, `The entry "${e}" is listed twice (entries are compared ignoring case).`);
            ok = false;
            return;
          }
          seen.add(asciiLower(e));
          entries.push(e);
        });
      }
    }
    const t = o.get('title');
    const title = t !== undefined ? this.text(t, pointer + '/title', 200, true) : null;
    const hostCharacters: string[] = [];
    const hv = o.get('hostCharacters');
    const hostList = hv !== undefined ? this.array(hv, pointer + '/hostCharacters', 0, 64) : null;
    if (hostList) {
      const seen = new Set<string>();
      hostList.forEach((item, i) => {
        const p = ptr(pointer + '/hostCharacters', i);
        const h = this.readString(item, p, (s) => scalarLength(s) >= 1 && scalarLength(s) <= 64, 'a name of 1 to 64 characters');
        if (h === null) return;
        if (seen.has(h)) this.invalid(p, `The host character "${h}" is listed twice.`);
        else {
          seen.add(h);
          hostCharacters.push(h);
        }
      });
    }
    const hostObjects: PackHostObject[] = [];
    const ov = o.get('hostObjects');
    const objectList = ov !== undefined ? this.array(ov, pointer + '/hostObjects', 0, 64) : null;
    if (objectList) {
      const seen = new Set<string>();
      objectList.forEach((item, i) => {
        const p = ptr(pointer + '/hostObjects', i);
        if (item.kind !== 'object') return this.invalid(p, 'A host object must be an object.');
        this.members(item, p, ['name', 'interface']);
        const name = this.required(item, p, 'name', (s) => scalarLength(s) >= 1 && scalarLength(s) <= 64, 'a name of 1 to 64 characters');
        const type = this.required(item, p, 'interface', isScriptName, 'an interface name ([A-Za-z][A-Za-z0-9_]{0,254})');
        if (name === null || type === null) return;
        if (seen.has(name)) this.invalid(p + '/name', `The host object "${name}" is listed twice.`);
        else {
          seen.add(name);
          hostObjects.push(Object.freeze({ name, interface: type }));
        }
      });
    }
    return ok && common ? Object.freeze({
      kind: 'script' as const, ...common, pointer, language, entries: Object.freeze(entries), title, hostCharacters: Object.freeze(hostCharacters),
      hostObjects: Object.freeze(hostObjects),
    }) : null;
  }

  private resource(value: JValue, pointer: string): PackResourceEntry | null {
    if (value.kind !== 'object') {
      this.invalid(pointer, 'A resource entry must be an object.');
      return null;
    }
    const o = value.lookup;
    this.members(value, pointer, ['id', 'language', 'type', 'path', 'size', 'sha256', 'durationMs', 'description']);
    const common = this.common(value, pointer);
    let ok = common !== null;
    const lv = o.get('language');
    const language = lv !== undefined ? this.tag(lv, pointer + '/language') : null;
    if (lv !== undefined && language === null) ok = false;
    let type: string | null = null;
    const tv = o.get('type');
    if (tv === undefined) {
      this.invalid(pointer + '/type', 'The required member is missing.');
      ok = false;
    } else if (tv.kind !== 'string') {
      this.invalid(pointer + '/type', `The media type must be a string, not ${kindName(tv)}.`);
      ok = false;
    } else {
      type = tv.value;
      if (!PACK_MEDIA_TYPES.has(type)) {
        if (this.newer)
          this.warn(Phase.Members, PackCodes.unsupportedMediaType, pointer + '/type', `The media type "${type}" is not supported by this reader; the resource is unavailable.`);
        else {
          this.add(Phase.Members, PackCodes.unsupportedMediaType, pointer + '/type', `The media type "${type}" is not supported (CharacterPack.md §8).`);
          ok = false;
        }
      }
    }
    let durationMs: number | null = null;
    const dv = o.get('durationMs');
    if (dv !== undefined) {
      if (dv.kind === 'integer' && dv.value >= 1n && dv.value <= BigInt(MAX_DURATION_MS)) durationMs = Number(dv.value);
      else {
        this.invalid(pointer + '/durationMs', `The duration must be an integer from 1 to ${MAX_DURATION_MS}.`);
        ok = false;
      }
    }
    const d = o.get('description');
    const description = d !== undefined ? this.text(d, pointer + '/description', 4000, false) : null;
    return ok && common && type !== null
      ? Object.freeze({ kind: 'resource' as const, ...common, pointer, language, type, durationMs, description })
      : null;
  }
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return [...groups.values()];
}
