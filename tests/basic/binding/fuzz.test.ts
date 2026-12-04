import { describe, expect, it } from 'vitest';
import { CharacterScript, type ScriptEnvironment } from '../../../src/basic/binding/index.js';
import { Keywords } from '../../../src/basic/syntax/index.js';
import { example, exampleNames } from '../syntax/support.js';
import { exampleEnvironment } from './support.js';

/**
 * Deterministic fuzzing of the lexer, parser and binder: mutated example sources, mutated UTF-8 bytes and random token streams. Every
 * input must give diagnostics (never an exception), round-trip its text when a tree is produced, and finish in bounded time.
 */

/** xorshift32 with a fixed seed: the same inputs on every run. */
class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }
  next(): number {
    let x = this.state;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    this.state = x;
    return x;
  }
  below(n: number): number {
    return this.next() % n;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.below(items.length)];
  }
}

const FRAGMENTS = [
  ' ', '\t', '\n', '\r\n', '\r', ' _\n', ' _', '_', ':', ':=', '(', ')', ',', '.', '"', '""', "'", '&', '&H', '&O', '^', '-', '+', '*', '/',
  '\\', '=', '<>', '<=', '>=', '<', '>', '$', '%', '!', '#', '@', '0', '1', '9', '1.5', '.5', '1E', '1E+', '1E999', '32768', '2147483648',
  'é', '😀', '\uD800', '\uDC00', '\u0000', '\u007F', 'X', 'Owl', 'Main', 'Rem ', 'If ', ' Then ', ' Else ', 'End ', 'End If', 'Next',
  'Loop', 'Wend', 'Branch', 'Parallel', 'Parallel Any', 'Case ', 'Case Else', 'Select Case ', 'For ', ' To ', ' Step ', 'Do', 'While ',
  'With ', '.Show', 'Sub ', 'Function ', 'Public ', 'Private ', 'Type ', 'End Type', 'Dim ', 'Static ', 'Const ', ' As ', 'Long',
  'String', 'Character', 'Optional ', 'ByVal ', 'ByRef ', 'Set ', 'Call ', 'Exit ', 'On Error GoTo ', 'Resume ', 'Wait For ',
  'RaiseEvent ', 'Event ', 'Sleep ', 'DoEvents', 'Unload ', 'ReDim Preserve ', 'Erase ', 'Not ', ' And ', ' Mod ', ' Is ', 'Nothing',
  'LoadCharacter("owl")', 'HostObject("editor")', 'Err.Raise 5', 'Version 1.0', 'Version 2.0',
];

function mutate(random: Random, text: string): string {
  let s = text;
  const count = 1 + random.below(6);
  for (let k = 0; k < count; k++) {
    const at = random.below(s.length + 1);
    switch (random.below(7)) {
      case 0: s = s.slice(0, at) + random.pick(FRAGMENTS) + s.slice(at); break;
      case 1: s = s.slice(0, at) + s.slice(at + 1 + random.below(20)); break;
      case 2: s = s.slice(0, at) + random.pick(FRAGMENTS) + s.slice(at + 1 + random.below(5)); break;
      case 3: {
        const lines = s.split('\n');
        const i = random.below(lines.length);
        const j = random.below(lines.length);
        [lines[i], lines[j]] = [lines[j], lines[i]];
        s = lines.join('\n');
        break;
      }
      case 4: {
        const lines = s.split('\n');
        const i = random.below(lines.length);
        lines.splice(i, 0, lines[random.below(lines.length)]);
        s = lines.join('\n');
        break;
      }
      case 5: s = s.slice(0, at); break;
      default: {
        const from = random.below(s.length + 1);
        s = s.slice(0, at) + s.slice(from, from + random.below(200)) + s.slice(at);
      }
    }
  }
  return s;
}

const VOCABULARY = [
  ...Keywords.spellings, 'X', 'Y', 'Owl', 'Editor', 'Main', 'P', 'F', 'T', 'Left$', 'String$', 'Len', 'Rnd', 'Pi', 'Err', 'HostObject',
  'LoadCharacter', '0', '1', '255', '32767', '1.5', '&HFF', '"a"', '"😀"', '(', ')', ',', '.', ':', ':=', '=', '+', '-', '*', '/', '\\', '^',
  '&', '<', '>', '<>', '<=', '>=', '\n', '\n', '\n', ' _\n',
];

function tokens(random: Random): string {
  const parts: string[] = [random.below(4) === 0 ? '' : 'Version 1.0\n'];
  const length = 1 + random.below(120);
  for (let i = 0; i < length; i++) parts.push(random.pick(VOCABULARY));
  return parts.join(' ');
}

/** Parses and validates; returns the elapsed milliseconds. Throws (failing the test) on any exception. */
function exercise(source: string | Uint8Array, environment: ScriptEnvironment): number {
  const start = performance.now();
  const parsed = CharacterScript.parse(source);
  for (const d of parsed.diagnostics) expect(d.category).toBe('parse');
  const tree = parsed.tree;
  if (tree !== undefined) {
    if (typeof source === 'string') expect(tree.toFullString()).toBe(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
    tree.toCanonicalJson();
    CharacterScript.validate(tree);
    CharacterScript.validate(tree, environment);
    CharacterScript.inspect(tree);
    const bound = CharacterScript.bind(tree, environment);
    expect(bound.program.isExecutable).toBe(!bound.diagnostics.some((d) => d.isError));
  }
  return performance.now() - start;
}

describe('fuzzing (fixed seeds)', () => {
  const environment = exampleEnvironment();
  const sources = exampleNames().map(example);

  it('mutated example sources', () => {
    const random = new Random(0x5eed1);
    let slowest = 0;
    for (let i = 0; i < 2_000; i++) slowest = Math.max(slowest, exercise(mutate(random, random.pick(sources)), environment));
    expect(slowest).toBeLessThan(2_000);
  });

  it('mutated UTF-8 bytes', () => {
    const random = new Random(0x5eed2);
    const encoded = sources.map((s) => new TextEncoder().encode(s));
    let slowest = 0;
    for (let i = 0; i < 1_000; i++) {
      const bytes = Uint8Array.from(random.pick(encoded));
      const changes = 1 + random.below(4);
      for (let k = 0; k < changes; k++) bytes[random.below(bytes.length)] = random.below(256);
      slowest = Math.max(slowest, exercise(random.below(2) === 0 ? bytes : bytes.subarray(0, random.below(bytes.length + 1)), environment));
    }
    expect(slowest).toBeLessThan(2_000);
  });

  it('random token streams', () => {
    const random = new Random(0x5eed3);
    let slowest = 0;
    for (let i = 0; i < 3_000; i++) slowest = Math.max(slowest, exercise(tokens(random), environment));
    expect(slowest).toBeLessThan(2_000);
  });

  it('random token streams inside a procedure', () => {
    const random = new Random(0x5eed4);
    let slowest = 0;
    for (let i = 0; i < 3_000; i++) {
      const body = tokens(random).replace(/^Version 1\.0\n/, '');
      const source = 'Version 1.0\nDim WithEvents Editor As CodeEditor\nDim Owl As Character\nType T\nX As Long\nEnd Type\nPublic Sub Main()\n'
        + body + '\nEnd Sub\n';
      slowest = Math.max(slowest, exercise(source, environment));
    }
    expect(slowest).toBeLessThan(2_000);
  });
});
