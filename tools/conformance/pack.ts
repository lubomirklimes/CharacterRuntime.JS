// The CharacterPack conformance suite (Conformance.md §12, §14): `pack-open`, `pack-read` and `pack-validate` fixtures executed through
// the public CharacterPack API, and `pack-script-resources` (§14.5) through the pack bridge, which the caller supplies
// ({@link PackSuiteOptions.scriptResources}). Expected failures are results (`{"error": code}`, diagnostics); the runner adds no behavior.
import {
  CharacterPack, PackVersion, type PackDiagnostic, type PackLimits, type PackOpenResult, type PackScriptChecker, type PackValidationLevel,
  type PackValidationReport, DEFAULT_PACK_LIMITS,
} from '../../src/pack/index.js';
import { ConformanceError, firstDifference, hash, parse, serialize, sha256, sha256Text, type Value } from './canonical.js';

export const PACK_PROTOCOL = 'characterpack-conformance/1';
export const PACK_RESULT_PROTOCOL = 'characterpack-conformance-result/1';

/** Reads a file of the conformance repository by its path relative to the repository root (for example `pack/manifest.json`). */
export type PackFileReader = (path: string) => Uint8Array;

type Obj = { [key: string]: Value };

export interface PackSuiteOptions {
  /** Runs only the fixtures whose id it accepts. */
  readonly filter?: (id: string) => boolean;
  /**
   * The CharacterScript checker (the pack bridge, CharacterPack.md §12.2) declaring `supportedVersion`, for fixtures that name one.
   * Without it those fixtures run with a stand-in that declares the version and fails the fixture (`{"runnerError": "script-checker"}`)
   * if the pack actually asks it to check a script; such fixtures are listed in {@link PackSuiteResult.checkerDependent}.
   */
  readonly scriptChecker?: (supportedVersion: PackVersion) => PackScriptChecker;
  /**
   * The `pack-script-resources` kind (CF §14.5) through the pack bridge (CharacterPack.md §12.2), which this module does not import.
   * Without it those fixtures fail (`{"runnerError": "script-checker"}`) and are listed in {@link PackSuiteResult.checkerDependent}.
   */
  readonly scriptResources?: PackScriptResourcesRunner;
  /** `sync` (default): `CharacterPack.open` and the synchronous reads; `async`: `openAsync` over an asynchronous input (Blob-like
   * random access) and the `…Async` reads. */
  readonly mode?: 'sync' | 'async';
}

/** The input of a `pack-script-resources` fixture (CF §14.5), decoded and checked. */
export interface PackScriptResourcesRequest {
  readonly script: string;
  /** The host's preferred tags; null when the host passes none. */
  readonly languages: readonly string[] | null;
  readonly resources: readonly string[];
  /** The `advance` target of the run in milliseconds; null without `run`. */
  readonly advance: number | null;
}

/**
 * Loads a script from the opened package with the pack bridge and returns the result of CF §14.5. `mode` is the suite's mode: `async`
 * loads with the bridge's asynchronous path (`loadScriptAsync`). The package stays open until the returned promise settles.
 */
export type PackScriptResourcesRunner = (pack: CharacterPack, request: PackScriptResourcesRequest, mode: 'sync' | 'async') => Value | Promise<Value>;

export interface PackFixtureResult {
  readonly id: string;
  readonly group: string;
  readonly pass: boolean;
  readonly expectedSha256: string;
  readonly sha256: string;
  readonly actual: Value;
  readonly difference: string | null;
  /**
   * True when the fixture needs the pack bridge but it was not supplied: the pack asked the script checker to check a script and no
   * checker was supplied, or a `pack-script-resources` fixture ran without {@link PackSuiteOptions.scriptResources}.
   */
  readonly needsScriptChecker: boolean;
  /** The message of an unexpected exception (`runnerError: exception`), for diagnosis. */
  readonly exception: string | null;
}

export interface PackSuiteResult {
  readonly fixtures: readonly PackFixtureResult[];
  readonly passed: number;
  readonly failed: number;
  readonly suiteSha256: string;
  readonly expectedSuiteSha256: string;
  readonly manifestSuiteSha256: string;
  /** Ids of the fixtures that need the pack bridge (see {@link PackSuiteOptions.scriptChecker}, {@link PackSuiteOptions.scriptResources}). */
  readonly checkerDependent: readonly string[];
}

const decoder = new TextDecoder();

function text(o: Obj, key: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new ConformanceError('fixture', `Input member '${key}' (text) is missing.`);
  return v;
}

function int(o: Obj, key: string, fallback?: number): number {
  const v = o[key];
  if (typeof v === 'number') return v;
  if (fallback !== undefined) return fallback;
  throw new ConformanceError('fixture', `Input member '${key}' (integer) is missing.`);
}

function isObj(v: Value | undefined): v is Obj {
  return v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v);
}

function members(input: Obj, kind: string, ...allowed: string[]): void {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new ConformanceError('fixture', `'${key}' is not an input member of ${kind}.`);
}

function base64(value: string): Uint8Array {
  const binary = atob(value.replace(/\s+/g, ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hex(value: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i += 2) bytes.push(parseInt(value.substring(i, i + 2), 16));
  return bytes;
}

/** The mutation list of a malformed-input fixture, applied in order (Conformance.md §4). */
export function mutateArchive(source: Uint8Array, mutations: Value | undefined): Uint8Array {
  if (mutations === undefined || mutations === null) return source;
  if (!Array.isArray(mutations)) throw new ConformanceError('fixture', "'mutations' is a list.");
  let bytes = Array.from(source);
  for (const m of mutations) {
    if (!isObj(m)) throw new ConformanceError('fixture', 'A mutation is an object.');
    const op = text(m, 'op'), offset = int(m, 'offset', 0);
    switch (op) {
      case 'truncate': bytes = bytes.slice(0, int(m, 'length')); break;
      case 'set': hex(text(m, 'hex')).forEach((b, i) => (bytes[offset + i] = b)); break;
      case 'u16': { const v = int(m, 'value'); bytes[offset] = v & 0xff; bytes[offset + 1] = (v >> 8) & 0xff; break; }
      case 'u32': { const v = int(m, 'value'); for (let i = 0; i < 4; i++) bytes[offset + i] = Math.floor(v / 2 ** (8 * i)) & 0xff; break; }
      case 'append': bytes.push(...hex(text(m, 'hex'))); break;
      case 'insert': bytes.splice(offset, 0, ...hex(text(m, 'hex'))); break;
      default: throw new ConformanceError('fixture', 'Unknown mutation: ' + op);
    }
  }
  return Uint8Array.from(bytes);
}

/** The lower limits of CP §13 a fixture may set: `packageSize`, `entries`, `entrySize`, `totalSize`. */
function limitsOf(value: Value | undefined): Partial<PackLimits> {
  if (value === undefined || value === null) return {};
  if (!isObj(value)) throw new ConformanceError('fixture', "'limits' is an object.");
  const limits: { -readonly [K in keyof PackLimits]?: number } = {};
  const keys: Record<string, keyof PackLimits> = { packageSize: 'maxPackageBytes', entries: 'maxEntries', entrySize: 'maxEntryBytes', totalSize: 'maxTotalBytes' };
  for (const [key, n] of Object.entries(value)) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) throw new ConformanceError('fixture', `Pack limit '${key}' is not a positive integer.`);
    const target = keys[key];
    if (!target || n > DEFAULT_PACK_LIMITS[target]) throw new ConformanceError('fixture', `'${key}' = ${n} is not a lower pack limit of CP §13.`);
    limits[target] = n;
  }
  return limits;
}

/** A stand-in checker for runs without the CharacterScript bridge: it declares the version and refuses to check. */
class MissingChecker implements PackScriptChecker {
  called = false;
  constructor(readonly supportedVersion: PackVersion) {}
  check(): never {
    this.called = true;
    throw new ConformanceError('script-checker', 'The fixture needs a CharacterScript checker (the pack bridge), and none was supplied.');
  }
}

/** Executes pack fixtures through the public API (synchronously or asynchronously). */
class PackSession {
  missing: MissingChecker | null = null;
  missingBridge = false;
  constructor(private readonly readFile: PackFileReader, private readonly options: PackSuiteOptions, private readonly inputFiles: ReadonlyMap<string, string>) {}

  private get async(): boolean {
    return this.options.mode === 'async';
  }

  async execute(kind: string, input: Obj): Promise<Value> {
    switch (kind) {
      case 'pack-open': return this.open(input);
      case 'pack-read': return this.read(input);
      case 'pack-validate': return this.validate(input);
      case 'pack-script-resources': return this.scriptResources(input);
      default: throw new ConformanceError('fixture-kind', 'Unknown fixture kind: ' + kind);
    }
  }

  private async openArchive(input: Obj): Promise<PackOpenResult> {
    const name = text(input, 'archive');
    const bytes = base64(decoder.decode(this.readFile(this.inputFiles.get(name) ?? `pack/inputs/${name}.b64`)));
    if (text(input, 'archiveSha256') !== sha256(bytes)) throw new ConformanceError('input-hash', `Input '${name}' does not have the SHA-256 the fixture names.`);
    const archive = mutateArchive(bytes, input['mutations']);
    const options = { limits: limitsOf(input['limits']) };
    if (!this.async) return CharacterPack.open(archive, options);
    // Blob-like random access: every read is an asynchronous copy of the requested range.
    return CharacterPack.openAsync({ length: archive.length, read: async (offset: number, length: number) => archive.slice(offset, offset + length) }, options);
  }

  private async open(input: Obj): Promise<Value> {
    members(input, 'pack-open', 'archive', 'archiveSha256', 'mutations', 'limits');
    const opened = await this.openArchive(input);
    const pack = opened.pack;
    if (!pack) return error(opened.error!);
    try {
      return {
        digest: pack.digest,
        characters: pack.characters.map((c) => ({ id: c.id, path: c.path, size: c.size })),
        scripts: pack.scripts.map((s) => ({ id: s.id, language: s.language, entries: [...s.entries] })),
        resources: pack.resources.map((r) => ({ id: r.id, language: r.language, type: r.type, size: r.size, durationMs: r.durationMs })),
        warnings: sortBy(opened.warnings, (w) => [w.path, w.code]).map((w) => ({ code: w.code, path: w.path })),
      };
    } finally {
      pack.close();
    }
  }

  private async read(input: Obj): Promise<Value> {
    members(input, 'pack-read', 'archive', 'archiveSha256', 'mutations', 'limits', 'reads');
    const reads = input['reads'];
    if (!Array.isArray(reads)) throw new ConformanceError('fixture', "Input member 'reads' (list) is missing.");
    const requests = reads.map((r) => {
      if (!isObj(r)) throw new ConformanceError('fixture', 'A read is an object.');
      return r;
    });
    const opened = await this.openArchive(input);
    const pack = opened.pack;
    if (!pack) return error(opened.error!);
    try {
      const results: Value[] = [];
      for (const r of requests) results.push(await this.readOne(pack, r));
      return { reads: results };
    } finally {
      pack.close();
    }
  }

  private async readOne(pack: CharacterPack, read: Obj): Promise<Value> {
    for (const key of Object.keys(read))
      if (key !== 'kind' && key !== 'id' && key !== 'languages') throw new ConformanceError('fixture', `'${key}' is not a member of a read.`);
    const id = text(read, 'id');
    let languages: string[] | null = null;
    if ('languages' in read) {
      const list = read['languages'];
      if (!Array.isArray(list) || !list.every((l) => typeof l === 'string')) throw new ConformanceError('fixture', "'languages' lists language tags.");
      languages = list as string[];
    }
    switch (text(read, 'kind')) {
      case 'character': {
        if (languages !== null) throw new ConformanceError('fixture', 'A character read has no languages.');
        const c = this.async ? await pack.openCharacterAsync(id) : pack.openCharacter(id);
        if (c.error) return error(c.error);
        // The entry is verified against this hash (CP §10.2).
        return got(id, null, c.format!, c.entry!.sha256);
      }
      case 'script': {
        const s = this.async ? await pack.readScriptAsync(id, languages) : pack.readScript(id, languages);
        return s.error ? error(s.error) : got(id, s.language, 'text/x-charscript', sha256(s.bytes!));
      }
      case 'resource': {
        const r = this.async ? await pack.readResourceAsync(id, languages) : pack.readResource(id, languages);
        return r.error ? error(r.error) : got(id, r.language, r.type!, sha256(r.bytes!));
      }
      default: throw new ConformanceError('fixture', "A read's kind is character, script or resource.");
    }
  }

  private async validate(input: Obj): Promise<Value> {
    members(input, 'pack-validate', 'archive', 'archiveSha256', 'mutations', 'limits', 'level', 'scriptChecker', 'interfaces');
    const levelText = text(input, 'level');
    if (levelText !== 'structure' && levelText !== 'content' && levelText !== 'deep') throw new ConformanceError('fixture', "'level' is structure, content or deep.");
    const level: PackValidationLevel = levelText;
    const declared = input['scriptChecker'];
    let checker: PackScriptChecker | null = null;
    if (declared !== 'none') {
      const version = isObj(declared) && Object.keys(declared).length === 1 && typeof declared['supportedVersion'] === 'string'
        ? PackVersion.tryParse(declared['supportedVersion']) : null;
      if (!version) throw new ConformanceError('fixture', `'scriptChecker' is "none" or {"supportedVersion": "M.m"}.`);
      if (this.options.scriptChecker) checker = this.options.scriptChecker(version);
      else checker = this.missing = new MissingChecker(version);
    }
    const interfacesValue = input['interfaces'];
    const interfaces = (Array.isArray(interfacesValue) ? interfacesValue : []).map((i) => {
      if (!isObj(i)) throw new ConformanceError('fixture', "'interfaces' lists interface descriptions (objects).");
      return serialize(i);
    });
    const opened = await this.openArchive(input);
    let report: PackValidationReport;
    try {
      report = this.async ? await opened.validateAsync(level, checker, interfaces) : opened.validate(level, checker, interfaces);
    } finally {
      opened.pack?.close();
    }
    const diagnostics = report.diagnostics.map((d) => ({ d, scriptCode: d.code === 'script-invalid' ? d.detail : null }));
    return {
      result: report.result,
      diagnostics: sortBy(diagnostics, (x) => [x.d.path, x.d.code, x.scriptCode]).map(({ d, scriptCode }) => {
        const o: Obj = { code: d.code, severity: d.severity, path: d.path };
        if (scriptCode !== null) o['scriptCode'] = scriptCode; // the CharacterScript code of script-invalid (CF §14.4)
        return o;
      }),
    };
  }

  private async scriptResources(input: Obj): Promise<Value> {
    members(input, 'pack-script-resources', 'archive', 'archiveSha256', 'mutations', 'limits', 'script', 'languages', 'resources', 'run');
    const script = text(input, 'script');
    let languages: string[] | null = null;
    if ('languages' in input) {
      const list = input['languages'];
      if (!Array.isArray(list) || !list.every((l) => typeof l === 'string')) throw new ConformanceError('fixture', "'languages' lists language tags.");
      languages = list as string[];
    }
    const ids = input['resources'];
    if (!Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) throw new ConformanceError('fixture', "'resources' lists resource ids.");
    let advance: number | null = null;
    if ('run' in input) {
      const run = input['run'];
      const ms = isObj(run) && Object.keys(run).length === 1 ? run['advance'] : undefined;
      if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 0) throw new ConformanceError('fixture', `'run' is {"advance": milliseconds}.`);
      advance = ms;
    }
    const runner = this.options.scriptResources;
    if (!runner) {
      this.missingBridge = true;
      throw new ConformanceError('script-checker', 'The fixture needs the pack bridge (CharacterScript), and none was supplied.');
    }
    const opened = await this.openArchive(input);
    const pack = opened.pack;
    if (!pack) return error(opened.error!);
    try {
      return await runner(pack, { script, languages, resources: ids as string[], advance }, this.async ? 'async' : 'sync');
    } finally {
      pack.close();
    }
  }
}

/** Stable ordinal sort by a list of keys (null before any string). */
function sortBy<T>(items: readonly T[], keys: (item: T) => (string | null)[]): T[] {
  const compare = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : a > b ? 1 : 0);
  return items.map((item, index) => ({ item, index, k: keys(item) }))
    .sort((x, y) => {
      for (let i = 0; i < x.k.length; i++) {
        const c = compare(x.k[i]!, y.k[i]!);
        if (c !== 0) return c;
      }
      return x.index - y.index;
    })
    .map((x) => x.item);
}

function error(e: PackDiagnostic): Value {
  return { error: e.code };
}

function got(id: string, language: string | null, type: string, sha: string): Value {
  return { id, language, type, sha256: sha };
}

/** Runs one pack fixture file and compares its canonical result with the expected one. */
export async function runPackFixture(fixtureBytes: Uint8Array, readFile: PackFileReader, options: PackSuiteOptions = {},
  inputFiles: ReadonlyMap<string, string> = new Map()): Promise<PackFixtureResult> {
  const fixture = parse(decoder.decode(fixtureBytes)) as Obj;
  if (fixture['format'] !== PACK_PROTOCOL) throw new ConformanceError('fixture', 'Unsupported fixture format.');
  const id = text(fixture, 'id'), group = text(fixture, 'group'), kind = text(fixture, 'kind'), expectedSha256 = text(fixture, 'expectedSha256');
  const input = fixture['input'];
  if (!isObj(input) || !('expected' in fixture)) throw new ConformanceError('fixture', `Fixture ${id} is incomplete.`);
  const expected = fixture['expected']!;
  const session = new PackSession(readFile, options, inputFiles);
  let actual: Value, exception: string | null = null;
  try {
    actual = await session.execute(kind, input);
  } catch (e) {
    if (e instanceof ConformanceError) actual = { runnerError: e.code };
    else {
      actual = { runnerError: 'exception' };
      exception = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    }
  }
  const actualSha256 = hash(actual);
  let difference = firstDifference(expected, actual);
  if (difference === null && hash(expected) !== expectedSha256) difference = '$: expectedSha256 does not match the expected value of the fixture file';
  return {
    id, group, pass: difference === null, expectedSha256, sha256: actualSha256, actual, difference,
    needsScriptChecker: (session.missing?.called ?? false) || session.missingBridge, exception,
  };
}

function digest(lines: { id: string; sha: string }[]): string {
  return sha256Text([...lines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((l) => `${l.id} ${l.sha}\n`).join(''));
}

/** Runs every fixture of `pack/manifest.json` (optionally filtered) and computes the suite digests (Conformance.md §8, §12.4). */
export async function runPackSuite(readFile: PackFileReader, options: PackSuiteOptions = {}): Promise<PackSuiteResult> {
  const manifest = parse(decoder.decode(readFile('pack/manifest.json'))) as Obj;
  if (manifest['format'] !== PACK_PROTOCOL) throw new ConformanceError('manifest', 'Not a pack conformance manifest of format ' + PACK_PROTOCOL + '.');
  const entries = manifest['fixtures'];
  const inputs = manifest['inputs'];
  if (!Array.isArray(entries) || !Array.isArray(inputs)) throw new ConformanceError('manifest', 'The manifest lists no fixtures or inputs.');
  const manifestSuiteSha256 = text(manifest, 'suiteSha256');
  if (digest(entries.map((f) => ({ id: text(f as Obj, 'id'), sha: text(f as Obj, 'sha256') }))) !== manifestSuiteSha256)
    throw new ConformanceError('manifest', "The manifest's suiteSha256 does not match its fixture list.");
  const inputFiles = new Map<string, string>();
  for (const input of inputs as Obj[]) {
    inputFiles.set(text(input, 'name'), text(input, 'file'));
    const bytes = base64(decoder.decode(readFile(text(input, 'file'))));
    if (sha256(bytes) !== text(input, 'sha256') || bytes.length !== int(input, 'length'))
      throw new ConformanceError('input-hash', `Input ${text(input, 'name')} does not match the manifest.`);
  }
  const fixtures: PackFixtureResult[] = [];
  for (const entry of entries as Obj[]) {
    const id = text(entry, 'id');
    if (options.filter && !options.filter(id)) continue;
    let result = await runPackFixture(readFile(text(entry, 'file')), readFile, options, inputFiles);
    if (result.id !== id) throw new ConformanceError('fixture', `The manifest entry ${id} names fixture ${result.id}.`);
    if (result.pass && result.expectedSha256 !== text(entry, 'sha256')) result = { ...result, pass: false, difference: '$: the manifest lists another expected hash for this fixture' };
    fixtures.push(result);
  }
  const passed = fixtures.filter((f) => f.pass).length;
  return {
    fixtures, passed, failed: fixtures.length - passed,
    suiteSha256: digest(fixtures.map((f) => ({ id: f.id, sha: f.sha256 }))),
    expectedSuiteSha256: digest(fixtures.map((f) => ({ id: f.id, sha: f.expectedSha256 }))),
    manifestSuiteSha256,
    checkerDependent: fixtures.filter((f) => f.needsScriptChecker).map((f) => f.id),
  };
}

/** The result file of a pack suite run (Conformance.md §8, §12.4). */
export function packResultDocument(result: PackSuiteResult, implementation: string, platform: string, full = false): Value {
  const groups: Obj = {};
  for (const f of result.fixtures) {
    const g = (groups[f.group] ??= { passed: 0, total: 0 }) as { passed: number; total: number };
    g.total++;
    if (f.pass) g.passed++;
  }
  return {
    format: PACK_RESULT_PROTOCOL, implementation, platform, total: result.fixtures.length, passed: result.passed, failed: result.failed,
    suiteSha256: result.suiteSha256, expectedSuiteSha256: result.expectedSuiteSha256, groups,
    fixtures: [...result.fixtures].sort((a, b) => (a.id < b.id ? -1 : 1)).map((f) => {
      const o: Obj = { id: f.id, pass: f.pass, sha256: f.sha256 };
      if (!f.pass) {
        o['expectedSha256'] = f.expectedSha256;
        o['difference'] = f.difference;
      }
      if (full || !f.pass) o['actual'] = f.actual;
      return o;
    }),
  };
}
