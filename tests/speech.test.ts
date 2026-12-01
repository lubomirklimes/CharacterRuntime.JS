import { describe, expect, it } from 'vitest';
import {
  AgentHost, CharacterSource, ManualClock, type AgentEvent, type AgentOptions, type SpeechAudio, type SpeechProvider, type SpeechSynthesisRequest,
} from '../src/index.js';
import { buildAcs, solid } from './helpers/acs-builder.js';

// Speech-provider failures (Runtime.md §16.1): a faulted or cancelled synthesis is a provider failure. The speech is presented
// without audio, paced by reading time with approximate lip-sync, a `speech` runtime error is raised, and the request still completes.
// The contract allows a provider to complete synchronously or asynchronously, so a provider that throws at once is the same failure.

const character = buildAcs({
  images: [solid(2, 2, 1), solid(2, 2, 2)],
  animations: [
    { name: 'Bow', frames: [{ ms: 200, layers: [[0, 0, 0]] }] },
    { name: 'Talk', frames: [{ ms: 100, layers: [[1, 0, 0]], mouths: [[0, 0, 0, 0, 0], [2, 0, 1, 0, 0], [4, 0, 1, 0, 0], [6, 0, 1, 0, 0], [5, 0, 1, 0, 0], [3, 0, 1, 0, 0], [1, 0, 1, 0, 0]] }] },
  ],
});

class TestProvider implements SpeechProvider {
  readonly name = 'Test';
  readonly signals: AbortSignal[] = [];
  constructor(private readonly behave: (request: SpeechSynthesisRequest) => SpeechAudio | PromiseLike<SpeechAudio>) {}
  getVoices() {
    return [{ id: 'test', name: 'Test voice', language: 'en-US', gender: 'female' as const, provider: 'Test' }];
  }
  synthesize(request: SpeechSynthesisRequest, signal: AbortSignal) {
    this.signals.push(signal);
    return this.behave(request);
  }
}

function setup(speech: SpeechProvider, options: Omit<AgentOptions, 'clock'> = {}) {
  const clock = new ManualClock();
  const host = new AgentHost(clock);
  const agent = host.create(CharacterSource.fromBytes(character), { visibility: 'visible', idle: false, speech, speechEnabled: true, balloonEnabled: true, ...options });
  agent.play('Talk'); // a frame with every mouth shape: Speak plays no animation and the mouth overlays are presented
  const events: AgentEvent[] = [];
  const run = (ms: number) => { for (let t = 0; t < ms; t += 10) { clock.advance(10); events.push(...host.advance()); } };
  run(100);
  events.length = 0;
  return { clock, host, agent, events, run };
}

const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T) => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

function expectPacedFailure(events: AgentEvent[], speakId: number, failedAt: number, startedAt: number) {
  const error = of(events, 'runtime-error');
  expect(error).toHaveLength(1);
  expect(error[0]).toMatchObject({ source: 'speech', timeMs: failedAt });
  const started = of(events, 'speech-started')[0]!;
  expect(started).toMatchObject({ requestId: speakId, lipSync: 'approximate', voice: null });
  expect(started.note).toMatch(/Speech synthesis failed/);
  expect(started.timeMs).toBe(startedAt);
  // Events are in logical time order; at equal times the failure precedes the speech it causes.
  if (failedAt === startedAt) expect(events.indexOf(error[0]!)).toBeLessThan(events.indexOf(started));
  expect(of(events, 'request-failed')).toHaveLength(0);
  expect(of(events, 'request-completed').map((e) => e.requestId)).toContain(speakId);
}

describe('speech provider failures', () => {
  it('treats a provider that throws immediately as a failed synthesis and still completes the request', () => {
    const { agent, events, run } = setup(new TestProvider(() => { throw new Error('engine unavailable'); }));
    const speak = agent.speak('Hello there');
    const next = agent.play('Bow');
    run(4000);
    expect(speak.status).toBe('completed');
    expect(speak.speechHasAudio).toBe(false);
    expectPacedFailure(events, speak.id, 100, 100);
    expect(next.startedAtMs).toBe(speak.endedAtMs);
    expect(next.status).toBe('completed');
  });

  it('treats an asynchronous rejection the same way, reported when the result is observed', async () => {
    let reject!: (e: Error) => void;
    const { agent, events, run } = setup(new TestProvider(() => new Promise<SpeechAudio>((_, r) => (reject = r))));
    const speak = agent.speak('Hello there');
    const next = agent.play('Bow');
    run(50);
    expect(of(events, 'speech-started')).toHaveLength(0);
    reject(new Error('engine crashed'));
    await new Promise((r) => setTimeout(r, 0));
    run(4000);
    expect(speak.status).toBe('completed');
    // The failure is observed at the first advance after the rejection (160); the speech starts no earlier than the time already
    // processed (150), so the clock is never delayed by the provider.
    expectPacedFailure(events, speak.id, 160, 150);
    expect(next.startedAtMs).toBe(speak.endedAtMs);
  });

  it('cancels pending synthesis with the request and ignores its late result', async () => {
    let resolve!: (audio: SpeechAudio) => void;
    const provider = new TestProvider(() => new Promise<SpeechAudio>((r) => (resolve = r)));
    const { agent, events, run } = setup(provider);
    const speak = agent.speak('Never presented');
    const next = agent.play('Bow');
    run(50);
    expect(speak.cancel()).toBe(true);
    expect(provider.signals[0]!.aborted).toBe(true);
    resolve({ audio: null, durationMs: 500, words: [], visemes: [], phonemes: [], voice: null });
    await new Promise((r) => setTimeout(r, 0));
    run(1000);
    expect([speak.status, speak.reason]).toEqual(['cancelled', 'cancelled-by-caller']);
    expect(of(events, 'speech-started')).toHaveLength(0);
    expect(of(events, 'runtime-error')).toHaveLength(0);
    expect(of(events, 'balloon')).toHaveLength(0);
    expect(next.startedAtMs).toBe(150);
    expect(next.status).toBe('completed');
  });

  it('closes the mouth and the balloon when a failed speech ends or is cancelled', () => {
    const failing = () => { throw new Error('engine unavailable'); };
    const completed = setup(new TestProvider(failing));
    const speak = completed.agent.speak('Hello there friend');
    completed.run(1000);
    expect(completed.agent.currentFrame.mouth).not.toBeNull(); // approximate lip-sync on the shown frame
    completed.run(5000);
    expect(speak.status).toBe('completed');
    expect(of(completed.events, 'mouth').at(-1)).toMatchObject({ shape: null });
    expect(of(completed.events, 'balloon').at(-1)!.balloon.visible).toBe(false);
    expect(completed.agent.currentFrame.mouth).toBeNull();

    const cancelled = setup(new TestProvider(failing));
    const stopped = cancelled.agent.speak('Hello there friend');
    cancelled.run(700);
    stopped.cancel();
    cancelled.run(20);
    expect(of(cancelled.events, 'speech-ended').at(-1)).toMatchObject({ completed: false });
    expect(of(cancelled.events, 'mouth').at(-1)).toMatchObject({ shape: null });
    expect(cancelled.agent.balloon.visible).toBe(false);
    expect(cancelled.agent.currentFrame.mouth).toBeNull();
  });

  it('reports an invalid provider result as a failure', () => {
    const { agent, events, run } = setup(new TestProvider(() => ({ audio: null, durationMs: Number.NaN, words: [], visemes: [], phonemes: [], voice: null })));
    const speak = agent.speak('Odd');
    run(3000);
    expect(speak.status).toBe('completed');
    expect(of(events, 'runtime-error')[0]).toMatchObject({ source: 'speech' });
  });
});

describe('session speech settings', () => {
  it('applies a changed speaking rate to speech synthesized afterwards', () => {
    const rates: number[] = [];
    const provider = new TestProvider((request) => {
      rates.push(request.ratePercent);
      return { audio: null, durationMs: 500, words: [], visemes: [], phonemes: [], voice: request.voice };
    });
    const { agent, run } = setup(provider, { speechRatePercent: 120 });
    expect(agent.speechRatePercent).toBe(120);
    agent.speak('One');
    run(1000);
    agent.speechRatePercent = 60;
    agent.speak('Two');
    run(1000);
    expect(rates).toEqual([120, 60]);
    expect(() => (agent.speechRatePercent = 0)).toThrow(/speech rate/);
    expect(() => (agent.speechRatePercent = Number.NaN)).toThrow(/speech rate/);
    expect(agent.speechRatePercent).toBe(60);
  });
});
