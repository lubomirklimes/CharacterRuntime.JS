import { describe, expect, it } from 'vitest';
import { AgentHost, CharacterSource, ManualClock, type AgentEvent, type CharacterAgent } from '../../../src/index.js';
import { CharacterScript, ScriptBindings, ScriptHost, type ScriptEvent } from '@lubomirklimes/character-runtime/script';
import { buildAcs, solid, type FrameSpec } from '../../../tests/helpers/acs-builder.js';
import { SequenceRun, type SequenceStep } from '../src/sequence.js';
import { EXPORT_DIFFERENCES, exportSequence, numberLiteral, stringPieces, validateExportedScript, type SequenceExportSuccess } from '../src/sequence-export.js';

// The exporter, and round trips: a sequence run by SequenceRun on one agent host and its exported program run by a ScriptHost on a
// second, equivalent host (same characters, seeds and options) produce the same requests, except for the documented differences.

const frame = (ms = 100, extra: Partial<FrameSpec> = {}): FrameSpec => ({ ms, layers: [[0, 0, 0]], ...extra });
const looping = (name: string) => ({ name, frames: [frame(100, { exit: 1, branches: [[0, 100]] }), frame()] });
const character = buildAcs({
  width: 24, height: 20,
  images: [solid(8, 6, 1)],
  animations: [
    { name: 'Wave', frames: [frame(), frame()] }, { name: 'Bow', frames: [frame(200)] }, { name: 'Long', frames: [frame(500)] },
    { name: 'Appear', frames: [frame()] }, { name: 'Vanish', frames: [frame()] }, { name: 'Pose', frames: [frame(300)] },
    { name: 'Point', frames: [frame(), frame()] }, { name: 'Idle', frames: [frame(200)] },
    looping('Talk'), looping('WalkLeft'), looping('WalkRight'),
  ],
  states: {
    SHOWING: ['Appear'], HIDING: ['Vanish'], SPEAKING: ['Talk'], MOVINGLEFT: ['WalkLeft'], MOVINGRIGHT: ['WalkRight'], MOVINGUP: ['WalkLeft'],
    MOVINGDOWN: ['WalkRight'], GESTURINGLEFT: ['Point'], GESTURINGRIGHT: ['Point'], GESTURINGUP: ['Point'], GESTURINGDOWN: ['Point'],
    IDLINGLEVEL1: ['Idle'], POSING: ['Pose'],
  },
});

const NAMES = ['Ann', 'Ben', 'Cy'];

/** One agent host with Ann, Ben and Cy (Cy starts hidden). */
function world(idle: boolean, names = NAMES) {
  const clock = new ManualClock();
  const host = new AgentHost(clock);
  const source = CharacterSource.fromBytes(character);
  const agents = names.map((name, i) => host.create(source, { visibility: i === 2 ? 'hidden' : 'visible', idle, name, seed: i + 7 }));
  const resolve = (n: string): CharacterAgent | null => agents.find((a) => a.name === n) ?? null;
  return { clock, host, agents, resolve };
}

/** Runs a sequence, advancing the clock exactly to every due time (Runtime.md §4.7). */
function runSequence(steps: readonly SequenceStep[], { idle = false, until = 30_000, stopAt = Infinity } = {}) {
  const w = world(idle);
  const run = SequenceRun.start(steps, w.resolve);
  const events: AgentEvent[] = [...w.host.advance()];
  for (;;) {
    const due = w.host.nextDueTime();
    if (due === null || due > until) break;
    if (due >= stopAt) {
      w.clock.set(stopAt);
      events.push(...w.host.advance());
      run.stop();
      events.push(...w.host.advance());
      stopAt = Infinity;
      continue;
    }
    w.clock.set(due);
    events.push(...w.host.advance());
  }
  return { ...w, run, events };
}

/** Runs a sequence in the player's way: a ScriptHost without instances advanced once per frame. */
function runSequenceInFrames(steps: readonly SequenceStep[], frameMs: number, until = 5_000) {
  const w = world(false);
  const scripts = new ScriptHost(w.host, w.clock);
  SequenceRun.start(steps, w.resolve);
  const events: AgentEvent[] = [];
  for (let t = 0; t <= until; t += frameMs) events.push(...scripts.advance(t).runtimeEvents);
  return { ...w, events };
}

/** Runs an exported program with its host characters bound to equivalent agents. */
function runProgram(exported: SequenceExportSuccess, { idle = false, until = 30_000, cancelAt = Infinity, names = NAMES } = {}) {
  const w = world(idle, names);
  const scripts = new ScriptHost(w.host, w.clock);
  const bindings = new ScriptBindings();
  for (const name of exported.hostCharacters) bindings.bindCharacter(name, w.resolve(name)!);
  const instance = scripts.createInstance(CharacterScript.parse(exported.source).tree!, bindings).get();
  const execution = instance.run().get();
  const events: AgentEvent[] = [];
  const scriptEvents: ScriptEvent[] = [];
  const collect = (r: { runtimeEvents: readonly AgentEvent[]; scriptEvents: readonly ScriptEvent[] }) => { events.push(...r.runtimeEvents); scriptEvents.push(...r.scriptEvents); };
  if (cancelAt < until) {
    collect(scripts.advance(cancelAt));
    execution.cancel();
  }
  collect(scripts.advance(until));
  return { ...w, execution, events, scriptEvents };
}

/** The request records: time, character, record, kind, name and reason or failure code (Wait requests only when asked). */
function requests(events: readonly AgentEvent[], agents: readonly CharacterAgent[], waits = false): string[] {
  const name = (id: number) => agents.find((a) => a.id === id)!.name;
  return events.flatMap((e) => {
    if (e.type !== 'request-started' && e.type !== 'request-completed' && e.type !== 'request-cancelled' && e.type !== 'request-failed') return [];
    if (e.kind === 'wait' && !waits) return [];
    const extra = e.type === 'request-cancelled' ? ` ${e.reason}` : e.type === 'request-failed' ? ` ${e.code}` : '';
    return [`${e.timeMs} ${name(e.agentId)} ${e.type.slice(8)} ${e.kind} ${e.name}${extra}`];
  });
}

/**
 * Every runtime event per character without request-queued records, Wait requests and request ids (the sequence's Waits take ids).
 * Events of one character keep their order; events of different characters at one time may be ordered differently (§9.1 case 8).
 */
function perCharacter(events: readonly AgentEvent[], agents: readonly CharacterAgent[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of events) {
    if (e.type === 'request-queued' || e.type === 'state-requested' || ('kind' in e && e.kind === 'wait')) continue;
    const { agentId, ...rest } = e as AgentEvent & { requestId?: number };
    delete rest.requestId;
    (out[agents.find((a) => a.id === agentId)!.name] ??= []).push(JSON.stringify(rest).replace(/#\d+/g, '#n'));
  }
  return out;
}

const exported = (steps: readonly SequenceStep[]): SequenceExportSuccess => {
  const result = exportSequence(steps);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result;
};

const statements = (source: string) => source.split('\n').filter((l) => l.startsWith('    ') && !l.trim().startsWith("'")).map((l) => l.trim());

describe('sequence export', () => {
  it('maps every action to one CharacterScript statement of Main', () => {
    const steps: SequenceStep[] = [
      { character: 'Cy', action: 'show' }, { character: 'Ann', action: 'hide', fast: true }, { character: 'Ann', action: 'show', fast: true },
      { character: 'Ben', action: 'play', text: 'Wave' }, { character: 'Ben', action: 'speak', text: 'Hello' }, { character: 'Cy', action: 'think', text: 'Hmm' },
      { character: 'Ann', action: 'move', x: 40, y: -2.5 }, { character: 'Ben', action: 'gesture', x: 0, y: 1e21 }, { character: 'Cy', action: 'hide' },
      { character: 'Ann', action: 'state', text: 'Posing' },
    ];
    const result = exported(steps);
    expect(result.hostCharacters).toEqual(['Cy', 'Ann', 'Ben']);
    expect(result.source.split('\n').slice(0, 9)).toEqual([
      "' Exported from a CharacterPlayer request sequence (10 steps).",
      "' Each statement waits until its request ends, so each step starts when the step before it ends, as in the sequence.",
      'Version 1.0', 'Option Explicit', '', 'Dim Cy As Character', 'Dim Ann As Character', 'Dim Ben As Character', '',
    ]);
    expect(statements(result.source)).toEqual([
      'Set Cy = HostCharacter("Cy")', 'Set Ann = HostCharacter("Ann")', 'Set Ben = HostCharacter("Ben")', 'On Error Resume Next',
      'Cy.Show', 'Ann.Hide Fast:=True', 'Ann.Show Fast:=True', 'Ben.Play "Wave"', 'Ben.Speak "Hello"', 'Cy.Think "Hmm"', 'Ann.MoveTo 40, -2.5',
      'Ben.GestureAt 0, 1E21', 'Cy.Hide', 'Ann.PlayState "Posing"',
    ]);
    expect(result.source).toContain("    ' Step 7: Move to\n    Ann.MoveTo 40, -2.5\n");
    expect(validateExportedScript(result.source, result.hostCharacters)).toEqual([]);
    expect(result.notes).toEqual([EXPORT_DIFFERENCES.queued, EXPORT_DIFFERENCES.failure, EXPORT_DIFFERENCES.waits, EXPORT_DIFFERENCES.handover, EXPORT_DIFFERENCES.cancel]);
    expect(exported([{ character: 'Ann', action: 'show' }]).notes).toEqual([EXPORT_DIFFERENCES.queued, EXPORT_DIFFERENCES.failure, EXPORT_DIFFERENCES.cancel]);
  });

  it('writes numbers whose Double value is exactly the step coordinate', () => {
    for (const n of [0, -0, 1, -1, 40.25, 0.1, -32768, 2147483648, 1e21, 1.5e-7, -123456.789e10, Number.MAX_VALUE, Number.MIN_VALUE]) {
      const source = `Version 1.0\nConst X As Double = ${numberLiteral(n)}\n`;
      expect(validateExportedScript(source, []), String(n)).toEqual([]);
    }
    expect([numberLiteral(-0), numberLiteral(1e21), numberLiteral(1.5e-7), numberLiteral(-2.5)]).toEqual(['-0.0', '1E21', '1.5E-7', '-2.5']);
    const steps: SequenceStep[] = [0.1, -0, 1e-7, 123456.75, -1e300].map((x) => ({ character: 'Ann', action: 'move', x, y: 3 }));
    const sequence = runSequence(steps);
    const program = runProgram(exported(steps));
    const moves = (events: readonly AgentEvent[]) => events.flatMap((e) => (e.type === 'move-started' ? [e.to.x] : []));
    expect(moves(program.events)).toEqual(moves(sequence.events));
    expect(moves(program.events).filter((x) => Object.is(x, -0))).toHaveLength(1);
  });

  it('escapes quotes, line ends and control characters and keeps other Unicode text as it is', () => {
    const text = 'He said "hi"\r\nthen\nmore\rtab\there \u0001\u007f\u0085 ž 😀     end';
    expect(stringPieces(text)).toEqual([
      '"He said ""hi"""', 'vbCrLf', '"then"', 'vbLf', '"more"', 'Chr$(13)', '"tab"', 'vbTab', '"here "', 'Chr$(1)', 'Chr$(127)', 'Chr$(133)',
      '" ž 😀 "', 'Chr$(8232)', '"   end"',
    ]);
    const steps: SequenceStep[] = [{ character: 'Ann', action: 'speak', text }, { character: 'Ben', action: 'think', text: '""' }];
    const result = exported(steps);
    expect(statements(result.source)).toContain('Ben.Think """"""');
    const spoken = (events: readonly AgentEvent[]) => events.flatMap((e) => (e.type === 'speech-started' ? [e.text] : []));
    const program = runProgram(result);
    expect(spoken(program.events)).toEqual([text, '""']);
    expect(spoken(program.events)).toEqual(spoken(runSequence(steps).events));
  });

  it('assembles long texts in a variable so that no line exceeds the line limit', () => {
    const long = 'Ž'.repeat(1500) + '"' + 'x\n'.repeat(400) + '😀'.repeat(800);
    expect(long.length).toBeLessThanOrEqual(4096);
    const steps: SequenceStep[] = [{ character: 'Ann', action: 'play', text: 'W'.repeat(1200) }, { character: 'Ann', action: 'speak', text: long }];
    const result = exported(steps);
    const encoder = new TextEncoder();
    expect(Math.max(...result.source.split('\n').map((l) => encoder.encode(l).length))).toBeLessThanOrEqual(1000);
    expect(result.source).toContain('    Dim Words As String\n');
    expect(statements(result.source).filter((l) => l === 'Ann.Speak Words' || l === 'Ann.Play Words')).toHaveLength(2);
    const program = runProgram(result);
    expect(program.events.flatMap((e) => (e.type === 'speech-started' ? [e.text] : []))).toEqual([long]);
    expect(requests(program.events, program.agents).filter((r) => r.includes('failed'))).toEqual([`0 Ann failed play ${'W'.repeat(1200)} unknown-animation`]);
  });

  it('generates unique identifiers for any display name and binds the exact names', () => {
    const odd = ['Ann', 'ann', 'If', 'Left', 'Main', 'Words', '123', 'žluťoučký kůň', 'A "b"\nc', ' ', 'Character', 'x'.repeat(300)];
    const steps: SequenceStep[] = odd.map((character) => ({ character, action: 'play', text: 'Wave' }));
    const result = exported(steps);
    expect(result.hostCharacters).toEqual(odd);
    const declared = result.source.split('\n').filter((l) => l.startsWith('Dim ')).map((l) => l.split(' ')[1]!);
    expect(declared).toEqual(['Ann', 'ann2', 'IfChar', 'LeftChar', 'MainChar', 'WordsChar', 'Actor', 'luoukk', 'Abc', 'Actor2', 'CharacterChar', 'x'.repeat(40)]);
    expect(new Set(declared.map((d) => d.toLowerCase())).size).toBe(odd.length);
    expect(result.source).toContain('Set Abc = HostCharacter("A ""b""" & vbLf & "c")');
    const facts = CharacterScript.inspect(CharacterScript.parse(result.source).tree!);
    expect([...facts.hostCharacters]).toEqual(odd);
    const program = runProgram(result, { names: odd });
    expect(program.execution.state).toBe('completed');
    expect(requests(program.events, program.agents).filter((r) => r.includes('completed play Wave'))).toHaveLength(odd.length);
    // A long name continues over several lines; one with too many pieces for a constant expression is refused.
    const long = exported([{ character: 'Ž'.repeat(2000), action: 'show' }]);
    expect(long.source).toMatch(/Set Actor = HostCharacter\("Ž+"( & "Ž+")* & _\n {8}"Ž+"/);
    expect(long.hostCharacters).toEqual(['Ž'.repeat(2000)]);
    expect(exportSequence([{ character: 'Ann', action: 'show' }, { character: 'a\u0001'.repeat(20), action: 'show' }])).toEqual({ ok: false, problems: [
      { step: 2, message: 'The character name is too long, or has too many control characters, for one constant CharacterScript expression.' },
    ] });
  });

  it('refuses steps that cannot be exported faithfully, naming each step', () => {
    expect(exportSequence([])).toEqual({ ok: false, problems: [{ step: 0, message: 'The sequence is empty.' }] });
    const refused = exportSequence([
      { character: 'Ann', action: 'move', x: 1 }, { character: '', action: 'show' }, { character: 'Ann', action: 'speak', text: 'bad \ud800 text' },
      { character: 'Ann', action: 'play', text: ' ' },
    ]);
    expect(refused).toEqual({ ok: false, problems: [
      { step: 1, message: 'Move to needs finite x and y.' }, { step: 2, message: 'The step has no character.' },
      { step: 3, message: 'The text contains an unpaired surrogate (U+D800); CharacterScript strings hold Unicode scalar values only.' },
      { step: 4, message: 'Play needs a name.' },
    ] });
  });

  it('exports Play state only where the sequence plays it as CharacterScript does', () => {
    const state = (character: string): SequenceStep => ({ character, action: 'state', text: 'Posing' });
    const play = (character: string): SequenceStep => ({ character, action: 'play', text: 'Wave' });
    const problem = (steps: SequenceStep[]) => {
      const r = exportSequence(steps);
      return r.ok ? null : r.problems.map((p) => `${p.step}: ${p.message}`);
    };
    const skipped = /^\d: Play state: the sequence skips this state request without starting it \(Interrupted\)/;
    const waits = /^\d: Play state: in the sequence the next step waits until the state request ends/;
    expect(problem([play('Ann'), state('Ann')])).toBeNull();
    expect(problem([state('Ann'), play('Ann'), play('Ben')])).toBeNull();
    expect(exported([state('Ann'), play('Ann')]).notes.at(-1)).toMatch(/Step 1 \(Play state\) matches the sequence only when Ann has no other requests/);
    expect(problem([play('Ann'), state('Ann'), play('Ann')])).toEqual([expect.stringMatching(skipped)]);
    expect(problem([state('Ann'), play('Ben'), play('Ann')])).toEqual([expect.stringMatching(/^1: Play state: in the sequence Ann's next queued request \(the Wait before its next step\) preempts this state at once/)]);
    expect(problem([state('Ann'), play('Ben')])).toEqual([expect.stringMatching(waits)]);
    expect(problem([play('Ben'), state('Ann'), play('Ben'), state('Cy'), play('Cy')])).toEqual([
      expect.stringMatching(/^2: .*next step waits/), expect.stringMatching(/^4: .*skips this state request/),
    ]);
  });

  it('demonstrates each refused Play state pattern: the sequence and CharacterScript differ there', () => {
    const state = (character: string): SequenceStep => ({ character, action: 'state', text: 'Posing' });
    const play = (character: string): SequenceStep => ({ character, action: 'play', text: 'Wave' });
    const program = (lines: string) => ({ ok: true as const, notes: [], hostCharacters: ['Ann', 'Ben'], source:
      `Version 1.0\nDim Ann As Character\nDim Ben As Character\nPublic Sub Main()\nSet Ann = HostCharacter("Ann")\nSet Ben = HostCharacter("Ben")\n${lines}\nEnd Sub\n` });
    const skipped = runSequence([play('Ann'), state('Ann'), play('Ann')]);
    expect(requests(skipped.events, skipped.agents)).toContain('200 Ann cancelled state Posing interrupted');
    expect(requests(skipped.events, skipped.agents)).not.toContain('200 Ann started state Posing');
    const started = runProgram(program('Ann.Play "Wave"\nAnn.PlayState "Posing"\nAnn.Play "Wave"'));
    expect(requests(started.events, started.agents)).toContain('200 Ann started state Posing');
    const waited = runSequence([state('Ann'), play('Ben')]);
    expect(requests(waited.events, waited.agents)).toEqual(['0 Ann started state Posing', '300 Ann completed state Posing', '300 Ben started play Wave', '500 Ben completed play Wave']);
    const early = runProgram(program('Ann.PlayState "Posing"\nBen.Play "Wave"'));
    expect(requests(early.events, early.agents)).toEqual(['0 Ann started state Posing', '0 Ben started play Wave', '200 Ben completed play Wave', '300 Ann completed state Posing']);
  });

  it('refuses a character with more requests than the sequence can queue for it', () => {
    /** The first step of each character whose request or Wait the sequence itself refuses. */
    const firstRefused = (steps: SequenceStep[]) => {
      const { run } = runSequence(steps);
      const seen = new Set<CharacterAgent>();
      return run.steps.flatMap((s, i) => {
        if (seen.has(s.agent) || (s.request.status !== 'failed' && s.wait?.status !== 'failed')) return [];
        seen.add(s.agent);
        return [i + 1];
      });
    };
    const refusedSteps = (steps: SequenceStep[]) => {
      const r = exportSequence(steps);
      return r.ok ? [] : r.problems.map((p) => p.step);
    };
    const same: SequenceStep[] = Array.from({ length: 40 }, () => ({ character: 'Ann', action: 'play', text: 'Wave' }));
    const result = exportSequence(same);
    expect(!result.ok && result.problems[0]!.message).toMatch(/more than 33 requests to Ann .* queue-limit/);
    expect(refusedSteps(same)).toEqual([34]);
    expect(firstRefused(same)).toEqual([34]);
    expect(refusedSteps(same.slice(0, 33))).toEqual([]);
    expect(firstRefused(same.slice(0, 33))).toEqual([]);
    // A Wait is a request of the waiting character too: Ann has 1 + 16 × (Wait + step) = 33 requests, Ben 16 × 2 = 32.
    const alternating: SequenceStep[] = Array.from({ length: 33 }, (_, i) => ({ character: i % 2 === 0 ? 'Ann' : 'Ben', action: 'play', text: 'Wave' }));
    expect(refusedSteps(alternating)).toEqual([]);
    expect(firstRefused(alternating)).toEqual([]);
    const longer: SequenceStep[] = [...alternating, { character: 'Ben', action: 'play', text: 'Bow' }, { character: 'Ann', action: 'play', text: 'Bow' }];
    expect(refusedSteps(longer)).toEqual([34, 35]);
    expect(firstRefused(longer)).toEqual([34, 35]);
  });

  it('validates source against the host character names', () => {
    const result = exported([{ character: 'Ann', action: 'play', text: 'Wave' }]);
    expect(validateExportedScript(result.source, ['Ann'])).toEqual([]);
    expect(validateExportedScript(result.source, ['Ben']).some((d) => d.severity === 'error')).toBe(true);
    expect(validateExportedScript('Public Sub Main()\nEnd Sub\n', [])[0]).toMatchObject({ line: 1, column: 1, code: 'missing-version' });
    expect(validateExportedScript('Version 1.0\nPublic Sub Main()\n  Ann.Play "x\nEnd Sub\n', [])).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unterminated-string', line: 3 })]));
  });
});

describe('sequence export round trips', () => {
  const sequences: Record<string, SequenceStep[]> = {
    'every action across three characters': [
      { character: 'Cy', action: 'show' }, { character: 'Ann', action: 'speak', text: 'Hello there, Ben.' }, { character: 'Ben', action: 'move', x: 120, y: 40 },
      { character: 'Ben', action: 'think', text: 'Hmm…' }, { character: 'Ann', action: 'gesture', x: 0, y: 0 }, { character: 'Cy', action: 'play', text: 'Wave' },
      { character: 'Ann', action: 'hide' }, { character: 'Ben', action: 'hide', fast: true }, { character: 'Ann', action: 'show', fast: true },
      { character: 'Cy', action: 'move', x: -30, y: 15.5 }, { character: 'Cy', action: 'state', text: 'Posing' },
    ],
    'alternating characters': [
      { character: 'Ann', action: 'play', text: 'Wave' }, { character: 'Ben', action: 'play', text: 'Bow' }, { character: 'Ann', action: 'play', text: 'Bow' },
      { character: 'Ben', action: 'play', text: 'Wave' }, { character: 'Cy', action: 'show', fast: true }, { character: 'Ann', action: 'play', text: 'Long' },
      { character: 'Cy', action: 'speak', text: 'Done.' },
    ],
    'runs of one character with moves and speech': [
      { character: 'Ben', action: 'move', x: 300, y: 0 }, { character: 'Ben', action: 'move', x: 300, y: 200 }, { character: 'Ben', action: 'speak', text: 'Here.' },
      { character: 'Ann', action: 'move', x: 299.5, y: 200 }, { character: 'Ann', action: 'gesture', x: 300, y: 500 }, { character: 'Ann', action: 'think', text: 'Close.' },
      { character: 'Ben', action: 'play', text: 'Bow' },
    ],
    'a first Play state preempted by the same character': [
      { character: 'Ann', action: 'state', text: 'Posing' }, { character: 'Ann', action: 'play', text: 'Wave' }, { character: 'Ben', action: 'play', text: 'Bow' },
    ],
  };

  for (const [title, steps] of Object.entries(sequences)) {
    it(`reproduces the requests of each character: ${title}`, () => {
      const sequence = runSequence(steps);
      const program = runProgram(exported(steps));
      expect(program.execution.state).toBe('completed');
      expect(sequence.run.finished).toBe(true);
      // Same requests with the same start and end times and statuses, and every other runtime event of each character.
      expect(requests(program.events, program.agents).sort()).toEqual(requests(sequence.events, sequence.agents).sort());
      expect(perCharacter(program.events, program.agents)).toEqual(perCharacter(sequence.events, sequence.agents));
      expect(program.agents.map((a) => [a.position, a.visibility])).toEqual(sequence.agents.map((a) => [a.position, a.visibility]));
      // The documented difference: the program queues each request when the step before it ends, the sequence at the start.
      const queued = (events: readonly AgentEvent[]) => events.filter((e) => e.type === 'request-queued' && e.kind !== 'wait').map((e) => e.timeMs);
      expect(queued(sequence.events).every((t) => t === 0)).toBe(true);
      expect(queued(program.events).some((t) => t > 0)).toBe(true);
      // The sequence's Waits are the only other requests.
      expect(requests(sequence.events, sequence.agents, true).length - requests(sequence.events, sequence.agents).length).toBe(
        2 * steps.filter((s, i) => i > 0 && steps[i - 1]!.character !== s.character).length);
    });
  }

  it('differs as documented when a request is refused at submission', () => {
    const steps: SequenceStep[] = [
      { character: 'Ann', action: 'play', text: 'Wave' }, { character: 'Ben', action: 'play', text: 'Nope' }, { character: 'Cy', action: 'speak', text: 'Hi' },
      { character: 'Ann', action: 'play', text: 'Bow' },
    ];
    const result = exported(steps);
    expect(result.notes).toContain(EXPORT_DIFFERENCES.failure);
    const sequence = runSequence(steps);
    const program = runProgram(result);
    expect(program.execution.state).toBe('completed');
    expect(program.scriptEvents.filter((e) => e.type === 'script-error').map((e) => [e.timeMs, (e as { handled?: boolean }).handled])).toEqual([[200, true]]);
    const seq = requests(sequence.events, sequence.agents);
    const prog = requests(program.events, program.agents);
    expect(seq.filter((r) => r.includes('Ben'))).toEqual(['0 Ben failed play Nope unknown-animation']);
    expect(prog.filter((r) => r.includes('Ben'))).toEqual(['200 Ben failed play Nope unknown-animation']);
    // In the sequence Cy waits for the refused request, which ended at the start: Cy speaks at once, beside Ann.
    const cy = (rows: string[]) => rows.filter((r) => r.includes('Cy started'))[0];
    expect(cy(seq)).toBe('0 Cy started speak Speak: Hi');
    expect(cy(prog)).toBe('200 Cy started speak Speak: Hi');
  });

  it('differs as documented with idle enabled: a waiting character may idle in the program', () => {
    const steps: SequenceStep[] = [
      { character: 'Ann', action: 'play', text: 'Wave' }, ...Array.from({ length: 10 }, (): SequenceStep => ({ character: 'Ben', action: 'play', text: 'Long' })),
      { character: 'Ann', action: 'play', text: 'Wave' },
    ];
    const sequence = runSequence(steps, { idle: true, until: 5_400 });
    const program = runProgram(exported(steps), { idle: true, until: 5_400 });
    const seq = requests(sequence.events, sequence.agents);
    const prog = requests(program.events, program.agents);
    expect(prog.filter((r) => !seq.includes(r))).toEqual(['4200 Ann started idle IDLINGLEVEL1', '4400 Ann completed idle IDLINGLEVEL1']);
    expect(seq.filter((r) => !prog.includes(r))).toEqual([]);
    expect(seq).toContain('5200 Ann started play Wave');
  });

  it('differs as documented in the player: a sequence may hand over to a character added earlier one frame late', () => {
    const steps: SequenceStep[] = [{ character: 'Ben', action: 'play', text: 'Wave' }, { character: 'Ann', action: 'play', text: 'Bow' }, { character: 'Ben', action: 'play', text: 'Wave' }];
    const framed = runSequenceInFrames(steps, 16);
    expect(requests(framed.events, framed.agents)).toEqual(['0 Ben started play Wave', '200 Ben completed play Wave', '208 Ann started play Bow', '408 Ann completed play Bow', '408 Ben started play Wave', '608 Ben completed play Wave']);
    const program = runProgram(exported(steps));
    expect(requests(program.events, program.agents)).toEqual(['0 Ben started play Wave', '200 Ben completed play Wave', '200 Ann started play Bow', '400 Ann completed play Bow', '400 Ben started play Wave', '600 Ben completed play Wave']);
    const exact = runSequence(steps);
    expect(requests(exact.events, exact.agents)).toEqual(requests(program.events, program.agents));
  });

  it('differs as documented when cancelled: the program submits no further steps', () => {
    const steps: SequenceStep[] = [{ character: 'Ann', action: 'play', text: 'Wave' }, { character: 'Ben', action: 'play', text: 'Bow' }, { character: 'Ann', action: 'play', text: 'Bow' }];
    const sequence = runSequence(steps, { stopAt: 300 });
    const program = runProgram(exported(steps), { cancelAt: 300 });
    expect(program.execution.state).toBe('cancelled');
    expect(requests(program.events, program.agents)).toEqual(['0 Ann started play Wave', '200 Ann completed play Wave', '200 Ben started play Bow', '300 Ben cancelled play Bow cancelled-by-caller']);
    expect(requests(sequence.events, sequence.agents).sort()).toEqual([...requests(program.events, program.agents), '300 Ann cancelled play Bow cancelled-by-caller'].sort());
  });
});
