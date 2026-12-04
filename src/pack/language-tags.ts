// BCP 47 language tags (CharacterPack.md §5.1, §6.2, §9): syntax, case-insensitive comparison and RFC 4647 lookup.

/** Longest accepted tag (CharacterPack.md §16, RFC 5646 §4.4.1). */
export const MAX_LANGUAGE_TAG_LENGTH = 35;

/** The regular grandfathered tags of RFC 5646 §2.2.8: they match the `langtag` production but are not langtags, and are refused. */
const REGULAR_GRANDFATHERED: ReadonlySet<string> = new Set([
  'art-lojban', 'cel-gaulish', 'no-bok', 'no-nyn', 'zh-guoyu', 'zh-hakka', 'zh-min', 'zh-min-nan', 'zh-xiang',
]);

/** ASCII lowercase (tags, identifiers and interface names are compared ignoring ASCII case only). */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

const ALPHA = /^[A-Za-z]+$/, DIGIT = /^[0-9]+$/, ALNUM = /^[A-Za-z0-9]{1,8}$/;

function isVariant(s: string): boolean {
  return (s.length >= 5 && s.length <= 8) || (s.length === 4 && s[0]! >= '0' && s[0]! <= '9');
}

/**
 * True for a well-formed RFC 5646 `langtag` (language, extlangs, script, region, variants, extensions, private use; not a grandfathered
 * or private-use-only tag) of at most 35 characters, without a repeated variant or extension singleton. The IANA registry is not used.
 */
export function isWellFormedLanguageTag(tag: string | null | undefined): boolean {
  if (typeof tag !== 'string' || tag.length === 0 || tag.length > MAX_LANGUAGE_TAG_LENGTH) return false;
  if (REGULAR_GRANDFATHERED.has(asciiLower(tag))) return false;
  const parts = tag.split('-');
  if (!parts.every((p) => ALNUM.test(p))) return false;
  if (!ALPHA.test(parts[0]!) || parts[0]!.length < 2) return false;
  let i = 1;
  if (parts[0]!.length <= 3) {
    let extlangs = 0;
    while (i < parts.length && extlangs < 3 && parts[i]!.length === 3 && ALPHA.test(parts[i]!)) { i++; extlangs++; }
  }
  if (i < parts.length && parts[i]!.length === 4 && ALPHA.test(parts[i]!)) i++; // script
  if (i < parts.length && ((parts[i]!.length === 2 && ALPHA.test(parts[i]!)) || (parts[i]!.length === 3 && DIGIT.test(parts[i]!)))) i++; // region
  const variants = new Set<string>();
  while (i < parts.length && isVariant(parts[i]!)) {
    const key = asciiLower(parts[i]!);
    if (variants.has(key)) return false;
    variants.add(key);
    i++;
  }
  const singletons = new Set<string>();
  while (i < parts.length && parts[i]!.length === 1 && asciiLower(parts[i]!) !== 'x') {
    const key = asciiLower(parts[i]!);
    if (singletons.has(key)) return false;
    singletons.add(key);
    i++;
    const start = i;
    while (i < parts.length && parts[i]!.length >= 2) i++;
    if (i === start) return false;
  }
  if (i < parts.length && asciiLower(parts[i]!) === 'x') {
    i++;
    if (i === parts.length) return false;
    i = parts.length; // private-use subtags: 1–8 alphanumerics each (checked above)
  }
  return i === parts.length;
}

/** True for `und` in any case (CharacterPack.md §6.2: not allowed as a variant language). */
export function isUndeterminedLanguage(tag: string): boolean {
  return asciiLower(tag) === 'und';
}

/** Tags are compared ignoring ASCII case (§6.2). */
export function languageTagsEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a === null || a === undefined || b === null || b === undefined) return a === b || (a == null && b == null);
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

/**
 * The RFC 4647 §3.4 lookup of one preferred tag among `available`: the tag itself, then repeatedly the tag with its last subtag removed
 * (and a single-character subtag left at the end removed with it), compared ignoring case. A wildcard `*` and a range that shrinks to
 * nothing match nothing. Returns the index of the match or −1.
 */
export function lookupLanguage(preferred: string, available: readonly string[]): number {
  if (!preferred || preferred === '*') return -1;
  let range = preferred;
  for (;;) {
    for (let k = 0; k < available.length; k++) if (languageTagsEqual(available[k], range)) return k;
    const dash = range.lastIndexOf('-');
    if (dash < 0) return -1;
    range = range.substring(0, dash);
    const previous = range.lastIndexOf('-');
    if (previous >= 0 && range.length - previous - 1 === 1) range = range.substring(0, previous);
    // A malformed tag ("-", "-cs") shrinks to nothing: it matches no variant, in particular not a language-neutral one.
    if (range.length === 0) return -1;
  }
}
