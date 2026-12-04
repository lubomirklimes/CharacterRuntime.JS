// The TypeScript conformance runner (Conformance.md §11): executes every fixture through the production parser, decoder, compositor and
// runtime and builds the canonical results. It contains no behavior of its own beyond driving the public API and writing down what it
// observes.
import {
  AgentRandom, CharacterResources, CharacterSource, CharacterRuntimeError, WaveAudio, checkMouth, decodeLz, mouthRefusal, characterMetadata,
  type Character,
} from '../../src/index.js';
import { foldCase } from '../../src/acs/binary.js';
import { ConformanceError, firstDifference, hash, parse, round, sha256, sha256Text, type Value } from './canonical.js';
import { ScriptSession, type Granularity } from './script.js';

export const PROTOCOL = 'characterruntime-conformance/1';
export const RESULT_PROTOCOL = 'characterruntime-conformance-result/1';
export const IMPLEMENTATION = 'CharacterRuntime.JS';

/** Reads a file of the fixture set by its path relative to the set's root. */
export type FileReader = (path: string) => Uint8Array;

type Obj = { [key: string]: Value };

export interface FixtureResult {
  readonly id: string;
  readonly group: string;
  readonly pass: boolean;
  readonly expectedSha256: string;
  readonly sha256: string;
  readonly actual: Value;
  readonly difference: string | null;
}

/** A named, frozen part of the suite (Conformance.md §2.1) and the digests of this run over its groups. */
export interface BaselineResult {
  readonly name: string;
  readonly groups: readonly string[];
  /** The fixture count and digest the manifest lists for the baseline. */
  readonly manifestFixtures: number;
  readonly manifestSuiteSha256: string;
  readonly suiteSha256: string;
  readonly expectedSuiteSha256: string;
  readonly passed: number;
  readonly total: number;
}

export interface SuiteResult {
  readonly fixtures: readonly FixtureResult[];
  readonly passed: number;
  readonly failed: number;
  readonly suiteSha256: string;
  readonly expectedSuiteSha256: string;
  readonly manifestSuiteSha256: string;
  readonly baselines: readonly BaselineResult[];
}

const decoder = new TextDecoder();

// ---------------------------------------------------------------- inputs

export function text(o: Obj, key: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new ConformanceError('fixture', `Input member '${key}' (text) is missing.`);
  return v;
}
export function textOrNull(o: Obj, key: string): string | null {
  const v = o[key];
  return typeof v === 'string' ? v : null;
}
export function int(o: Obj, key: string, fallback?: number): number {
  const v = o[key];
  if (typeof v === 'number') return v;
  if (fallback !== undefined) return fallback;
  throw new ConformanceError('fixture', `Input member '${key}' (integer) is missing.`);
}
export function flag(o: Obj, key: string, fallback = false): boolean {
  const v = o[key];
  return typeof v === 'boolean' ? v : fallback;
}
export function flagOrNull(o: Obj, key: string): boolean | null {
  const v = o[key];
  return typeof v === 'boolean' ? v : null;
}
export function map(o: Obj, key: string): Obj | null {
  const v = o[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
}
export function list(o: Obj, key: string): Value[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new ConformanceError('fixture', `Input member '${key}' (list) is missing.`);
  return v;
}
export function listOrEmpty(o: Obj, key: string): Value[] {
  const v = o[key];
  return Array.isArray(v) ? v : [];
}

export function base64(textValue: string): Uint8Array {
  const clean = textValue.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function hex(value: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i += 2) bytes.push(parseInt(value.substring(i, i + 2), 16));
  return bytes;
}

/** Applies the mutation list of a malformed-input fixture, in order (Conformance.md §4). */
export function mutate(source: Uint8Array, mutations: Value[] | null): Uint8Array {
  if (!mutations) return source;
  let bytes = Array.from(source);
  for (const m of mutations as Obj[]) {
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

/** The bytes of a fixture's character input (hash-checked, mutated). */
export function inputBytes(input: Obj, readFile: FileReader): Uint8Array {
  const name = textOrNull(input, 'character');
  let bytes: Uint8Array;
  if (name !== null) {
    bytes = base64(decoder.decode(readFile(`inputs/${name}.b64`)));
    const expected = textOrNull(input, 'characterSha256');
    if (expected !== null && sha256(bytes) !== expected) throw new ConformanceError('input-hash', `Input '${name}' does not have the SHA-256 the fixture names.`);
  } else if (textOrNull(input, 'bytes') !== null) bytes = base64(text(input, 'bytes'));
  else throw new ConformanceError('fixture', "The fixture names no input ('character' or 'bytes').");
  const mutations = input['mutations'];
  return mutate(bytes, Array.isArray(mutations) ? mutations : null);
}

/** The canonical code of a runtime error (Conformance.md §7), or null for anything else (a defect, never hidden as an expected error). */
export function errorCode(e: unknown): string | null {
  if (e instanceof CharacterRuntimeError) return e.code === 'disposed' ? null : e.code;
  if (e instanceof RangeError) return 'invalid-argument';
  return null;
}

// ---------------------------------------------------------------- kinds

function describeCharacter(source: CharacterSource): Obj {
  const c = source.character;
  const meta = characterMetadata(c);
  const palette = new Uint8Array(c.palette.length * 4);
  c.palette.forEach((word, i) => {
    palette[i * 4] = word & 0xff;
    palette[i * 4 + 1] = (word >>> 8) & 0xff;
    palette[i * 4 + 2] = (word >>> 16) & 0xff;
    palette[i * 4 + 3] = (word >>> 24) & 0xff;
  });
  const states = [...c.states.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    format: c.format, version: [c.major, c.minor], guid: c.guid, width: c.width, height: c.height, transparentIndex: c.transparentIndex,
    style: c.style, headerWord: c.headerWord,
    names: c.names.map((n) => ({ language: n.language, name: n.name, description: n.description, extra: n.extra })),
    palette: { count: c.palette.length, sha256: sha256(palette) },
    states: states.map(([name, animations]) => ({ name, animations: [...animations] })),
    animations: c.animations.map((a) => ({
      name: a.name, storedName: a.storedName, returnType: a.returnType, returnName: a.returnName, trailingBytes: a.trailingBytes.length,
      frames: a.frames.map((f) => ({
        ms: f.durationTicks * 10, sound: f.sound, exit: f.exitFrame,
        layers: f.layers.map((l) => [l.image, l.x, l.y]),
        branches: f.branches.map((b) => [b.target, b.percent]),
        mouths: f.mouths.map((m) => [m.shape, m.replace, m.image, m.x, m.y, m.anchorX, m.anchorY]),
      })),
    })),
    imageCount: c.imageCount, soundCount: c.soundCount,
    tts: meta.tts === null ? null : {
      engine: meta.tts.engine, mode: meta.tts.mode, speed: meta.tts.speed, pitch: meta.tts.pitch,
      voice: meta.tts.voice === null ? null : { language: meta.tts.voice.language, languageText: meta.tts.voice.languageText, gender: meta.tts.voice.gender, age: meta.tts.voice.age, style: meta.tts.voice.style },
    },
    ttsMalformed: meta.ttsMalformed,
    balloon: meta.balloon === null ? null : { ...meta.balloon },
    balloonMalformed: meta.balloonMalformed,
    retained: c.retained.map((b) => ({ kind: b.kind, length: b.bytes.length, sha256: sha256(b.bytes) })),
    unavailable: source.document.unavailableAnimations.map((u) => u.name).sort(),
  };
}

function frameOf(c: Character, input: Obj): { animation: number; frame: number } {
  const name = foldCase(text(input, 'animation'));
  const animation = c.animations.findIndex((a) => foldCase(a.name) === name);
  if (animation < 0) throw new CharacterRuntimeError('animation-index', 'Missing animation.');
  const frame = int(input, 'frame');
  if (frame < 0 || frame >= c.animations[animation]!.frames.length) throw new CharacterRuntimeError('frame-index', 'Missing frame.');
  return { animation, frame };
}

/** 16-bit little-endian PCM bytes of a decoded sound (null for an MPEG stream). */
export function pcmBytes(wave: WaveAudio): Uint8Array | null {
  const samples = wave.samples();
  if (!samples) return null;
  const bytes = new Uint8Array(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    bytes[i * 2] = samples[i]! & 0xff;
    bytes[i * 2 + 1] = (samples[i]! >> 8) & 0xff;
  }
  return bytes;
}

export function pcmHash(wave: WaveAudio): string | null {
  const bytes = pcmBytes(wave);
  return bytes ? sha256(bytes) : null;
}

function describeAudio(wave: WaveAudio): Obj {
  const bytes = pcmBytes(wave);
  if (!bytes) return { codec: wave.sourceCodec, sampleRate: wave.sampleRate, channels: wave.channels, frames: round((wave.durationMs * wave.sampleRate) / 1000), pcm16: null };
  return { codec: wave.sourceCodec, sampleRate: wave.sampleRate, channels: wave.channels, frames: bytes.length / 2 / wave.channels, pcm16: sha256(bytes) };
}

/** Executes one fixture input and returns its canonical result; expected failures are results, never exceptions. */
export async function execute(kind: string, input: Obj, readFile: FileReader, granularity: Granularity = 'as-written'): Promise<Value> {
  try {
    switch (kind) {
      case 'parse': return describeCharacter(CharacterSource.fromBytes(inputBytes(input, readFile)));
      case 'lz': {
        const output = decodeLz(base64(text(input, 'stream')), int(input, 'size'), flag(input, 'complete'));
        return { length: output.length, sha256: sha256(output) };
      }
      case 'image': {
        const source = CharacterSource.fromBytes(inputBytes(input, readFile));
        const index = int(input, 'image');
        const image = source.document.readImage(index);
        const visible = new Uint8Array(image.width * image.height);
        for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) visible[y * image.width + x] = image.at(x, y);
        const rgba = source.document.readImageRgba(index);
        return { width: image.width, height: image.height, indices: sha256(visible), rgba: sha256(rgba.pixels) };
      }
      case 'frame': {
        const source = CharacterSource.fromBytes(inputBytes(input, readFile));
        const { animation, frame } = frameOf(source.character, input);
        const bitmap = new CharacterResources(source).composeFrame(animation, frame);
        return { width: bitmap.width, height: bitmap.height, rgba: sha256(bitmap.pixels) };
      }
      case 'mouth': {
        const source = CharacterSource.fromBytes(inputBytes(input, readFile));
        const { animation, frame } = frameOf(source.character, input);
        const shape = int(input, 'shape');
        const f = source.character.animations[animation]!.frames[frame]!;
        const check = checkMouth(f.mouths, shape, f.layers.length, source.character.imageCount);
        const refusal = mouthRefusal(check);
        if (refusal !== null) return { refusal };
        const bitmap = new CharacterResources(source).composeMouthFrame(animation, frame, shape);
        const r = check.record!;
        return { width: bitmap.width, height: bitmap.height, rgba: sha256(bitmap.pixels), replace: r.replace === 1, image: r.image, x: r.x, y: r.y };
      }
      case 'audio': {
        const inline = textOrNull(input, 'wave');
        if (inline !== null) return describeAudio(WaveAudio.read(base64(inline)));
        const source = CharacterSource.fromBytes(inputBytes(input, readFile));
        return describeAudio(source.document.readSound(int(input, 'sound')));
      }
      case 'random': {
        const random = new AgentRandom(int(input, 'seed'));
        const state = [...random.state];
        const values = list(input, 'draws').map((draw) => {
          if (typeof draw !== 'number') throw new ConformanceError('fixture', 'A draw is an integer bound.');
          return draw === 0 ? random.nextUint32() : random.nextInt(draw);
        });
        return { state, values };
      }
      case 'script': return await new ScriptSession(input, readFile, granularity).run();
      default: throw new ConformanceError('fixture-kind', 'Unknown fixture kind: ' + kind);
    }
  } catch (e) {
    if (e instanceof ConformanceError) throw e;
    const code = errorCode(e);
    if (code !== null) return { error: code };
    throw e;
  }
}

async function executeOrError(kind: string, input: Obj, readFile: FileReader, granularity: Granularity): Promise<Value> {
  try {
    return await execute(kind, input, readFile, granularity);
  } catch (e) {
    if (!(e instanceof ConformanceError)) throw e;
    return { runnerError: e.code };
  }
}

/** Runs one fixture file and compares its canonical result with the expected one. */
export async function runFixture(fixtureBytes: Uint8Array, readFile: FileReader): Promise<FixtureResult> {
  const fixture = parse(decoder.decode(fixtureBytes)) as Obj;
  if (fixture['format'] !== PROTOCOL) throw new ConformanceError('fixture', 'Unsupported fixture format.');
  const id = text(fixture, 'id'), group = text(fixture, 'group'), kind = text(fixture, 'kind'), expectedSha256 = text(fixture, 'expectedSha256');
  const input = map(fixture, 'input');
  if (!input || !('expected' in fixture)) throw new ConformanceError('fixture', `Fixture ${id} is incomplete.`);
  const expected = fixture['expected']!;
  const actual = await executeOrError(kind, input, readFile, 'as-written');
  const actualSha256 = hash(actual);
  let difference = firstDifference(expected, actual);
  if (difference === null && hash(expected) !== expectedSha256) difference = '$: expectedSha256 does not match the expected value of the fixture file';
  return { id, group, pass: difference === null, expectedSha256, sha256: actualSha256, actual, difference };
}

function digest(lines: { id: string; sha: string }[]): string {
  return sha256Text(lines.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((l) => `${l.id} ${l.sha}\n`).join(''));
}

/** The variants of the granularity check (see {@link checkGranularity}). */
export const GRANULARITY_VARIANTS: readonly Granularity[] = ['due', 'step10', 'step70', 'oracle'];

/** One fixture under the granularity check: per variant, the path of the first difference from the reference variant, or null. */
export interface GranularityResult {
  readonly id: string;
  readonly group: string;
  readonly differences: Readonly<Record<string, string | null>>;
}

/**
 * The part of a script result compared across granularities (the projection of Conformance.md §13.6): `requests`, `final`, `end`,
 * `calls` (the time lists of `runDue` record the stepping itself and are left out) and, per agent, its `events` and, with `audio`, its
 * `audio` subsequence. `frames` and `images` are samples of the host ticks and are excluded.
 */
function projection(result: Value, audio: boolean): Value {
  if (result === null || typeof result !== 'object' || Array.isArray(result) || !('events' in result)) return result;
  const perAgent = (items: Value) => {
    const by: Obj = {};
    for (const item of items as Obj[]) ((by[item['agent'] as string] ??= []) as Value[]).push(item);
    return by;
  };
  const calls = (result['calls'] as Obj[]).map((c) => (c['op'] === 'runDue' ? { ...c, result: null } : c));
  const p: Obj = { requests: result['requests']!, final: result['final']!, end: result['end']!, calls, events: perAgent(result['events']!) };
  if (audio) p['audio'] = perAgent(result['audio']!);
  return p;
}

/**
 * Runs a `script` fixture in other advancement granularities. `due` (stepping only to `nextDueTime()`) is compared with `oracle` (1 ms
 * stepping) including the audio sent: Runtime.md §4.7 requires them to be identical. `step10`, `step70` and `oracle` are compared with the
 * as-written run without audio: the effect cue of an advance, audio offsets and late-start skips depend on the host ticks by design
 * (Runtime.md §9), so only the logical events, requests and state are expected to agree; the remaining tick-dependent rules (a cross-agent
 * wait seen one tick later, §4.4; the per-update step limit, §19) make those comparisons informative rather than normative. Returns null
 * for fixtures of another kind.
 */
export async function checkGranularity(fixtureBytes: Uint8Array, readFile: FileReader, variants: readonly Granularity[] = GRANULARITY_VARIANTS):
  Promise<GranularityResult | null> {
  const fixture = parse(decoder.decode(fixtureBytes)) as Obj;
  const id = text(fixture, 'id'), group = text(fixture, 'group'), kind = text(fixture, 'kind');
  const input = map(fixture, 'input');
  if (kind !== 'script' || !input) return null;
  const raw = new Map<Granularity, Value>();
  const run = async (g: Granularity) => {
    if (!raw.has(g)) raw.set(g, await executeOrError(kind, input, readFile, g));
    return raw.get(g)!;
  };
  const differences: Record<string, string | null> = {};
  for (const v of variants) {
    const exact = v === 'due';
    const reference = await run(exact ? 'oracle' : 'as-written'), actual = await run(v);
    differences[v] = firstDifference(projection(reference, exact), projection(actual, exact));
  }
  return { id, group, differences };
}

/** Runs {@link checkGranularity} over the script fixtures of the manifest (optionally filtered by id). */
export async function checkSuiteGranularity(readFile: FileReader, filter?: (id: string) => boolean, variants?: readonly Granularity[]): Promise<GranularityResult[]> {
  const manifest = parse(decoder.decode(readFile('manifest.json'))) as Obj;
  const results: GranularityResult[] = [];
  for (const entry of list(manifest, 'fixtures') as Obj[]) {
    if (filter && !filter(text(entry, 'id'))) continue;
    const r = await checkGranularity(readFile(text(entry, 'file')), readFile, variants);
    if (r) results.push(r);
  }
  return results;
}

/** Runs every fixture of the manifest (optionally filtered by id). */
export async function runSuite(readFile: FileReader, filter?: (id: string) => boolean): Promise<SuiteResult> {
  const manifest = parse(decoder.decode(readFile('manifest.json'))) as Obj;
  if (manifest['format'] !== PROTOCOL) throw new ConformanceError('manifest', 'Not a conformance manifest of format ' + PROTOCOL + '.');
  const entries = list(manifest, 'fixtures') as Obj[];
  const manifestSuiteSha256 = text(manifest, 'suiteSha256');
  if (digest(entries.map((f) => ({ id: text(f, 'id'), sha: text(f, 'sha256') }))) !== manifestSuiteSha256)
    throw new ConformanceError('manifest', "The manifest's suiteSha256 does not match its fixture list.");
  // Baselines (Conformance.md §2.1): their count and digest over the fixtures of their groups must match the manifest.
  const groupOf = new Map<string, string>();
  for (const entry of entries) groupOf.set(text(entry, 'id'), text(parse(decoder.decode(readFile(text(entry, 'file')))) as Obj, 'group'));
  const baselineSpecs = listOrEmpty(manifest, 'baselines').map((value) => {
    const b = value as Obj;
    const groups = list(b, 'groups').map((g) => {
      if (typeof g !== 'string') throw new ConformanceError('manifest', 'A baseline group is a name.');
      return g;
    });
    const spec = { name: text(b, 'name'), groups, fixtures: int(b, 'fixtures'), suiteSha256: text(b, 'suiteSha256') };
    const members = entries.filter((e) => groups.includes(groupOf.get(text(e, 'id'))!));
    if (members.length !== spec.fixtures || digest(members.map((f) => ({ id: text(f, 'id'), sha: text(f, 'sha256') }))) !== spec.suiteSha256)
      throw new ConformanceError('manifest', `The manifest's baseline ${spec.name} does not match its fixtures.`);
    return spec;
  });
  for (const input of list(manifest, 'inputs') as Obj[]) {
    const bytes = base64(decoder.decode(readFile(text(input, 'file'))));
    if (sha256(bytes) !== text(input, 'sha256') || bytes.length !== int(input, 'length')) throw new ConformanceError('input-hash', `Input ${text(input, 'name')} does not match the manifest.`);
  }
  const fixtures: FixtureResult[] = [];
  for (const entry of entries) {
    const id = text(entry, 'id');
    if (filter && !filter(id)) continue;
    let result = await runFixture(readFile(text(entry, 'file')), readFile);
    if (result.id !== id) throw new ConformanceError('fixture', `The manifest entry ${id} names fixture ${result.id}.`);
    if (result.pass && result.expectedSha256 !== text(entry, 'sha256')) result = { ...result, pass: false, difference: '$: the manifest lists another expected hash for this fixture' };
    fixtures.push(result);
  }
  const passed = fixtures.filter((f) => f.pass).length;
  const baselines = baselineSpecs.map((b): BaselineResult => {
    const members = fixtures.filter((f) => b.groups.includes(f.group));
    return {
      name: b.name, groups: b.groups, manifestFixtures: b.fixtures, manifestSuiteSha256: b.suiteSha256,
      suiteSha256: digest(members.map((f) => ({ id: f.id, sha: f.sha256 }))),
      expectedSuiteSha256: digest(members.map((f) => ({ id: f.id, sha: f.expectedSha256 }))),
      passed: members.filter((f) => f.pass).length, total: members.length,
    };
  });
  return {
    fixtures, passed, failed: fixtures.length - passed,
    suiteSha256: digest(fixtures.map((f) => ({ id: f.id, sha: f.sha256 }))),
    expectedSuiteSha256: digest(fixtures.map((f) => ({ id: f.id, sha: f.expectedSha256 }))),
    manifestSuiteSha256, baselines,
  };
}

/** The result file (Conformance.md §8). */
export function resultDocument(result: SuiteResult, platform: string, full = false): Value {
  const groups: Obj = {};
  for (const f of result.fixtures) {
    const g = (groups[f.group] ??= { passed: 0, total: 0 }) as { passed: number; total: number };
    g.total++;
    if (f.pass) g.passed++;
  }
  return {
    format: RESULT_PROTOCOL, implementation: IMPLEMENTATION, platform, total: result.fixtures.length, passed: result.passed, failed: result.failed,
    suiteSha256: result.suiteSha256, expectedSuiteSha256: result.expectedSuiteSha256,
    baselines: Object.fromEntries(result.baselines.map((b) => [b.name, {
      suiteSha256: b.suiteSha256, expectedSuiteSha256: b.expectedSuiteSha256, passed: b.passed, total: b.total,
    }])),
    groups,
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

