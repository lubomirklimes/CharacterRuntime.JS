// The CharacterScript conformance suite (Conformance.md §12, §13): `script-parse`, `script-validate`, `script-eval`, `script-run` and
// `script-semantic`
// fixtures executed through the public CharacterScript API and the script host, including the four-granularity rule of §13.6 for
// `script-run`. Also the CharacterScript checker of the pack suite (CharacterPack.md §12.2, the pack bridge `ScriptPackChecker`).
import { ScriptPackChecker } from '../../src/scriptpack/index.js';
import type { PackScriptChecker, PackVersion } from '../../src/pack/index.js';
import { ConformanceError, firstDifference, hash, parse, sha256, sha256Text, type Value } from './canonical.js';
import {
  base64, int, isObj, listOrEmpty, members, scriptEval, scriptParse, scriptSemantic, scriptValidate, text, type Obj,
} from './script-kinds.js';
import { ScriptRunSession, type NamedInput, type ScriptRunVariant } from './script-run-session.js';

export const SCRIPT_PROTOCOL = 'characterscript-conformance/1';
export const SCRIPT_RESULT_PROTOCOL = 'characterscript-conformance-result/1';

/** Reads a file of the conformance repository by its path relative to the repository root (for example `script/manifest.json`). */
export type ScriptFileReader = (path: string) => Uint8Array;

export interface ScriptSuiteOptions {
  /** Runs only the fixtures whose id it accepts. */
  readonly filter?: ((id: string) => boolean) | undefined;
}

export interface ScriptFixtureResult {
  readonly id: string;
  readonly group: string;
  readonly kind: string;
  readonly pass: boolean;
  readonly expectedSha256: string;
  readonly sha256: string;
  readonly actual: Value;
  readonly difference: string | null;
  /** The variants of §13.6 that were run (`as-written` always; the others for `script-run` fixtures without host input). */
  readonly variants: readonly ScriptRunVariant[];
  /** The message of an unexpected exception (`runnerError: exception`), for diagnosis. */
  readonly exception: string | null;
}

export interface ScriptSuiteResult {
  readonly fixtures: readonly ScriptFixtureResult[];
  readonly passed: number;
  readonly failed: number;
  readonly suiteSha256: string;
  readonly expectedSuiteSha256: string;
  readonly manifestSuiteSha256: string;
}

const decoder = new TextDecoder();

/** The variants run after `as-written` for a fixture without host input (§13.6). */
export const SCRIPT_RUN_VARIANTS: readonly ScriptRunVariant[] = ['step10', 'step70', 'oracle'];
const HOST_INPUT = ['reportClick', 'reportDoubleClick', 'hostEvent', 'hostCallComplete'];

/** The fixture's steps contain host input (§13.6: such fixtures run as written only). */
export function hasHostInput(input: Obj): boolean {
  return listOrEmpty(input, 'steps').some((s) => isObj(s) && typeof s['op'] === 'string' && HOST_INPUT.includes(s['op']));
}

/** The members the four variants must share (§13.6), with `events` and `audio` split per agent, and `inspections` when present (§13.5). */
export function comparable(result: Value): Value {
  const r = result as Obj;
  const perAgent = (records: Value | undefined): Value => {
    const map: Obj = {};
    for (const record of (records ?? []) as Obj[]) ((map[record['agent'] as string] ??= []) as Value[]).push(record);
    return map;
  };
  const shared: Obj = {
    script: r['script']!, executions: r['executions']!, requests: r['requests']!, calls: r['calls']!, final: r['final']!, end: r['end']!,
    events: perAgent(r['events']), audio: perAgent(r['audio']),
  };
  if ('inspections' in r) shared['inspections'] = r['inspections']!;
  return shared;
}

/** A `script-run` result in one variant (§13.5). */
export function runScriptRun(input: Obj, named: NamedInput, variant: ScriptRunVariant): Value {
  members(input, 'script-run', 'source', 'sourceBase64', 'agents', 'steps', 'bindings', 'resources');
  return new ScriptRunSession(input, named, variant).run();
}

class GranularityFailure {
  constructor(readonly result: Value, readonly difference: string) {}
}

function execute(kind: string, input: Obj, named: NamedInput, variants: ScriptRunVariant[]): Value {
  switch (kind) {
    case 'script-parse': return scriptParse(input);
    case 'script-validate': return scriptValidate(input);
    case 'script-eval': return scriptEval(input);
    case 'script-semantic': return scriptSemantic(input);
    case 'script-run': {
      variants.push('as-written');
      const result = runScriptRun(input, named, 'as-written');
      if (hasHostInput(input)) return result;
      const reference = comparable(result);
      for (const variant of SCRIPT_RUN_VARIANTS) {
        variants.push(variant);
        const difference = firstDifference(reference, comparable(runScriptRun(input, named, variant)));
        if (difference !== null) throw new GranularityFailure(result, `${variant}:${difference}`);
      }
      return result;
    }
    default: throw new ConformanceError('fixture-kind', 'Unknown fixture kind: ' + kind);
  }
}

/** Runs one script fixture file and compares its canonical result with the expected one. */
export function runScriptFixture(fixtureBytes: Uint8Array, named: NamedInput): ScriptFixtureResult {
  const fixture = parse(decoder.decode(fixtureBytes)) as Obj;
  if (fixture['format'] !== SCRIPT_PROTOCOL) throw new ConformanceError('fixture', 'Unsupported fixture format.');
  const id = text(fixture, 'id'), group = text(fixture, 'group'), kind = text(fixture, 'kind'), expectedSha256 = text(fixture, 'expectedSha256');
  const input = fixture['input'];
  if (!isObj(input) || !('expected' in fixture)) throw new ConformanceError('fixture', `Fixture ${id} is incomplete.`);
  const expected = fixture['expected']!;
  const variants: ScriptRunVariant[] = [];
  let actual: Value, exception: string | null = null, granularity: string | null = null;
  try {
    actual = execute(kind, input, named, variants);
  } catch (e) {
    if (e instanceof GranularityFailure) {
      actual = e.result;
      granularity = e.difference;
    } else if (e instanceof ConformanceError) actual = { runnerError: e.code };
    else {
      actual = { runnerError: 'exception' };
      exception = e instanceof Error ? `${e.name}: ${e.message}${e.stack ? '\n' + e.stack : ''}` : String(e);
    }
  }
  let actualSha256: string;
  try {
    actualSha256 = hash(actual);
  } catch (e) {
    if (!(e instanceof ConformanceError)) throw e;
    actual = { runnerError: e.code };
    actualSha256 = hash(actual);
  }
  let difference = granularity ?? firstDifference(expected, actual);
  if (difference === null && hash(expected) !== expectedSha256) difference = '$: expectedSha256 does not match the expected value of the fixture file';
  return { id, group, kind, pass: difference === null, expectedSha256, sha256: actualSha256, actual, difference, variants, exception };
}

function digest(lines: { id: string; sha: string }[]): string {
  return sha256Text([...lines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((l) => `${l.id} ${l.sha}\n`).join(''));
}

/** The named inputs of the manifest (characters, CF §12.1), decoded and checked against the manifest once. */
function namedInputs(readFile: ScriptFileReader, inputs: Value[]): NamedInput {
  const bytes = new Map<string, Uint8Array>();
  for (const entry of inputs) {
    if (!isObj(entry)) throw new ConformanceError('manifest', 'A manifest input is an object.');
    const name = text(entry, 'name');
    const decoded = base64(decoder.decode(readFile(text(entry, 'file'))).replace(/\s+/g, ''));
    if (sha256(decoded) !== text(entry, 'sha256') || decoded.length !== int(entry, 'length'))
      throw new ConformanceError('input-hash', `Input ${name} does not match the manifest.`);
    if (bytes.has(name)) throw new ConformanceError('manifest', `Input ${name} is listed twice.`);
    bytes.set(name, decoded);
  }
  return (name) => {
    const b = bytes.get(name);
    if (!b) throw new ConformanceError('fixture', `'${name}' is not an input of the manifest.`);
    return b.slice();
  };
}

/** Runs every fixture of `script/manifest.json` (optionally filtered) and computes the suite digests (Conformance.md §8, §12.4). */
export function runScriptSuiteSync(readFile: ScriptFileReader, options: ScriptSuiteOptions = {}): ScriptSuiteResult {
  const manifest = parse(decoder.decode(readFile('script/manifest.json'))) as Obj;
  if (manifest['format'] !== SCRIPT_PROTOCOL) throw new ConformanceError('manifest', 'Not a script conformance manifest of format ' + SCRIPT_PROTOCOL + '.');
  const entries = manifest['fixtures'], inputs = manifest['inputs'];
  if (!Array.isArray(entries) || !Array.isArray(inputs)) throw new ConformanceError('manifest', 'The manifest lists no fixtures or inputs.');
  const manifestSuiteSha256 = text(manifest, 'suiteSha256');
  if (digest(entries.map((f) => ({ id: text(f as Obj, 'id'), sha: text(f as Obj, 'sha256') }))) !== manifestSuiteSha256)
    throw new ConformanceError('manifest', "The manifest's suiteSha256 does not match its fixture list.");
  const named = namedInputs(readFile, inputs);
  const fixtures: ScriptFixtureResult[] = [];
  for (const entry of entries as Obj[]) {
    const id = text(entry, 'id');
    if (options.filter && !options.filter(id)) continue;
    let result = runScriptFixture(readFile(text(entry, 'file')), named);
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
  };
}

/**
 * Runs the script suite (the shape of `runPackSuite`; asynchronous only so that every suite runner has one signature — the script host is
 * synchronous and never waits for a Promise).
 */
export async function runScriptSuite(readFile: ScriptFileReader, options: ScriptSuiteOptions = {}): Promise<ScriptSuiteResult> {
  return runScriptSuiteSync(readFile, options);
}

/** The CharacterScript checker of the pack suite's `pack-validate` fixtures (CF §14.4): the pack bridge declaring `supportedVersion`. */
export const scriptPackCheckerFactory = (supportedVersion: PackVersion): PackScriptChecker => new ScriptPackChecker(supportedVersion);

/** The result file of a script suite run (Conformance.md §8, §12.4). */
export function scriptResultDocument(result: ScriptSuiteResult, implementation: string, platform: string, full = false): Value {
  const groups: Obj = {};
  for (const f of result.fixtures) {
    const g = (groups[f.group] ??= { passed: 0, total: 0 }) as { passed: number; total: number };
    g.total++;
    if (f.pass) g.passed++;
  }
  return {
    format: SCRIPT_RESULT_PROTOCOL, implementation, platform, total: result.fixtures.length, passed: result.passed, failed: result.failed,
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
