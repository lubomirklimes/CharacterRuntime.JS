// The validation levels of CharacterPack.md §12.1 and the mapping of script checker results of §12.2.
import { AcsFormatError } from '../acs/errors.js';
import { CharacterResources } from '../core/resources.js';
import type { CharacterPack } from './character-pack.js';
import { isMp3DurationMismatch, walkMp3Frames } from './content-checks.js';
import { asciiLower } from './language-tags.js';
import { type PackDiagnostic, PackCodes, packDiagnostic } from './pack-diagnostic.js';
import type { Io } from './pack-input.js';
import { PackVersion } from './pack-limits.js';
import type { PackHostObject, PackResourceEntry, PackScriptEntry } from './pack-manifest.js';
import { characterFailure, createReport, decodePackText, type PackValidationReport } from './pack-results.js';
import type {
  PackScriptChecker, PackValidationLevel, ScriptCheckCharacter, ScriptCheckEnvironment, ScriptCheckFacts, ScriptCheckResource, ScriptCheckResult,
} from './script-checker-port.js';

/** Image cache of the deep character check: decoded images are only checked, never kept for long. */
const DEEP_CHECK_CACHE_BYTES = 8 * 1024 * 1024;

const nameKey = (s: string) => s.toLowerCase();
const hostObjectKey = (h: PackHostObject) => h.name + '\n' + asciiLower(h.interface);

function sameSet(a: Iterable<string>, b: Iterable<string>): boolean {
  const x = new Set(a), y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
}

function list(items: Iterable<string>): string {
  return [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(', ');
}

/**
 * Validates `pack` at `level`. Each entry is read, checked and released before the next one is read (§13), so at most one entry's bytes
 * are live at a time; diagnostics and script facts are kept. Deep character findings, MP3 findings and script checker findings are
 * reported after every entry's read findings, in the order of the levels.
 */
export function* validatePack(pack: CharacterPack, level: PackValidationLevel, checker: PackScriptChecker | null,
  interfaces: readonly string[]): Io<PackValidationReport> {
  const found: PackDiagnostic[] = [...pack.warnings];
  const deepCharacters: PackDiagnostic[] = [], deepResources: PackDiagnostic[] = [], checkedScripts: PackDiagnostic[] = [];
  let uncheckedParts = false;
  /** Animation and state names of the characters whose ACS opened (the deep script environment). */
  const opened: ScriptCheckCharacter[] = [];
  const facts = new Map<PackScriptEntry, ScriptCheckFacts>();
  const deep = level === 'deep';
  const resourcesById = new Map<string, PackResourceEntry[]>();
  for (const r of pack.resources) {
    const variants = resourcesById.get(r.id);
    if (variants) variants.push(r);
    else resourcesById.set(r.id, [r]);
  }
  const visibleResources = new Map<string | null, readonly ScriptCheckResource[]>();

  if (level === 'structure') return createReport(found, false);

  // Content: every character read as in §10.2 and opened with the existing readers, and its GUID compared. Deep: every animation decoded
  // as the runtime prepares it (§12.1); animations an ACS 1.5 reader marks unavailable make the character invalid.
  for (const c of pack.characters) {
    const result = yield* pack.openCharacterEntry(c);
    if (result.error) {
      found.push(result.error);
      continue;
    }
    const source = result.source!;
    const character = source.character;
    opened.push(Object.freeze({ id: c.id, animations: character.animations.map((a) => a.name), states: [...character.states.keys()] }));
    if (!deep) continue;
    try {
      const damaged = source.document.unavailableAnimations[0];
      if (damaged) throw new AcsFormatError('legacy-' + damaged.category, `Animation '${damaged.name}' (${damaged.streamName}): ${damaged.message}`);
      const resources = new CharacterResources(source, { imageCacheBytes: DEEP_CHECK_CACHE_BYTES, frameCacheBytes: 0 });
      for (let a = 0; a < character.animations.length; a++) resources.checkAnimation(a);
      resources.dispose();
    } catch (e) {
      deepCharacters.push(characterFailure(c, e));
    }
  }

  // Every script read as in §10.2, then the script steps through the checker port (§12.2), or `script-unchecked` without a usable
  // checker. Characters were opened first, so the deep environment is complete.
  const required = pack.manifest.requiredScriptVersion;
  const usable = checker !== null && (required === null || PackVersion.compare(checker.supportedVersion, required) >= 0);
  for (const s of pack.scripts) {
    const bytes = yield* pack.readEntry(s, null);
    if (!(bytes instanceof Uint8Array)) {
      found.push(bytes);
      continue;
    }
    if (!usable) {
      checkedScripts.push(packDiagnostic(PackCodes.scriptUnchecked, s.path, checker === null
        ? 'No script checker: the script was not parsed or validated.'
        : `The script checker supports CharacterScript ${PackVersion.format(checker.supportedVersion)}; the package requires ${PackVersion.format(required!)}.`));
      continue;
    }
    const result = checker!.check(Object.freeze({
      bytes, text: decodePackText(bytes), script: s, level: deep ? 'deep' as const : 'content' as const,
      environment: deep ? environment(s) : null,
    }));
    map(s, result);
  }

  // Every resource read as in §10.2 with the content check of its media type. Deep: the MP3 frame walk and the duration estimate (§8.1).
  for (const r of pack.resources) {
    const bytes = yield* pack.readEntry(r, r.type);
    if (!(bytes instanceof Uint8Array)) {
      found.push(bytes);
      continue;
    }
    if (!deep || r.type !== 'audio/mpeg') continue;
    const walk = walkMp3Frames(bytes);
    if (typeof walk === 'string') {
      deepResources.push(packDiagnostic(PackCodes.contentTypeMismatch, r.path, 'The MP3 frame walk fails: ' + walk));
      continue;
    }
    if (isMp3DurationMismatch(walk.estimateMs, r.durationMs!))
      deepResources.push(packDiagnostic(PackCodes.audioDurationMismatch, r.path, `The frame walk estimates ${walk.estimateMs} ms; durationMs is ${r.durationMs}.`));
  }
  // Resources of media types of a newer minor version: inflation, CRC-32 and SHA-256 only (§14).
  for (const r of pack.unavailableResources) {
    const bytes = yield* pack.readEntry(r, null);
    if (!(bytes instanceof Uint8Array)) found.push(bytes);
  }
  // Undeclared entries of a newer minor version (§14): inflation and CRC-32 only. Directory entries have no data (both sizes 0).
  for (const zip of pack.undeclaredEntries) {
    const bytes = yield* pack.inflate(zip);
    if (!(bytes instanceof Uint8Array)) found.push(bytes);
  }

  found.push(...deepCharacters, ...deepResources, ...checkedScripts);
  if (deep) variantParameters();
  return createReport(found, uncheckedParts);

  function environment(script: PackScriptEntry): ScriptCheckEnvironment {
    // The resources a variant sees depend on its language only: computed once per language (and once for neutral variants).
    const key = script.language === null ? null : asciiLower(script.language);
    let resources = visibleResources.get(key);
    if (!resources) {
      const visible = script.language === null ? pack.resources
        : [...resourcesById.values()].map((variants) => pack.selectVariant(variants, [script.language!])!);
      resources = Object.freeze(visible.map((r) => Object.freeze({ id: r.id, language: r.language, type: r.type, durationMs: r.durationMs })));
      visibleResources.set(key, resources);
    }
    return Object.freeze({ characters: Object.freeze([...opened]), resources, interfaceDescriptions: Object.freeze([...interfaces]) });
  }

  function map(s: PackScriptEntry, result: ScriptCheckResult): void {
    for (const d of result.diagnostics) {
      const position = `${d.line}:${d.column}`;
      if (d.severity === 'error') {
        const code = d.code === 'character-unresolved' || d.code === 'resource-unresolved' ? PackCodes.scriptReference : PackCodes.scriptInvalid;
        checkedScripts.push(packDiagnostic(code, s.path, `CharacterScript ${d.code} at ${position}: ${d.message}`, d.code, d.line, d.column));
      } else {
        checkedScripts.push(Object.freeze({
          code: d.code, severity: 'warning' as const, path: s.path, message: `CharacterScript warning at ${position}: ${d.message}`, detail: d.code,
          line: d.line, column: d.column,
        }));
        if (d.code === 'unchecked-member' || d.code === 'unchecked-name') uncheckedParts = true;
      }
    }
    const f = result.facts;
    if (!f) return;
    facts.set(s, f);
    const r = pack.manifest.requiredScriptVersion;
    if (f.version && r && (f.version.major !== r.major || PackVersion.compare(f.version, r) > 0))
      checkedScripts.push(packDiagnostic(PackCodes.scriptVersion, s.path,
        `The script's Version ${PackVersion.format(f.version)} is not at most requires.characterScript ${PackVersion.format(r)} with the same major.`));
    const declared = new Set(s.entries.map(nameKey));
    const actual = new Set(f.publicSubs.map((p) => nameKey(p.name)));
    if (!sameSet(declared, actual))
      checkedScripts.push(packDiagnostic(PackCodes.scriptEntries, s.path,
        `The script's Public Sub procedures (${list(f.publicSubs.map((p) => p.name))}) differ from the declared entries (${list(s.entries)}).`));
    if (!deep) return;
    if (!sameSet(s.hostCharacters, f.hostCharacters))
      checkedScripts.push(packDiagnostic(PackCodes.scriptRequirements, s.path,
        `The script uses the host characters (${list(f.hostCharacters)}); the entry declares (${list(s.hostCharacters)}).`));
    if (!sameSet(s.hostObjects.map(hostObjectKey), f.hostObjects.map(hostObjectKey)))
      checkedScripts.push(packDiagnostic(PackCodes.scriptRequirements, s.path,
        `The script uses the host objects (${list(f.hostObjects.map((h) => h.name + ' As ' + h.interface))}); the entry declares (${list(s.hostObjects.map((h) => h.name + ' As ' + h.interface))}).`));
  }

  /** `script-variant-mismatch`: the parameters of an entry differ between variants of one script id (§5.4). */
  function variantParameters(): void {
    const groups = new Map<string, PackScriptEntry[]>();
    for (const s of pack.scripts) {
      if (!facts.has(s)) continue;
      const group = groups.get(s.id);
      if (group) group.push(s);
      else groups.set(s.id, [s]);
    }
    for (const group of groups.values()) {
      const first = group[0]!;
      const reference = signatures(facts.get(first)!);
      for (const s of group.slice(1)) {
        const other = signatures(facts.get(s)!);
        const differing = [...reference.keys()].filter((name) => other.has(name) && reference.get(name)!.signature !== other.get(name)!.signature)
          .map((name) => reference.get(name)!.name);
        if (differing.length > 0)
          found.push(packDiagnostic(PackCodes.scriptVariantMismatch, s.path, `The parameters of ${list(differing)} differ from the variant ${first.path}.`));
      }
    }
  }
}

/** Each public sub's parameter signature, keyed by its name ignoring case (the first spelling wins). */
function signatures(facts: ScriptCheckFacts): Map<string, { name: string; signature: string }> {
  const result = new Map<string, { name: string; signature: string }>();
  for (const p of facts.publicSubs) {
    const key = nameKey(p.name);
    if (result.has(key)) continue;
    result.set(key, {
      name: p.name,
      signature: p.parameters.map((a) => `${a.name.toLowerCase()}:${a.type.toLowerCase()}:${a.byRef ? 'ref' : 'val'}:${a.optional ? 'opt' : 'req'}:${a.isArray ? 'array' : 'scalar'}`).join(','),
    });
  }
  return result;
}
