import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentHost, CharacterSource, ManualClock, type AgentEvent, type CharacterAgent } from '../../../src/index.js';
import { buildAcs, solid } from '../../../tests/helpers/acs-builder.js';
import { categoryOf, describeEvent, EventLog } from '../src/event-log.js';
import { RequestList } from '../src/requests.js';
import { parseProgram, PROGRAM_FORMAT, SequenceRun, serializeProgram, type SequenceStep } from '../src/sequence.js';

// Player logic without a browser: request sequences and saved programs, the request list and the bounded event history, driven by the
// real runtime on a manual clock.

const character = buildAcs({
  images: [solid(2, 2, 1), solid(2, 2, 2)],
  animations: [
    { name: 'Wave', frames: [{ ms: 100, layers: [[0, 0, 0]] }, { ms: 100, layers: [[1, 0, 0]] }] },
    { name: 'Bow', frames: [{ ms: 200, layers: [[1, 0, 0]] }] },
  ],
});

function setup() {
  const clock = new ManualClock();
  const host = new AgentHost(clock);
  const source = CharacterSource.fromBytes(character);
  const a = host.create(source, { visibility: 'visible', idle: false, balloonEnabled: true, name: 'Ann' });
  const b = host.create(source, { visibility: 'visible', idle: false, name: 'Ben' });
  const events: AgentEvent[] = [];
  const run = (ms: number) => { for (let t = 0; t < ms; t += 10) { clock.advance(10); events.push(...host.advance()); } };
  const resolve = (name: string): CharacterAgent | null => [a, b].find((x) => x.name === name) ?? null;
  return { host, a, b, events, run, resolve };
}

describe('request sequences', () => {
  const steps: SequenceStep[] = [
    { character: 'Ann', action: 'play', text: 'Wave' },
    { character: 'Ben', action: 'play', text: 'Bow' },
    { character: 'Ben', action: 'think', text: 'Hmm' },
    { character: 'Ann', action: 'move', x: 40, y: 10 },
    { character: 'Ann', action: 'hide', fast: true },
  ];

  it('plays the steps in order across characters, each character waiting for the previous step of another', () => {
    const { a, b, events, run, resolve } = setup();
    const sequence = SequenceRun.start(steps, resolve);
    expect(sequence.steps.map((s) => [s.agent.name, s.wait !== null])).toEqual([['Ann', false], ['Ben', true], ['Ben', false], ['Ann', true], ['Ann', false]]);
    run(10_000);
    expect(sequence.finished).toBe(true);
    expect(sequence.steps.map((s) => s.request.status)).toEqual(['completed', 'completed', 'completed', 'completed', 'completed']);
    const started = (agent: CharacterAgent, name: string) => events.find((e) => e.type === 'request-started' && e.agentId === agent.id && e.name.startsWith(name))!.timeMs;
    const ended = (agent: CharacterAgent, name: string) => events.find((e) => e.type === 'request-completed' && e.agentId === agent.id && e.name.startsWith(name))!.timeMs;
    expect(started(b, 'Bow')).toBeGreaterThanOrEqual(ended(a, 'Wave'));
    expect(started(a, 'MoveTo')).toBeGreaterThanOrEqual(ended(b, 'Think'));
    expect(a.position).toEqual({ x: 40, y: 10 });
    expect(a.visibility).toBe('hidden');
  });

  it('stops a run by cancelling every request that has not finished', async () => {
    const { run, resolve } = setup();
    const sequence = SequenceRun.start(steps, resolve);
    run(50);
    expect(sequence.stop()).toBeGreaterThan(0);
    run(2000);
    const results = await sequence.done;
    expect(sequence.finished).toBe(true);
    expect(results.every((r) => r.status === 'completed' || r.status === 'cancelled')).toBe(true);
    expect(sequence.steps.slice(1).every((s) => s.request.status === 'cancelled')).toBe(true);
  });

  it('refuses to start when a step names a character that is not loaded, without submitting anything', () => {
    const { a, resolve } = setup();
    expect(() => SequenceRun.start([{ character: 'Ann', action: 'play', text: 'Wave' }, { character: 'Zed', action: 'show' }], resolve)).toThrow(/Step 2: no loaded character is named Zed/);
    expect(a.activeRequest).toBeNull();
    expect(() => SequenceRun.start([], resolve)).toThrow(/empty/);
  });

  it('withdraws already submitted steps when a later submission is refused', () => {
    const { a, b, resolve } = setup();
    expect(() => SequenceRun.start([{ character: 'Ann', action: 'play', text: 'Wave' }, { character: 'Ben', action: 'speak', text: 'x'.repeat(5000) }], resolve)).toThrow(/Step 2/);
    expect(a.activeRequest?.status ?? 'none').not.toBe('running');
    expect(b.queuedRequests.length + (b.activeRequest ? 1 : 0)).toBe(0);
  });

  it('saves and loads a sequence as a versioned JSON document', () => {
    const text = serializeProgram(steps);
    const doc = JSON.parse(text);
    expect(doc.format).toBe(PROGRAM_FORMAT);
    expect(doc.version).toBe(1);
    expect(parseProgram(text)).toEqual(steps);
    expect(() => parseProgram('{')).toThrow(/not JSON/);
    expect(() => parseProgram(JSON.stringify({ format: 'other', version: 1, steps: [] }))).toThrow(/not a CharacterPlayer.Web request sequence/);
    expect(() => parseProgram(JSON.stringify({ format: PROGRAM_FORMAT, version: 2, steps: [] }))).toThrow(/version 2/);
    expect(() => parseProgram(JSON.stringify({ format: PROGRAM_FORMAT, version: 1, steps: [{ character: 'Ann', action: 'move', x: 'a' }] }))).toThrow(/Step 1: Move to needs finite x and y/);
    expect(() => parseProgram(JSON.stringify({ format: PROGRAM_FORMAT, version: 1, steps: [{ character: 'Ann', action: 'explode' }] }))).toThrow(/Unknown action/);
  });
});

describe('request list', () => {
  it('tracks submitted and runtime requests from handles and events, bounded with finished rows dropped first', () => {
    const { a, events, run } = setup();
    const list = new RequestList(3);
    const first = a.play('Wave');
    list.track(first, 'Ann');
    const second = a.play('Bow');
    list.track(second, 'Ann');
    run(300);
    for (const e of events) list.apply(a, 'Ann', e);
    list.refreshRunning();
    expect(list.rows.map((r) => [r.id, r.status])).toEqual([[1, 'completed'], [2, 'running']]);
    expect(list.rows[0]!.queuedAtMs).toBe(0);
    first.cancel();
    a.play('Wave');
    a.play('Wave');
    events.length = 0;
    run(10);
    for (const e of events) list.apply(a, 'Ann', e); // requests the player did not track arrive through their events
    expect(list.rows.map((r) => r.id)).toEqual([2, 3, 4]);
    list.clearFinished();
    expect(list.rows.every((r) => r.status !== 'completed')).toBe(true);
    list.removeCharacter(a);
    expect(list.rows).toEqual([]);
  });
});

describe('event history', () => {
  it('keeps a bounded number of rows with time, character and category', () => {
    const { a, events, run } = setup();
    a.play('Wave');
    a.hide();
    run(500);
    const log = new EventLog(10);
    const appended: number[] = [];
    log.onAppended((rows) => appended.push(rows.length));
    log.addEvents(events, (id) => (id === a.id ? 'Ann' : null));
    expect(log.rows.length).toBe(10);
    expect(appended[0]).toBe(events.filter((e) => e.agentId === a.id).length);
    expect(log.rows.every((r) => r.character === 'Ann' && Number.isFinite(r.timeMs))).toBe(true);
    log.note(600, 'Ann', a.id, 'Removed Ann.');
    expect(log.rows.at(-1)).toMatchObject({ category: 'Player', text: 'Removed Ann.', timeMs: 600 });
    const lines = log.toJsonLines().trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(10);
    log.clear();
    expect(log.rows).toEqual([]);
  });

  it('describes every event type of a run with its category', () => {
    const { a, events, run } = setup();
    a.play('Wave');
    a.speak('Hello there');
    a.moveTo(10, 10);
    a.hide();
    run(5000);
    const seen = new Set(events.map((e) => e.type));
    for (const type of ['request-queued', 'request-started', 'request-completed', 'animation-started', 'frame', 'speech-started', 'balloon', 'move-started', 'visibility'])
      expect(seen.has(type as AgentEvent['type']), type).toBe(true);
    for (const e of events) {
      expect(describeEvent(e).length).toBeGreaterThan(0);
      expect(categoryOf(e)).toBeTruthy();
    }
    expect(describeEvent(events.find((e) => e.type === 'request-started')!)).toBe('#1 play started: Wave');
  });
});

describe('player architecture', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = readdirSync(src).filter((f) => f.endsWith('.ts'));

  it('uses only the public entry points of the SDK (and the conformance script examples as text)', () => {
    const entryPoints = ['browser', 'script', 'pack', 'scriptpack'].map((e) => `@lubomirklimes/character-runtime/${e}`);
    for (const file of files) {
      const imports = [...readFileSync(join(src, file), 'utf8').matchAll(/^(?:import|export)[^;]*? from '([^']+)'/gm)].map((m) => m[1]!);
      const example = (i: string) => /^\.\.\/\.\.\/\.\.\/conformance\/examples\/script\/[\w-]+\.charscript\?raw$/.test(i);
      expect(imports.filter((i) => !i.startsWith('./') && !entryPoints.includes(i) && !example(i)), file).toEqual([]);
    }
  });

  it('implements no animation scheduling, image composition or speech synthesis of its own', () => {
    for (const file of files) {
      const code = readFileSync(join(src, file), 'utf8');
      expect(/requestAnimationFrame|getContext\(|putImageData|drawImage|SpeechSynthesisUtterance|speechSynthesis\.|new AudioContext/.test(code), file).toBe(false);
    }
  });
});
