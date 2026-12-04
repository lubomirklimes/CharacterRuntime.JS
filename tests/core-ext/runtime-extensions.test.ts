import { describe, expect, it } from 'vitest';
import {
  AgentHost, CharacterAgent, CharacterSource, EncodedAudio, InvalidArgumentError, isEncodedAudioOutput, ManualClock, type AgentEvent, type AgentOptions,
  type AudioOutput, type EncodedAudioOutput, type WaveAudio,
} from '../../src/index.js';
import { buildAcs, solid } from '../helpers/acs-builder.js';

// Edge cases of the runtime extensions beyond the shared fixtures: timed Wait (R1, Runtime.md §4.6), NextDueTime (R2, §4.7) and
// recorded speech from encoded audio (R3, §16.5).

const character = buildAcs({
  images: [solid(2, 2, 1), solid(2, 2, 2)],
  animations: [
    { name: 'Bow', frames: [{ ms: 200, layers: [[0, 0, 0]] }, { ms: 100, layers: [[1, 0, 0]] }] },
    { name: 'Idle', frames: [{ ms: 300, layers: [[0, 0, 0]] }] },
    { name: 'Walk', frames: [{ ms: 100, layers: [[1, 0, 0]], exit: 0 }] },
  ],
  states: { IdlingLevel1: ['Idle'], MovingLeft: ['Walk'] },
});

type Op = { op: 'play'; offset: number } | { op: 'stop' };

/** A speech output that records what it is sent and lets a test report problems later, as an asynchronous decoder would. */
class TestEncodedOutput implements EncodedAudioOutput {
  readonly ops: Op[] = [];
  readonly reports: ((message: string) => void)[] = [];
  constructor(private readonly behave: 'plays' | 'sync-problem' | 'throws' = 'plays') {}
  play(_clip: WaveAudio, offsetMs: number): void {
    this.ops.push({ op: 'play', offset: offsetMs });
  }
  playEncoded(_audio: EncodedAudio, offsetMs: number, problem: (message: string) => void): void {
    this.ops.push({ op: 'play', offset: offsetMs });
    this.reports.push(problem);
    if (this.behave === 'sync-problem') problem('cannot decode');
    if (this.behave === 'throws') throw new Error('device lost');
  }
  stop(): void {
    this.ops.push({ op: 'stop' });
  }
  dispose(): void {}
}

function setup(options: Omit<AgentOptions, 'clock'> = {}, start = 0) {
  const clock = new ManualClock(start);
  const host = new AgentHost(clock);
  const agent = host.create(CharacterSource.fromBytes(character), { visibility: 'visible', idle: false, balloonEnabled: false, ...options });
  const events: AgentEvent[] = [];
  const advanceTo = (t: number) => {
    clock.set(t);
    events.push(...host.advance());
  };
  /** Advances only to the reported due times until `end` (Runtime.md §4.7) and checks the query's guarantees on the way. */
  const runDue = (end: number) => {
    for (;;) {
      const now = clock.nowMs, due = host.nextDueTime();
      if (due !== null) expect(due).toBeGreaterThanOrEqual(now);
      const target = Math.min(due ?? Infinity, end);
      if (target < now || (target === now && due !== now)) break;
      advanceTo(target);
      const after = host.nextDueTime();
      // An advance at P processes everything due at P: immediately after it the result is later than P, or none.
      if (after !== null) expect(after).toBeGreaterThan(target);
      if (target >= end) break;
    }
  };
  return { clock, host, agent, events, advanceTo, runDue };
}

const mp3 = (ms: number) => new EncodedAudio(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), 'audio/mpeg', ms);
const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

describe('timed wait (R1)', () => {
  it('refuses durations outside 0 … 600,000 whole milliseconds and submits nothing', () => {
    const { agent } = setup();
    for (const ms of [-1, 0.5, 600_001, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => agent.wait(ms)).toThrow(InvalidArgumentError);
    expect(agent.activeRequest).toBeNull();
    expect(agent.nextDueTime()).toBeNull();
    expect(agent.wait(CharacterAgent.maxWaitMs).status).toBe('running');
  });

  it('completes Wait(0) on an empty queue inside the call and orders a wait behind a running request', async () => {
    const { agent, events, advanceTo } = setup();
    const zero = agent.wait(0);
    expect(zero.status).toBe('completed');
    expect((await zero.completion).endedAtMs).toBe(0);
    const bow = agent.play('Bow');
    const wait = agent.wait(250);
    expect(wait.status).toBe('queued');
    advanceTo(1000);
    expect(bow.endedAtMs).toBe(300);
    expect(wait.startedAtMs).toBe(300);
    expect(wait.endedAtMs).toBe(550);
    expect(of(events, 'request-started').find((e) => e.requestId === wait.id)).toMatchObject({ kind: 'wait', animation: -1 });
    // The wait keeps showing Bow's last frame.
    expect(agent.currentFrame).toMatchObject({ animation: 0, frame: 1 });
  });

  it('moves its end by the paused duration and is reported by nextDueTime only while running', () => {
    const { agent, advanceTo } = setup();
    const wait = agent.wait(500);
    expect(agent.nextDueTime()).toBe(0); // the submission recorded events that only an advance delivers
    advanceTo(100);
    expect(agent.nextDueTime()).toBe(500);
    agent.pause();
    advanceTo(150);
    expect(agent.nextDueTime()).toBeNull(); // a paused agent's timers are not scheduled
    advanceTo(400);
    agent.resume();
    advanceTo(400);
    expect(agent.nextDueTime()).toBe(800); // paused from 100 to 400
    advanceTo(799);
    expect(wait.status).toBe('running');
    advanceTo(800);
    expect(wait.endedAtMs).toBe(800);
  });

  it('suppresses idle while queued or running; the first idle delay counts from its end', () => {
    const { agent, events, runDue } = setup({ idle: { firstDelayMs: 100, intervalMs: 100 } });
    agent.wait(1000);
    runDue(1200);
    const idle = of(events, 'request-queued').filter((e) => e.kind === 'idle');
    expect(idle[0]?.timeMs).toBe(1100);
  });

  it('is cancelled by an interrupting request and starts the next request at the cancellation time', () => {
    const { agent, advanceTo } = setup();
    const wait = agent.wait(1000);
    advanceTo(200);
    const bow = agent.play('Bow', { interrupt: true });
    expect(wait.status).toBe('cancelled');
    expect(wait.reason).toBe('interrupted');
    expect(bow.startedAtMs).toBe(200);
    const next = agent.wait(1000, { interrupt: true });
    expect(bow.reason).toBe('interrupted');
    advanceTo(1200);
    expect(next.endedAtMs).toBe(1200);
  });
});

describe('next due time (R2)', () => {
  it('is never before the processed time and strictly later after an advance at the due time', () => {
    const { agent, events, runDue } = setup({ idle: { firstDelayMs: 400, intervalMs: 400, playsBeforeNextLevel: 2 } });
    agent.play('Bow');
    agent.moveTo(123, 45, { speed: 70 });
    agent.wait(333);
    agent.speak('Hello there', mp3(777));
    agent.think('Hm');
    runDue(20_000);
    expect(of(events, 'request-completed').filter((e) => e.kind !== 'idle')).toHaveLength(5);
    expect(of(events, 'request-completed').filter((e) => e.kind === 'idle').length).toBeGreaterThan(10);
  });

  it('is read-only: querying it any number of times changes no event', () => {
    const run = (query: boolean) => {
      const { agent, host, events, advanceTo } = setup({ idle: true, seed: 7 });
      agent.play('Bow');
      agent.speak('Read only');
      for (let t = 10; t <= 9000; t += 10) {
        if (query) for (let i = 0; i < 3; i++) host.nextDueTime();
        advanceTo(t);
      }
      return events.map((e) => `${e.timeMs}:${e.type}`);
    };
    expect(run(true)).toEqual(run(false));
  });

  it('measures the first idle delay from the agent creation and combines agents on the host', () => {
    const clock = new ManualClock();
    const host = new AgentHost(clock);
    const first = host.create(CharacterSource.fromBytes(character), { visibility: 'visible', idle: { firstDelayMs: 4000 } });
    clock.set(1500);
    const second = host.create(CharacterSource.fromBytes(character), { visibility: 'visible', idle: { firstDelayMs: 1000 } });
    expect(first.nextDueTime()).toBe(4000);
    expect(second.nextDueTime()).toBe(2500);
    expect(host.nextDueTime()).toBe(2500);
    second.hide({ fast: true });
    host.advance();
    expect(second.nextDueTime()).toBeNull(); // a hidden agent does not idle
    host.unload(second);
    expect(second.nextDueTime()).toBeNull();
    expect(host.nextDueTime()).toBe(4000);
    host.dispose();
    expect(host.nextDueTime()).toBeNull();
  });
});

describe('encoded speech (R3)', () => {
  it('validates the media type, the declared duration and copies the bytes', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const audio = new EncodedAudio(bytes, 'AUDIO/MPEG', 0);
    bytes[0] = 9;
    expect(audio.mediaType).toBe('audio/mpeg');
    expect([...audio.data]).toEqual([1, 2, 3]);
    expect(new Uint8Array(audio.toArrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(audio.toArrayBuffer()).not.toBe(audio.toArrayBuffer());
    for (const type of ['audio/wav', 'audio/mp3', '']) expect(() => new EncodedAudio(bytes, type, 10)).toThrow(InvalidArgumentError);
    for (const ms of [-1, 1.5, 600_001, Number.NaN]) expect(() => new EncodedAudio(bytes, 'audio/mpeg', ms)).toThrow(InvalidArgumentError);
    expect(isEncodedAudioOutput(new TestEncodedOutput())).toBe(true);
    expect(isEncodedAudioOutput({ play() {}, stop() {}, dispose() {} })).toBe(false);
  });

  it('is timed by the declared duration only and stops the output at the logical end', () => {
    const output = new TestEncodedOutput();
    const { agent, events, advanceTo } = setup({ speechAudio: () => output });
    const speak = agent.speak('Two words', mp3(800));
    expect(speak.speechHasAudio).toBe(true);
    advanceTo(2000);
    expect(speak.endedAtMs).toBe(800);
    expect(of(events, 'speech-started')[0]).toMatchObject({ lipSync: 'approximate', durationMs: 800 });
    expect(of(events, 'speech-word')).toHaveLength(0);
    expect(of(events, 'runtime-error')).toHaveLength(0);
    expect(output.ops).toEqual([{ op: 'stop' }, { op: 'play', offset: 0 }, { op: 'stop' }]);
  });

  it('delivers a late problem report at the processed time, once per speech, without changing timing', () => {
    const output = new TestEncodedOutput();
    const { agent, events, advanceTo } = setup({ speechAudio: () => output });
    const speak = agent.speak('Late failure', mp3(1000));
    advanceTo(300);
    expect(agent.nextDueTime()).toBeGreaterThan(300);
    output.reports[0]!('decodeAudioData rejected');
    expect(agent.nextDueTime()).toBe(300); // undelivered: an advance at the processed time delivers it
    advanceTo(300);
    output.reports[0]!('reported again');
    agent.pause();
    advanceTo(400);
    agent.resume();
    output.reports[1]!('the replayed audio fails too');
    advanceTo(2000);
    const errors = of(events, 'runtime-error');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ source: 'speech-audio', timeMs: 300 });
    expect(speak.endedAtMs).toBe(1100);
  });

  it('ignores stale reports after cancellation, completion or disposal', () => {
    const output = new TestEncodedOutput();
    const { agent, events, advanceTo } = setup({ speechAudio: () => output });
    const first = agent.speak('Cancelled', mp3(1000));
    advanceTo(100);
    first.cancel();
    output.reports[0]!('too late');
    const second = agent.speak('Completed', mp3(200));
    advanceTo(1000);
    expect(second.status).toBe('completed');
    output.reports[1]!('too late as well');
    expect(agent.nextDueTime()).toBeNull();
    agent.speak('Disposed', mp3(500));
    advanceTo(1100);
    agent.dispose();
    output.reports[2]!('after disposal');
    expect(of(events, 'runtime-error')).toHaveLength(0);
  });

  it('replays from the logical offset on resume and stops on pause', () => {
    const output = new TestEncodedOutput();
    const { agent, advanceTo } = setup({ speechAudio: () => output });
    agent.speak('Pause me', mp3(1000));
    advanceTo(250);
    agent.pause();
    advanceTo(900);
    agent.resume();
    advanceTo(1000);
    expect(output.ops).toEqual([{ op: 'stop' }, { op: 'play', offset: 0 }, { op: 'stop' }, { op: 'stop' }, { op: 'play', offset: 250 }]);
  });

  it('reports a synchronous problem, a throwing output, an output without encoded support and a skipped late start once each', () => {
    const outputs: (() => AudioOutput)[] = [
      () => new TestEncodedOutput('sync-problem'), () => new TestEncodedOutput('throws'), () => ({ play() {}, stop() {}, dispose() {} }),
    ];
    for (const create of outputs) {
      const { agent, events, advanceTo } = setup({ speechAudio: create });
      const speak = agent.speak('Silent', mp3(600));
      agent.pause();
      agent.resume();
      advanceTo(1000);
      expect(of(events, 'runtime-error').map((e) => [e.source, e.timeMs])).toEqual([['speech-audio', 0]]);
      expect(speak.endedAtMs).toBe(600);
    }
    // Submitted behind a request and observed only after the speech's end: skipped, with one error at its logical start.
    const output = new TestEncodedOutput();
    const { agent, events, advanceTo } = setup({ speechAudio: () => output });
    agent.play('Bow');
    agent.speak('Late', mp3(100));
    advanceTo(1000);
    expect(of(events, 'runtime-error').map((e) => [e.source, e.timeMs])).toEqual([['speech-audio', 300]]);
    expect(output.ops.filter((o) => o.op === 'play')).toHaveLength(0);
  });

  it('sends nothing and reports nothing for a zero duration', () => {
    const output = new TestEncodedOutput();
    const { agent, events, advanceTo } = setup({ speechAudio: () => output });
    const speak = agent.speak('Nothing', mp3(0));
    advanceTo(0);
    expect(speak.endedAtMs).toBe(0);
    expect(output.ops.filter((o) => o.op === 'play')).toHaveLength(0);
    expect(of(events, 'runtime-error')).toHaveLength(0);
  });
});
