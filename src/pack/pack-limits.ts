// Limits (CharacterPack.md §13), open options and `major.minor` versions (§4).

/** The limits of CharacterPack.md §13. Hosts may lower them; {@link resolvePackLimits} refuses values above the defaults. */
export interface PackLimits {
  /** Package (archive) size in bytes (`size-limit`). */
  readonly maxPackageBytes: number;
  /** Archive entries (`entry-limit`). */
  readonly maxEntries: number;
  /** Uncompressed size of one entry (`size-limit`). */
  readonly maxEntryBytes: number;
  /** Sum of the uncompressed sizes (`size-limit`). */
  readonly maxTotalBytes: number;
  /** Declared size of `characterpack.json` (`manifest-syntax`). */
  readonly maxManifestBytes: number;
  /** JSON nesting depth of the manifest (`manifest-syntax`). */
  readonly maxJsonDepth: number;
  /** Character, script and resource entries of the manifest (`manifest-invalid`). */
  readonly maxCharacters: number;
  readonly maxScripts: number;
  readonly maxResources: number;
}

/** The defaults of §13. */
export const DEFAULT_PACK_LIMITS: PackLimits = Object.freeze({
  maxPackageBytes: 512 * 1024 * 1024,
  maxEntries: 2048,
  maxEntryBytes: 128 * 1024 * 1024,
  maxTotalBytes: 1024 * 1024 * 1024,
  maxManifestBytes: 1024 * 1024,
  maxJsonDepth: 16,
  maxCharacters: 256,
  maxScripts: 1024,
  maxResources: 2048,
});

const MINIMUMS: PackLimits = {
  maxPackageBytes: 22, maxEntries: 1, maxEntryBytes: 0, maxTotalBytes: 0, maxManifestBytes: 2, maxJsonDepth: 1, maxCharacters: 0,
  maxScripts: 0, maxResources: 0,
};

/**
 * The defaults with `overrides` applied. A value that is not an integer between its minimum and its default is misuse: hosts may only
 * lower the limits (`RangeError`).
 */
export function resolvePackLimits(overrides: Partial<PackLimits> = {}): PackLimits {
  const limits = { ...DEFAULT_PACK_LIMITS, ...overrides };
  for (const key of Object.keys(DEFAULT_PACK_LIMITS) as (keyof PackLimits)[]) {
    const value = limits[key], min = MINIMUMS[key], max = DEFAULT_PACK_LIMITS[key];
    if (!Number.isInteger(value) || value < min || value > max)
      throw new RangeError(`${key} must be an integer between ${min} and ${max} (hosts may only lower the CharacterPack limits).`);
  }
  return Object.freeze(limits);
}

/** Options of `CharacterPack.open`. */
export interface PackOptions {
  /** Lower package limits (§13); unset members keep their defaults. */
  readonly limits?: Partial<PackLimits>;
}

/**
 * A `major.minor` version (the `characterpack` member, `requires.characterScript`, a script's `Version` header and a script checker's
 * supported version), compared numerically.
 */
export interface PackVersion {
  readonly major: number;
  readonly minor: number;
}

export const PackVersion = {
  /** The CharacterPack format version this reader implements. */
  reader: Object.freeze({ major: 1, minor: 0 }) as PackVersion,

  /** A version (both parts integers from 0 to 999). */
  of(major: number, minor: number): PackVersion {
    if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 0 || minor < 0 || major > 999 || minor > 999)
      throw new RangeError('A version has two integer parts from 0 to 999.');
    return Object.freeze({ major, minor });
  },

  /**
   * Parses `major "." minor`: each a decimal integer of one to three digits without leading zeros (`0` itself is allowed), so `"1.00"`
   * and `"01.0"` are refused. Null when `text` is not such a version.
   */
  tryParse(text: string | null | undefined): PackVersion | null {
    if (typeof text !== 'string') return null;
    const m = /^(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$/.exec(text);
    return m ? Object.freeze({ major: Number(m[1]), minor: Number(m[2]) }) : null;
  },

  /** Parses a version; `SyntaxError` when it is not `major.minor`. */
  parse(text: string): PackVersion {
    const version = PackVersion.tryParse(text);
    if (!version) throw new SyntaxError(`'${text}' is not a major.minor version.`);
    return version;
  },

  /** Negative, zero or positive as `a` is lower than, equal to or higher than `b`. */
  compare(a: PackVersion, b: PackVersion): number {
    return a.major !== b.major ? a.major - b.major : a.minor - b.minor;
  },

  /** `major.minor`. */
  format(v: PackVersion): string {
    return `${v.major}.${v.minor}`;
  },
};
