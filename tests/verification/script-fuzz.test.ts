// Deterministic fuzzing of CharacterScript execution with generated small programs (fixed seeds): the evaluator and the script host
// must never throw or hang, results must not depend on the per-advance budget (CharacterScript.md §9.3 Partial advance, §9.8), and the
// script host on the runtime must give identical traces when advanced as written, in 10 ms and 70 ms steps and in 1 ms oracle steps
// (Conformance.md §13.6).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ScriptEvalRunner } from '../../src/basic/index.js';
import { serialize, type Value } from '../../tools/conformance/canonical.js';
import { base64, type Obj } from '../../tools/conformance/script-kinds.js';
import { comparable, runScriptRun } from '../../tools/conformance/script-suite.js';
import type { ScriptRunVariant } from '../../tools/conformance/script-run-session.js';
import { conformancePath } from '../helpers/inputs.js';

/** A small deterministic generator (mulberry32). */
function generator(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  return { next, int, pick };
}

type Gen = ReturnType<typeof generator>;

const LONGS = ['L1', 'L2', 'L3'];
const INTS = ['I1', 'I2'];
const DBLS = ['D1', 'D2'];
const STRS = ['S1', 'S2'];

function longExpr(g: Gen, depth = 0): string {
  if (depth > 2 || g.next() < 0.3) return g.pick([...LONGS, ...INTS, String(g.int(40000) - 20000), '32767', '-2147483647', 'A(J)', 'Len(S1)', 'CLng(Rnd * 10)']);
  switch (g.int(8)) {
    case 0: return `(${longExpr(g, depth + 1)} + ${longExpr(g, depth + 1)})`;
    case 1: return `(${longExpr(g, depth + 1)} * ${longExpr(g, depth + 1)})`;
    case 2: return `(${longExpr(g, depth + 1)} \\ ${longExpr(g, depth + 1)})`;
    case 3: return `(${longExpr(g, depth + 1)} Mod ${longExpr(g, depth + 1)})`;
    case 4: return `CLng(${dblExpr(g, depth + 1)})`;
    case 5: return `Abs(${longExpr(g, depth + 1)})`;
    case 6: return `InStr(${strExpr(g, depth + 1)}, "a")`;
    default: return `(${longExpr(g, depth + 1)} - ${longExpr(g, depth + 1)})`;
  }
}

function dblExpr(g: Gen, depth = 0): string {
  if (depth > 2 || g.next() < 0.3) return g.pick([...DBLS, '0.5', '2.5', '-1E+300', '1E-300', 'Pi', 'Rnd']);
  switch (g.int(6)) {
    case 0: return `(${dblExpr(g, depth + 1)} / ${dblExpr(g, depth + 1)})`;
    case 1: return `Sin(${dblExpr(g, depth + 1)})`;
    case 2: return `(${dblExpr(g, depth + 1)} ^ ${g.pick(['2', '0.5', '-1', '3'])})`;
    case 3: return `Sqr(${dblExpr(g, depth + 1)})`;
    case 4: return `Log(${dblExpr(g, depth + 1)})`;
    default: return `(${dblExpr(g, depth + 1)} * ${longExpr(g, depth + 1)})`;
  }
}

function strExpr(g: Gen, depth = 0): string {
  if (depth > 2 || g.next() < 0.3) return g.pick([...STRS, '"a\u{1F600}b"', '""', '"ßİ"']);
  switch (g.int(5)) {
    case 0: return `(${strExpr(g, depth + 1)} & ${strExpr(g, depth + 1)})`;
    case 1: return `Mid$(${strExpr(g, depth + 1)}, ${g.int(4)}, ${g.int(3)})`;
    case 2: return `UCase$(${strExpr(g, depth + 1)})`;
    case 3: return `CStr(${g.next() < 0.5 ? longExpr(g, depth + 1) : dblExpr(g, depth + 1)})`;
    default: return `Replace(${strExpr(g, depth + 1)}, "a", "${'\u{1F600}'}")`;
  }
}

function statements(g: Gen, count: number, depth: number, character: boolean, inBranch = false): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const kind = g.int(character ? 16 : 13);
    switch (kind) {
      case 0: case 1: out.push(`${g.pick(LONGS)} = ${longExpr(g)}`); break;
      case 2: out.push(`${g.pick(INTS)} = ${longExpr(g)}`); break;
      case 3: out.push(`${g.pick(DBLS)} = ${dblExpr(g)}`); break;
      case 4: out.push(`${g.pick(STRS)} = ${strExpr(g)}`); break;
      case 5: out.push(`Sleep ${g.pick([0, 1, 7, 10, 33, 100])}`); break;
      case 6: out.push(`RaiseEvent Out(${strExpr(g)})`); break;
      case 7: out.push(`A(J) = ${longExpr(g)}`, `J = (J + 1) Mod 4`); break;
      case 8:
        if (depth < 2) out.push(`If ${longExpr(g)} > ${longExpr(g)} Then`, ...statements(g, 2, depth + 1, character, inBranch), 'Else',
          ...statements(g, 1, depth + 1, character, inBranch), 'End If');
        break;
      case 9:
        if (depth < 2 && !inBranch) out.push(`For K${depth} = 1 To ${1 + g.int(3)}`, ...statements(g, 2, depth + 1, character, inBranch), `Next`);
        break;
      case 10: out.push(`Bump ${g.pick(LONGS)}, ${g.pick(LONGS)}`); break;
      case 11: out.push(g.pick(['On Error Resume Next', 'On Error GoTo 0', 'Err.Clear'])); break;
      case 12:
        if (depth < 1 && !inBranch)
          out.push(g.next() < 0.5 ? 'Parallel' : 'Parallel Any', 'Branch', ...statements(g, 2, 2, character, true), 'Branch',
            `Sleep ${g.int(50)}`, `P = ${longExpr(g)}`, 'End Parallel');
        break;
      case 13: out.push(`Ch.Play "${g.pick(['Greet', 'Wave'])}"`); break;
      case 14: out.push(`Ch.Wait ${g.pick([0, 15, 100, 250])}`); break;
      default: out.push(`Ch.GestureAt ${g.int(200)}, ${g.int(200)}`); break; // no MoveTo: its non-integral due times are outside the rule (CF §13.6)
    }
  }
  return out;
}

function generate(seed: number, character: boolean): string {
  const g = generator(seed);
  const body = statements(g, 6 + g.int(8), 0, character);
  return [
    'Version 1.0',
    'Event Out(ByVal S As String)',
    'Dim L1 As Long', 'Dim L2 As Long', 'Dim L3 As Long', 'Dim I1 As Integer', 'Dim I2 As Integer', 'Dim D1 As Double', 'Dim D2 As Double',
    'Dim S1 As String', 'Dim S2 As String', 'Dim A(3) As Long', 'Dim J As Long', 'Dim P As Long',
    ...(character ? ['Dim Ch As Character'] : []),
    'Public Sub Main()',
    'Dim K0 As Long', 'Dim K1 As Long',
    ...(character ? ['Set Ch = HostCharacter("a")'] : []),
    `Randomize ${g.int(1000)}`,
    ...(g.next() < 0.7 ? ['On Error Resume Next'] : []), // most programs keep running after an error
    ...body,
    'RaiseEvent Out(L1 & "|" & L2 & "|" & L3 & "|" & I1 & "|" & I2 & "|" & D1 & "|" & D2 & "|" & S1 & "|" & S2 & "|" & A(0) & A(1) & A(2) & A(3) & "|" & P)',
    'End Sub',
    'Sub Bump(X As Long, Y As Long)',
    'X = X + 1',
    'Sleep 1',
    'Y = Y * 2',
    'End Sub',
    '',
  ].join('\n');
}

const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);

describe('fuzzed programs on the headless evaluator', () => {
  it('never throw, always finish, and do not depend on the per-advance budget', () => {
    const statuses: Record<string, number> = {};
    let compiled = 0;
    for (const seed of SEEDS) {
      const source = generate(seed, false);
      const reference = ScriptEvalRunner.run(source, { seed });
      if (reference.diagnostics) {
        // static errors are allowed (for example a branch-assignment of a shared variable), but the evaluator must report them
        expect(reference.diagnostics.some((d) => d.isError), `seed ${seed}`).toBe(true);
        statuses['diagnostics'] = (statuses['diagnostics'] ?? 0) + 1;
        continue;
      }
      compiled++;
      statuses[reference.status!] = (statuses[reference.status!] ?? 0) + 1;
      expect(['completed', 'failed'], `seed ${seed}`).toContain(reference.status);
      const text = JSON.stringify(reference);
      for (const budget of [1, 13]) expect(JSON.stringify(ScriptEvalRunner.run(source, { seed, advanceBudget: budget })), `seed ${seed} budget ${budget}`).toBe(text);
    }
    console.log(`fuzz (evaluator): ${SEEDS.length} programs, ${compiled} ran: ${JSON.stringify(statuses)}`);
    expect(compiled).toBeGreaterThan(SEEDS.length / 2);
    expect(statuses['completed'] ?? 0).toBeGreaterThan(10);
    expect(statuses['failed'] ?? 0).toBeGreaterThan(10);
  });
});

describe('fuzzed programs on the script host and the runtime', () => {
  const runtime = base64(readFileSync(conformancePath('script/inputs/runtime.b64'), 'utf8').replace(/\s+/g, ''));
  const named = (name: string) => {
    if (name !== 'runtime') throw new Error('unknown input ' + name);
    return runtime.slice();
  };
  const fixture = (source: string, seed: number, budget: number | null): Obj => ({
    source, agents: [{ id: 'a', character: 'runtime' }], bindings: { characters: { a: 'a' } },
    steps: [
      { op: 'scriptCreate', seed, ...(budget === null ? {} : { limits: { statementsPerAdvance: budget } }) },
      { op: 'scriptRun' }, { op: 'advance', target: 700 }, { op: 'advance', target: 700 }, { op: 'advance', target: 6000 },
    ],
  });
  const variants: ScriptRunVariant[] = ['step10', 'step70', 'oracle'];

  it('give identical traces as written, in 10 and 70 ms steps, in 1 ms oracle steps and with a tiny advance budget', () => {
    let ran = 0, requests = 0;
    const seeds = SEEDS.slice(0, 120);
    for (const seed of seeds) {
      const source = generate(seed * 7919, true);
      let reference: Value;
      try {
        reference = runScriptRun(fixture(source, seed, null), named, 'as-written');
      } catch (e) {
        throw new Error(`seed ${seed}: ${String(e)}\n${source}`);
      }
      const result = reference as Obj;
      if ((result['calls'] as Value[]).length > 0) continue; // refused at creation (static errors)
      ran++;
      requests += (result['requests'] as Value[]).length;
      const expected = serialize(comparable(reference));
      for (const variant of variants) expect(serialize(comparable(runScriptRun(fixture(source, seed, null), named, variant))), `seed ${seed} ${variant}`).toBe(expected);
      expect(serialize(comparable(runScriptRun(fixture(source, seed, 3), named, 'step70'))), `seed ${seed} budget 3`).toBe(expected);
    }
    console.log(`fuzz (script host): ${seeds.length} programs, ${ran} ran, ${requests} requests, 5 variants each`);
    expect(ran).toBeGreaterThan(seeds.length / 3);
    expect(requests).toBeGreaterThan(50);
  });
});
