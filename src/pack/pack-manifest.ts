// The manifest model (CharacterPack.md §5).
import { lookupLanguage } from './language-tags.js';
import { PackVersion } from './pack-limits.js';

/** One translation of a {@link LocalizedText}. */
export interface Translation {
  readonly language: string;
  readonly text: string;
}

/** Localized text (§5.1): a string, or language tags mapped to strings (the object form contains the package's first language). */
export class LocalizedText {
  /** @internal */
  constructor(
    /** The string form, or null for the object form. */
    readonly text: string | null,
    /** The object form in document order (empty for the string form). */
    readonly translations: readonly Translation[],
    private readonly fallbackLanguage: string,
  ) {
    Object.freeze(this);
  }

  /** The text for `languages` (RFC 4647 lookup, §9); otherwise the package's first language. */
  resolve(languages: readonly string[] = []): string {
    if (this.text !== null) return this.text;
    const keys = this.translations.map((t) => t.language);
    for (const preferred of languages) {
      const k = lookupLanguage(preferred, keys);
      if (k >= 0) return this.translations[k]!.text;
    }
    const first = lookupLanguage(this.fallbackLanguage, keys);
    return this.translations[first >= 0 ? first : 0]!.text;
  }

  toString(): string {
    return this.resolve();
  }
}

/** An author (§5.2; URLs are never fetched). */
export interface PackAuthor {
  readonly name: string;
  readonly url: string | null;
  readonly email: string | null;
}

/** A `HostObject` binding a script needs: its name and interface (§5.4). */
export interface PackHostObject {
  readonly name: string;
  readonly interface: string;
}

/** Members shared by every declared entry: path, uncompressed size and SHA-256 (§5.3–§5.5, §11.1). */
export interface PackEntry {
  readonly id: string;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  /** The JSON pointer of this entry in the manifest (for example `/scripts/2`). */
  readonly pointer: string;
}

/** A character entry (§5.3). */
export interface PackCharacterEntry extends PackEntry {
  readonly kind: 'character';
  readonly name: LocalizedText | null;
  readonly description: LocalizedText | null;
  readonly languages: readonly string[];
  readonly preview: string | null;
  readonly icon: string | null;
  /** The ACS GUID in lowercase text form, when declared. */
  readonly guid: string | null;
}

/** A script entry: one language variant of a script id (§5.4). */
export interface PackScriptEntry extends PackEntry {
  readonly kind: 'script';
  /** The BCP 47 tag as written, or null for the language-neutral variant. */
  readonly language: string | null;
  /** The `Public Sub` names in their declared spelling (compared ignoring case). */
  readonly entries: readonly string[];
  readonly title: LocalizedText | null;
  readonly hostCharacters: readonly string[];
  readonly hostObjects: readonly PackHostObject[];
}

/** A resource entry: one language variant of a resource id (§5.5). */
export interface PackResourceEntry extends PackEntry {
  readonly kind: 'resource';
  readonly language: string | null;
  /** The media type (§8). */
  readonly type: string;
  /** The declared logical duration of an `audio/mpeg` recording (§8.1); null for other types. */
  readonly durationMs: number | null;
  readonly description: LocalizedText | null;
}

/** The parsed manifest of an opened package (§5). Every member satisfied the rules of §5–§6 and §10.3. */
export interface PackManifest {
  /** The `characterpack` format version. */
  readonly formatVersion: PackVersion;
  readonly id: string;
  /** The SemVer content version (informational, §4). */
  readonly version: string;
  readonly name: LocalizedText;
  readonly description: LocalizedText | null;
  readonly authors: readonly PackAuthor[];
  readonly copyright: string | null;
  readonly license: string | null;
  readonly licenseText: string | null;
  /** The content languages, preferred first; `["und"]` when the manifest declares none (§5.2). */
  readonly languages: readonly string[];
  readonly preview: string | null;
  readonly icon: string | null;
  readonly defaultCharacter: string | null;
  readonly defaultScript: string | null;
  /** `requires.characterScript`; null when the package has no scripts and declares no requirement. */
  readonly requiredScriptVersion: PackVersion | null;
  readonly characters: readonly PackCharacterEntry[];
  readonly scripts: readonly PackScriptEntry[];
  /** The resources of supported media types. In a package of a newer minor version, resources of media types this reader does not
   * know are left out (they are unavailable, §14). */
  readonly resources: readonly PackResourceEntry[];
  /** True when the format's minor version is newer than this reader's (§14). */
  readonly isNewerMinorVersion: boolean;
}

/** @internal */
export function isNewerMinor(format: PackVersion): boolean {
  return format.minor > PackVersion.reader.minor;
}
