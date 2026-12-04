import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentHost, ManualClock, type CharacterAgent } from '../../src/index.js';
import { CharacterScript } from '../../src/basic/binding/index.js';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHost, ScriptHostObject, ScriptResource, type ScriptEvent, type ScriptHostExecution, type ScriptHostInstance,
} from '../../src/script/index.js';
import { conformancePath } from '../helpers/inputs.js';
import { CODE_EDITOR_JSON, example, exampleSource, iface, pcmWave, text } from './support.js';

// End to end: the 18 approved examples (conformance/examples/script) run unchanged through the production script host on a manual clock
// with a synthetic character that has every animation they use, the host-bound character `guide`, the `CodeEditor` host object of
// CharacterScript.md §10.2 and resources from a resolver (examples 13 and 14 also run from test-built packages, tests/scriptpack); host
// input arrives between advances. The transcript is what a viewer of the characters would see: every speech text in order, with its agent
// and logical start time, plus the events the script raised.

const CHARACTER_IDS = ['owl', 'fox', 'robot', 'ada', 'bit', 'tutor', 'bear', 'bee'];

class Run {
  readonly clock = new ManualClock();
  readonly agents = new AgentHost(this.clock);
  readonly host = new ScriptHost(this.agents, this.clock);
  readonly instance: ScriptHostInstance;
  readonly byId = new Map<string, CharacterAgent>();
  readonly transcript: string[] = [];
  readonly raised: string[] = [];
  readonly scriptEvents: ScriptEvent[] = [];
  readonly editorCalls: string[] = [];
  /** Start and end time of every speech, in order. */
  readonly speech: { start: number; end: number }[] = [];
  readonly editor: ScriptHostObject;
  readOnly = true;

  constructor(name: string, options: { withShowHint?: boolean; lineCount?: number } = {}) {
    this.host.onCharacterLoaded = (e) => this.byId.set(e.id, e.agent);
    const bindings = new ScriptBindings({
      resolver: {
        characters: (id) => (CHARACTER_IDS.includes(id) ? exampleSource() : null),
        resources: (id) => {
          switch (id) {
            case 'intro-audio': case 'step1-audio': case 'step2-audio': case 'step3-audio':
              return new ScriptResource({ id, mediaType: 'audio/wav', read: () => pcmWave(700) });
            case 'welcome-audio':
              return new ScriptResource({ id, mediaType: 'audio/mpeg', language: 'en', durationMs: 2400, read: () => new Uint8Array([0xff, 0xfb, 0x18, 0xc0]) });
            case 'welcome-text':
              return new ScriptResource({ id, mediaType: 'text/plain', language: 'en', read: () => new TextEncoder().encode('Welcome to the forest!') });
            default:
              return null;
          }
        },
      },
    });
    const guide = this.agents.create(exampleSource(), { name: 'guide', idle: false });
    this.byId.set('guide', guide);
    bindings.bindCharacter('guide', guide);
    const description = iface(CODE_EDITOR_JSON);
    bindings.interfaces.push(description);
    this.editor = new ScriptHostObject(description)
      .method('HighlightLine', (c) => {
        this.editorCalls.push(`HighlightLine ${c.arguments[0]!.longValue} @${this.now}`);
        c.complete();
      })
      .method('LineCount', (c) => c.complete(ScriptValue.long(options.lineCount ?? 12)))
      .property('CurrentLine', () => ScriptValue.long(1))
      .property('ReadOnly', () => ScriptValue.boolean(this.readOnly), (v) => {
        this.readOnly = v.booleanValue!;
        this.editorCalls.push(`ReadOnly=${this.readOnly} @${this.now}`);
      });
    if (options.withShowHint) {
      this.editor.method('ShowHint', (c) => {
        this.editorCalls.push(`ShowHint ${c.arguments[0]!.stringValue} ${c.arguments[1]!.integerValue} @${this.now}`);
        c.complete();
      });
    }
    bindings.bindHostObject('editor', this.editor);
    const parsed = CharacterScript.parse(example(name));
    expect(parsed.success, parsed.diagnostics.map(String).join('; ')).toBe(true);
    const created = this.host.createInstance(parsed.tree!, bindings);
    expect(created.succeeded, created.refusals.join(', ') + ' ' + created.diagnostics.map(String).join('; ')).toBe(true);
    this.instance = created.instance!;
    this.instance.onEventRaised = (e) => this.raised.push(`${e.name}(${e.arguments.map(text).join(', ')}) @${this.now}`);
  }

  get now(): number {
    return this.host.processedTime;
  }

  private nameOf(agentId: number): string {
    for (const [id, agent] of this.byId) if (agent.id === agentId) return id;
    return '?';
  }

  start(entry = 'Main'): ScriptHostExecution {
    const started = this.instance.run(entry);
    expect(started.succeeded, started.refusals.join(', ')).toBe(true);
    return started.execution!;
  }

  advance(target: number): void {
    const result = this.host.advance(target);
    for (const e of result.scriptEvents) this.scriptEvents.push(e);
    for (const e of result.runtimeEvents) {
      if (e.type === 'speech-started') {
        this.transcript.push(`${this.nameOf(e.agentId)}: ${e.text} @${e.timeMs}`);
        this.speech.push({ start: e.timeMs, end: Number.NaN });
      } else if (e.type === 'speech-ended') {
        let open = this.speech.length - 1;
        while (open >= 0 && !Number.isNaN(this.speech[open]!.end)) open--;
        this.speech[open]!.end = e.timeMs;
      }
    }
  }

  dispose(): void {
    this.host.dispose();
    this.agents.dispose();
  }
}

const runs: Run[] = [];
const newRun = (name: string, options?: { withShowHint?: boolean; lineCount?: number }) => {
  const run = new Run(name, options);
  runs.push(run);
  return run;
};
afterEach(() => {
  for (const run of runs.splice(0)) run.dispose();
});

const completed = (execution: ScriptHostExecution) => expect(execution.state, `${execution} ${execution.error}`).toBe('completed');
const texts = (run: Run) => run.transcript.map((t) => t.substring(0, t.lastIndexOf(' @')));
const timeOf = (line: string) => Number(line.substring(line.lastIndexOf('@') + 1));

describe('the conformance script examples, end to end', () => {
  it('covers all 18 examples', () => {
    expect(readdirSync(conformancePath('examples/script')).filter((f) => f.endsWith('.charscript')).length).toBe(18);
  });

  const SELF_CONTAINED: [string, string[]][] = [
    ['01-introduction.charscript', ['robot: Hello! I am Robot.']],
    // Single and Double formatting (§11.3), ByVal defaults, Round, Str$, Banker's rounding on assignment, non-BMP scalars.
    ['02-variables-and-strings.charscript', [
      'owl: Well done, ADA!', 'owl: You solved 7 of 10 tasks (70 %).', 'owl: Score with Str$: [ 7]', 'owl: You earned 2 stars.',
      'owl: Ahoj, \u{1F600} (7 characters)', 'owl: Your name starts with A and has 3 letters.']],
    ['03-conditional-animation.charscript', ['fox: Exactly right!', 'fox: A small even last digit.']],
    ['05-procedures.charscript', [
      'ada: Hello, my name is Ada.', 'ada: I like algorithms.', 'bit: Hello, my name is Bit.', 'bit: I am the smallest piece of data.']],
    ['06-functions.charscript', [
      'owl: First, welcome Ada!', 'owl: And welcome Grace, number 2.', 'owl: And welcome Alan, number 3.', 'owl: 5! = 120',
      'owl: The middle of the screen is at 320.']],
    ['07-dialogue.charscript', [
      'ada: Bit, how would you sort five cards?', 'bit: I would take the smallest card and put it first.', 'ada: And then?',
      'bit: Then I repeat it with the cards that are left.', 'ada: That is called selection sort.']],
    ['15-numeric-types.charscript', [
      'owl: As a Single: 333.3333. As a Double: 333.333333333333.', 'owl: The total is 100000.',
      'owl: That number does not fit in an Integer.', 'owl: Lives left: 2. CInt rounds halves to even: 2 and 4.']],
    ['16-byref-procedures.charscript', [
      'owl: After Swap: 2 and 1.', 'owl: With parentheses: 2 and 2.', 'owl: Doubled: 4. The original is still 2.']],
    ['17-arrays.charscript', [
      'owl: The board has 9 squares.', 'owl: The middle square holds X.', 'owl: I visited 3 places. The last was the library.',
      'owl: Now I remember 0 places.']],
  ];

  for (const [name, expected] of SELF_CONTAINED) {
    it(`runs ${name} to completion`, () => {
      const run = newRun(name);
      const execution = run.start();
      run.advance(600_000);
      completed(execution);
      expect(texts(run)).toEqual(expected);
      expect(run.scriptEvents.filter((e) => e.type === 'script-error' && e.handled !== true)).toEqual([]);
    });
  }

  it('moves and counts down on exact logical time (04)', () => {
    const run = newRun('04-repeats.charscript');
    const execution = run.start();
    run.advance(600_000);
    completed(execution);
    // Randomize 2024 makes the dice deterministic (RT §3); the text is checked against itself rather than a guessed number.
    expect(texts(run).slice(0, 3)).toEqual(['owl: 3', 'owl: 2', 'owl: 1']);
    expect(texts(run)[3]).toMatch(/^owl: I rolled \d after \d+ attempts\.$/);
    // The While loop walked back to the left edge in 40-unit steps from the end of the last MoveTo (420).
    expect(run.byId.get('owl')!.position.x).toBe(100);
    const again = newRun('04-repeats.charscript');
    again.start();
    again.advance(600_000);
    expect(again.transcript).toEqual(run.transcript);
  });

  it('joins Parallel blocks and lets Parallel Any stop the looping branch (08)', () => {
    const run = newRun('08-parallel.charscript');
    const execution = run.start();
    run.advance(600_000);
    completed(execution);
    expect(texts(run)).toEqual(['owl: Fox, let us meet in the middle.', 'owl: Here we are. Fox is so happy that it cannot stop dancing.', 'fox: Phew.']);
    expect(run.byId.get('owl')!.position.x).toBe(220);
    expect(run.byId.get('fox')!.position.x).toBe(340);
    // Dance loops forever: Parallel Any ended it when Owl's branch finished, so Fox could speak afterwards.
    const dance = run.scriptEvents.filter((e) => e.type === 'script-request-ended' && e.status === 'cancelled');
    expect(dance.length).toBe(1);
    expect(timeOf(run.transcript[2]!)).toBeGreaterThanOrEqual(dance[0]!.timeMs);
  });

  for (const hint of [true, false]) {
    it(`uses host characters and host objects ${hint ? 'with' : 'without'} the optional member (09)`, () => {
      const run = newRun('09-host-capabilities.charscript', { withShowHint: hint });
      const execution = run.start();
      run.advance(600_000);
      completed(execution);
      const expected = hint
        ? ['guide: Your program has 12 lines.', 'guide: Everything starts at line 1.']
        : ['guide: Your program has 12 lines.', 'guide: Everything starts at line 1.', 'guide: Press F5 to run the program.'];
      expect(texts(run)).toEqual(expected);
      expect(run.editorCalls.length).toBe(hint ? 3 : 2);
      expect(run.editorCalls[0]).toMatch(/^HighlightLine 1/);
      if (hint) expect(run.editorCalls[1]).toMatch(/^ShowHint Press F5 to run the program\. 8/);
      expect(run.readOnly).toBe(false);
      // The absent optional member is error 438, handled under On Error Resume Next, with the binding name as source (§12.2).
      const errors = run.scriptEvents.filter((e) => e.type === 'script-error');
      expect(errors.length).toBe(hint ? 0 : 1);
      if (!hint) {
        expect(errors[0]!.error!.number).toBe(438);
        expect(errors[0]!.error!.source).toBe('editor');
        expect(errors[0]!.handled).toBe(true);
      }
    });
  }

  it('runs character event handlers between statements (10)', () => {
    const run = newRun('10-character-events.charscript');
    const main = run.start();
    run.advance(5_000);
    completed(main);
    const owl = run.byId.get('owl')!;
    for (let i = 0; i < 5; i++) {
      run.instance.reportClick(owl);
      run.advance(5_000 * (i + 2));
    }
    run.instance.reportDoubleClick(owl);
    run.advance(60_000);
    expect(texts(run)).toEqual(['owl: Click me!', 'owl: Oh, hello!', 'owl: That is enough clicking for today.', 'owl: You found my secret: double click!']);
    expect(run.scriptEvents.filter((e) => e.type === 'script-started').length).toBe(7);
    for (const e of run.scriptEvents.filter((x) => x.type === 'script-ended')) expect(e.status).toBe('completed');
    expect(owl.visibility).toBe('hidden'); // hidden by the fifth click; Play and Speak do not show a hidden agent (RT §14.1)
  });

  it('waits for host events until a run succeeds (11)', () => {
    const run = newRun('11-waiting-for-host-event.charscript');
    const execution = run.start();
    run.advance(10_000);
    expect(execution.state).toBe('running');
    run.editor.raiseEvent('RunFinished', [ScriptValue.boolean(false)]);
    run.advance(20_000);
    run.editor.raiseEvent('RunFinished', [ScriptValue.boolean(true)]);
    run.advance(40_000);
    completed(execution);
    expect(texts(run)).toEqual(['guide: Run your program when you are ready.', 'guide: Not yet. Read the error message and try again.', 'guide: It works!']);
    expect(run.raised[0]).toMatch(/^Finished\(2\) @/);
  });

  it('cancels the explanation when typing and lets the timeout branch win (12)', () => {
    const run = newRun('12-cancellation-and-errors.charscript');
    const execution = run.start();
    run.advance(1_000);
    run.editor.raiseEvent('TextChanged');
    run.advance(600_000);
    completed(execution);
    // The first sentence was cut by the typing; nobody ran the program within 30 s; Applause exists on this character.
    expect(texts(run)).toEqual(['owl: A loop repeats statements.', 'owl: Take your time. Run it whenever you like.', 'owl: See you next time.']);
    expect(run.raised).toEqual([]);
    expect(run.scriptEvents.some((e) => e.type === 'script-request-ended' && e.status === 'cancelled')).toBe(true);
  });

  it('ends an execution cancelled by the host without running its handler (12)', () => {
    const run = newRun('12-cancellation-and-errors.charscript');
    const execution = run.start();
    run.advance(1_000);
    expect(execution.cancel()).toBe(true);
    run.advance(60_000);
    expect(execution.state).toBe('cancelled');
    expect(run.raised).toEqual([]); // cancellation does not reach the Failed label
    expect(texts(run)).toEqual(['owl: A loop repeats statements.']);
    expect(run.byId.get('owl')!.activeRequest).toBeNull();
  });

  it('follows the lesson through handlers and recorded speech (13)', () => {
    const run = newRun('13-educational-assistant.charscript');
    const lesson = run.start('Lesson');
    run.advance(10_000);
    completed(lesson);
    for (let step = 1; step <= 3; step++) {
      run.editor.raiseEvent('LineChanged', [ScriptValue.long(step)]);
      run.advance(10_000 + step * 10_000 - 5_000);
      run.editor.raiseEvent('RunFinished', [ScriptValue.boolean(true)]);
      run.advance(10_000 + step * 10_000);
    }
    expect(texts(run)).toEqual(['tutor: Today we write our first loop.', 'tutor: Type: For i = 1 To 3', 'tutor: Inside the loop, write what should repeat.',
      'tutor: Close the loop with Next i, then run the program.', 'tutor: You wrote your first loop. Well done!']);
    expect(run.raised.map((r) => r.substring(0, r.indexOf(' ')))).toEqual(['StepCompleted(1)', 'StepCompleted(2)', 'StepCompleted(3)']);
    expect(run.editorCalls.map((c) => c.substring(0, c.indexOf(' @')))).toEqual(['HighlightLine 1', 'HighlightLine 2', 'HighlightLine 3']);
    // WAV speech lasts the length of its audio (700 ms, CS §8.3); the closing line, without audio, is paced by its text.
    for (const p of run.speech.slice(0, 4)) expect(p.end - p.start).toBe(700);
    for (const e of run.scriptEvents.filter((x) => x.type === 'script-ended')) expect(e.status).toBe('completed');
    expect(run.scriptEvents.filter((e) => e.type === 'script-started').length).toBe(1 + 6); // Lesson, 3 LineChanged and 3 RunFinished handlers
  });

  it('repeats the current step and does nothing before the lesson (13)', () => {
    const run = newRun('13-educational-assistant.charscript');
    const early = run.start('Repeat'); // before Lesson: CurrentStep is 0, so nothing happens
    run.advance(1_000);
    completed(early);
    const lesson = run.start('Lesson');
    run.advance(10_000);
    completed(lesson);
    const repeat = run.start('Repeat'); // the host's second entry point repeats step 1
    run.advance(20_000);
    completed(repeat);
    expect(texts(run)).toEqual(['tutor: Today we write our first loop.', 'tutor: Type: For i = 1 To 3', 'tutor: Type: For i = 1 To 3']);
    expect(run.editorCalls.map((c) => c.substring(0, c.indexOf(' @')))).toEqual(['HighlightLine 1', 'HighlightLine 1']);
  });

  it('times recorded MP3 speech by its declared duration (14)', () => {
    const run = newRun('14-pack-resources.charscript');
    const execution = run.start();
    run.advance(600_000);
    completed(execution);
    expect(run.transcript.length).toBe(1);
    expect(run.speech[0]!.end - run.speech[0]!.start).toBe(2_400);
    expect(run.transcript[0]).toMatch(/^owl: Welcome to the forest! @/);
    const at = timeOf(run.transcript[0]!);
    // R3: an audio/mpeg resource is timed by its declared 2,400 ms (logical audio only: no platform output plays it here). The Fox and
    // Bear waves start together after the speech ends.
    const waves = run.scriptEvents.filter((e) => e.type === 'script-submitted').slice(-2);
    expect(waves[0]!.timeMs).toBe(waves[1]!.timeMs);
    expect(waves[0]!.timeMs).toBeGreaterThanOrEqual(at + 2_400);
  });

  it('flies the bee along a math path until a click lands it (18)', () => {
    const run = newRun('18-movement-path.charscript');
    const execution = run.start();
    run.advance(5_000);
    const bee = run.byId.get('bee')!;
    expect(execution.state).toBe('running');
    run.instance.reportClick(bee);
    run.advance(60_000);
    completed(execution);
    // The path points come from Sin, Cos and Pi (fdlibm, §11.4); the flight is cut by the click wherever the bee was.
    const moves = run.scriptEvents.filter((e) => e.type === 'script-submitted').length;
    expect(moves).toBeGreaterThanOrEqual(3);
    expect(moves).toBeLessThanOrEqual(38);
    expect(run.scriptEvents.some((e) => e.type === 'script-event-taken' && e.by === 'wait-for')).toBe(true);
  });

  it('stops at a breakpoint, steps and freezes logical time (16)', () => {
    const run = newRun('16-byref-procedures.charscript');
    // Statement ids (§16.1) of Main: 0 Dim a … 3 Dim y, 4 Set Owl, 5 Owl.Left, 6 Owl.Top, 7 Owl.Show, 8 a = 1, 9 b = 2, 10 Swap a, b.
    run.instance.setBreakpoints([10]);
    const execution = run.start();
    run.advance(10_000);
    expect(run.instance.isSuspended).toBe(true);
    expect(run.instance.suspendedStatement).toBe(10);
    const frozen = run.host.processedTime;
    run.advance(20_000);
    expect(run.host.processedTime).toBe(frozen); // T does not move while suspended (§9.3)
    const frame = run.instance.frames(execution)[0]!;
    expect(frame.procedure).toBe('Main');
    expect(frame.variables.some((v) => v.name === 'a' && v.value?.longValue === 1)).toBe(true);
    run.instance.stepInto();
    run.advance(20_000);
    expect(run.instance.frames(execution)[0]!.procedure).toBe('Swap');
    run.instance.stepOut();
    run.advance(20_000);
    expect(run.instance.frames(execution)[0]!.procedure).toBe('Main');
    run.instance.setBreakpoints([]);
    run.instance.resume();
    run.advance(600_000);
    completed(execution);
    expect(texts(run)).toEqual(['owl: After Swap: 2 and 1.', 'owl: With parentheses: 2 and 2.', 'owl: Doubled: 4. The original is still 2.']);
    expect(run.scriptEvents.filter((e) => e.type === 'script-paused').map((e) => e.reason)).toEqual(['breakpoint', 'step', 'step']);
  });
});
