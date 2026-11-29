import { describe, expect, it } from 'vitest';
import {
  AgentHost, CharacterSource, FakeSpeechProvider, ManualClock, ScriptedRandom, type AgentEvent, type AgentOptions, type AudioOutput, type CharacterAgent,
  type WaveAudio,
} from '../src/index.js';
import { buildAcs, pcm16Sound, solid, type CharacterSpec } from './helpers/acs-builder.js';

const images = [solid(2, 2, 1), solid(2, 2, 2), solid(2, 2, 3)];

const character: CharacterSpec = {
  images,
  sounds: [pcm16Sound(250)],
  animations: [
    { name: 'Wave', frames: [{ ms: 100, layers: [[0, 0, 0]] }, { ms: 100, layers: [[1, 0, 0]] }, { ms: 100, layers: [[2, 0, 0]] }] },
    { name: 'Bow', frames: [{ ms: 200, layers: [[1, 0, 0]] }] },
    { name: 'Loop', frames: [{ ms: 100, layers: [[0, 0, 0]], exit: 2 }, { ms: 100, layers: [[1, 0, 0]], branches: [[0, 100]] }, { ms: 50, layers: [[2, 0, 0]] }] },
    { name: 'Branchy', frames: [{ ms: 100, layers: [[0, 0, 0]], branches: [[2, 50]] }, { ms: 100, layers: [[1, 0, 0]] }, { ms: 100, layers: [[2, 0, 0]] }] },
    { name: 'GreetReturn', frames: [{ ms: 100, layers: [[2, 0, 0]] }] },
    { name: 'Greet', returnType: 0, returnName: 'GreetReturn', frames: [{ ms: 100, layers: [[0, 0, 0]] }] },
    { name: 'Beep', frames: [{ ms: 100, layers: [[0, 0, 0]], sound: 0 }] },
    { name: 'Idle1', frames: [{ ms: 300, layers: [[1, 0, 0]] }] },
    { name: 'Walk', frames: [{ ms: 100, layers: [[0, 0, 0]] }, { ms: 100, layers: [[1, 0, 0]], branches: [[0, 100]] }] },
    { name: 'Talk', frames: [{ ms: 100, layers: [[0, 0, 0]] }] },
    { name: 'Appear', frames: [{ ms: 100, layers: [[2, 0, 0]] }] },
    { name: 'Vanish', frames: [{ ms: 100, layers: [[1, 0, 0]] }] },
  ],
  states: {
    Greeting: ['Wave', 'Bow', 'Missing'], IdlingLevel1: ['Idle1'], IdlingLevel2: ['Bow'], MovingLeft: ['Walk'], Speaking: ['Talk'],
    Showing: ['Appear'], Hiding: ['Vanish'],
  },
};

function setup(options: Omit<AgentOptions, 'clock'> = {}, spec: CharacterSpec = character) {
  const clock = new ManualClock();
  const host = new AgentHost(clock);
  const source = CharacterSource.fromBytes(buildAcs(spec));
  const agent = host.create(source, { visibility: 'visible', idle: false, ...options });
  const events: AgentEvent[] = [];
  const run = (ms: number, step = 10) => { for (let t = 0; t < ms; t += step) { clock.advance(Math.min(step, ms - t)); events.push(...host.advance()); } };
  return { clock, host, source, agent, events, run };
}

const types = (events: readonly AgentEvent[], agent?: CharacterAgent) => events.filter((e) => !agent || e.agentId === agent.id).map((e) => e.type);

describe('request lifecycle', () => {
  it('queues, starts and completes a request with frame events at logical times', async () => {
    const { agent, events, run } = setup();
    const request = agent.play('wave');
    expect(request.status).toBe('running');
    run(400);
    expect(request.status).toBe('completed');
    expect(request.startedAtMs).toBe(0);
    expect(request.endedAtMs).toBe(300);
    expect(types(events).slice(0, 4)).toEqual(['request-queued', 'request-started', 'animation-started', 'frame']);
    expect(events.filter((e) => e.type === 'frame').map((e) => e.timeMs)).toEqual([0, 100, 200]);
    await expect(request.completion).resolves.toMatchObject({ status: 'completed', reason: 'completed' });
    await expect(request.started).resolves.toBe(true);
  });

  it('runs requests of every kind through one FIFO queue', () => {
    const { agent, run } = setup();
    const a = agent.play('Wave'), b = agent.think('Hello there'), c = agent.play('Bow');
    expect(agent.queuedRequests).toEqual([b, c]);
    run(5000);
    expect([a, b, c].map((r) => r.status)).toEqual(['completed', 'completed', 'completed']);
    expect(b.startedAtMs).toBe(a.endedAtMs);
    expect(c.startedAtMs).toBe(b.endedAtMs);
  });

  it('fails unknown animations at submission without queuing them', () => {
    const { agent, events, run } = setup();
    const r = agent.play('Nope');
    run(10);
    expect(r.status).toBe('failed');
    expect(r.failureCode).toBe('unknown-animation');
    expect(r.startedAtMs).toBeNull();
    expect(types(events)).toEqual(['request-failed']);
  });

  it('cancels a queued request and gracefully stops the running one', () => {
    const { agent, run } = setup();
    const a = agent.play('Wave'), b = agent.play('Bow');
    expect(b.cancel()).toBe(true);
    expect(b.cancel()).toBe(false);
    run(150);
    expect(a.cancel()).toBe(true);
    expect([a.status, a.reason, b.status, b.reason]).toEqual(['cancelled', 'cancelled-by-caller', 'cancelled', 'cancelled-by-caller']);
    expect(agent.currentFrame.frame).toBe(1); // the frame it showed stays
  });

  it('interrupts the running request and the queue and leaves through the exit path', () => {
    const { agent, events, run } = setup();
    const loop = agent.play('Loop'), queued = agent.play('Wave');
    run(50);
    const bow = agent.play('Bow', { interrupt: true });
    run(500);
    expect([loop.reason, queued.reason]).toEqual(['interrupted', 'interrupted']);
    const causes = events.filter((e) => e.type === 'animation-started' && e.requestId === bow.id).map((e) => (e as { cause: string }).cause);
    expect(causes).toEqual(['interrupt-exit', 'animation']);
    expect(bow.status).toBe('completed');
  });

  it('stops all but visibility transitions by default', () => {
    const { agent } = setup({ visibility: 'hidden' });
    const show = agent.show(), wave = agent.play('Wave');
    expect(agent.stopAll()).toBe(1);
    expect(show.status).toBe('running');
    expect(wave.reason).toBe('stopped');
    expect(agent.stopAll('all')).toBe(1);
    expect(show.reason).toBe('stopped');
  });

  it('cancels a request when its abort signal aborts', async () => {
    const { agent, run } = setup();
    const controller = new AbortController();
    const r = agent.play('Loop').cancelOn(controller.signal);
    run(50);
    controller.abort();
    await expect(r.completion).resolves.toMatchObject({ status: 'cancelled', reason: 'cancelled-by-caller' });
  });

  it('limits the queue to 32 requests', () => {
    const { agent } = setup();
    const requests = Array.from({ length: 34 }, () => agent.play('Bow'));
    expect(requests[32]!.status).toBe('queued');
    expect(requests[33]!.failureCode).toBe('queue-limit');
  });

  it('resets immediately without an exit path', () => {
    const { agent, run } = setup();
    agent.play('Loop');
    run(50);
    agent.reset();
    expect(agent.activeRequest).toBeNull();
    expect(agent.currentFrame.animation).toBe(-1);
  });
});

describe('branching, exit paths and returns', () => {
  it('takes a branch when the sample falls into its interval', () => {
    const { agent, events, run } = setup({ random: new ScriptedRandom([10]) });
    agent.play('Branchy');
    run(400);
    expect(events.filter((e) => e.type === 'frame').map((e) => (e as { frame: number }).frame)).toEqual([0, 2]);
  });

  it('continues sequentially when the sample is outside every interval', () => {
    const { agent, events, run } = setup({ random: new ScriptedRandom([60]) });
    agent.play('Branchy');
    run(400);
    expect(events.filter((e) => e.type === 'frame').map((e) => (e as { frame: number }).frame)).toEqual([0, 1, 2]);
  });

  it('plays the named return inside the next animation request', () => {
    const { agent, events, run } = setup();
    agent.play('Greet');
    run(200);
    const next = agent.play('Bow');
    run(400);
    const started = events.filter((e) => e.type === 'animation-started' && e.requestId === next.id);
    expect(started.map((e) => (e as { cause: string; animationName: string }).animationName)).toEqual(['GreetReturn', 'Bow']);
  });

  it('draws the same events for the same seed and different events for another seed', () => {
    const trace = (seed: number) => {
      const { agent, events, run } = setup({ seed });
      for (let i = 0; i < 5; i++) agent.play('Branchy');
      run(3000);
      return events.filter((e) => e.type === 'frame').map((e) => `${e.timeMs}:${(e as { frame: number }).frame}`).join(' ');
    };
    expect(trace(7)).toBe(trace(7));
    expect(new Set([trace(1), trace(2), trace(3), trace(4)]).size).toBeGreaterThan(1);
  });
});

describe('timing', () => {
  it('produces the same events whatever the host tick size', () => {
    const trace = (step: number) => {
      const { agent, events, run } = setup({ seed: 3 });
      agent.play('Wave');
      agent.play('Branchy');
      agent.think('A few words to pace');
      agent.play('Greet');
      agent.play('Bow');
      run(6000, step);
      return JSON.stringify(events.map(({ agentId: _a, ...e }) => e));
    };
    const fine = trace(10);
    expect(trace(70)).toBe(fine);
    expect(trace(1000)).toBe(fine);
  });

  it('pauses logical time and resumes it shifted', () => {
    const { agent, run } = setup();
    const r = agent.play('Wave');
    run(150);
    agent.pause();
    run(1000);
    expect(r.status).toBe('running');
    agent.resume();
    run(400);
    expect(r.endedAtMs).toBe(1300);
  });

  it('extends completion by the sound effect and selects the cue once', () => {
    const played: { offset: number; duration: number }[] = [];
    const output: AudioOutput = { play: (clip: WaveAudio, offset: number) => played.push({ offset, duration: clip.durationMs }), stop() {}, dispose() {} };
    const { agent, events, run } = setup({ audio: () => output });
    const r = agent.play('Beep');
    run(500);
    expect(r.endedAtMs).toBe(250);
    expect(played).toEqual([{ offset: 10, duration: 250 }]); // sent at the first advance, 10 ms after the frame began
    expect(types(events)).toContain('sound-cue');
    const silent = setup({ soundEffects: false });
    const s = silent.agent.play('Beep');
    silent.run(500);
    expect(s.endedAtMs).toBe(100);
  });
});

describe('states, visibility, idle and movement', () => {
  it('chooses among the usable animations of a state with the agent random stream', () => {
    const { agent, events, run } = setup({ random: new ScriptedRandom([75]) });
    agent.playState('greeting');
    run(400);
    expect(events.find((e) => e.type === 'animation-started')).toMatchObject({ animationName: 'Bow' });
    expect(events.find((e) => e.type === 'state-requested')).toMatchObject({ state: 'Greeting' });
  });

  it('fails unknown and unusable states at submission', () => {
    const { agent } = setup();
    expect(agent.playState('Nope').failureCode).toBe('unknown-state');
    const empty = setup({}, { ...character, states: { Empty: ['Missing'] } });
    expect(empty.agent.playState('Empty').failureCode).toBe('state-unusable');
  });

  it('shows and hides through the Showing and Hiding animations', () => {
    const { agent, events, run } = setup({ visibility: 'hidden' });
    agent.show();
    run(300);
    agent.hide();
    run(300);
    expect(events.filter((e) => e.type === 'visibility').map((e) => (e as { visibility: string }).visibility)).toEqual(['showing', 'visible', 'hiding', 'hidden']);
    expect(agent.currentFrame.hasImage).toBe(false);
  });

  it('starts idling after the first delay and progresses through the levels', () => {
    const { agent, events, run } = setup({ idle: { firstDelayMs: 1000, intervalMs: 500, playsBeforeNextLevel: 2 } });
    run(1000 + 300 + 500 + 300 + 500 + 300);
    const idle = events.filter((e) => e.type === 'request-started' && e.kind === 'idle');
    expect(idle.map((e) => e.timeMs)).toEqual([1000, 1800, 2600]);
    expect(events.find((e) => e.type === 'idle-level')).toMatchObject({ level: 2 });
    expect(agent.idleLevel).toBe(2);
  });

  it('lets any request preempt an idle animation', () => {
    const { agent, run } = setup({ idle: { firstDelayMs: 100 } });
    run(150);
    const idle = agent.activeRequest!;
    expect(idle.kind).toBe('idle');
    agent.play('Bow');
    expect(idle.reason).toBe('interrupted');
  });

  it('moves linearly over the logical clock with the directional state', () => {
    const { agent, events, run } = setup({ position: { x: 0, y: 0 } });
    const move = agent.moveTo(400, 0);
    run(500);
    expect(agent.position).toEqual({ x: 200, y: 0 });
    run(600);
    expect(move.status).toBe('completed');
    expect(agent.position).toEqual({ x: 400, y: 0 });
    expect(events.find((e) => e.type === 'move-started')).toMatchObject({ durationMs: 1000 });
    expect(events.find((e) => e.type === 'animation-started')).toMatchObject({ animationName: 'Walk' });
  });
});

describe('speech and balloons', () => {
  it('speaks with a provider: words, mouth cues, balloon and completion', () => {
    const { agent, events, run } = setup({ speech: new FakeSpeechProvider(), speechEnabled: true, balloonEnabled: true });
    const r = agent.speak('Hello world');
    run(3000);
    expect(r.status).toBe('completed');
    const started = events.find((e) => e.type === 'speech-started');
    expect(started).toMatchObject({ voice: 'Fake English', lipSync: 'provider-visemes', durationMs: 660 });
    expect(events.filter((e) => e.type === 'speech-word')).toHaveLength(2);
    expect(events.some((e) => e.type === 'mouth')).toBe(true);
    const balloons = events.filter((e) => e.type === 'balloon').map((e) => (e as { balloon: { visible: boolean } }).balloon.visible);
    expect(balloons[0]).toBe(true);
    expect(balloons.at(-1)).toBe(false); // auto-hidden after 1,500 ms
  });

  it('reports a silent speech that the host did not choose as a runtime error', () => {
    const { agent, events, run } = setup();
    agent.speak('No provider');
    run(2000);
    expect(events.find((e) => e.type === 'runtime-error')).toMatchObject({ source: 'speech-audio' });
    expect(events.find((e) => e.type === 'speech-started')).toMatchObject({ lipSync: 'approximate' });
  });

  it('falls back to pacing when the provider fails', () => {
    const { agent, events, run } = setup({ speech: new FakeSpeechProvider({ failure: 'engine down' }), speechEnabled: true });
    const r = agent.speak('Hello');
    run(2000);
    expect(r.status).toBe('completed');
    expect(events.find((e) => e.type === 'runtime-error')).toMatchObject({ source: 'speech' });
  });

  it('waits for asynchronous synthesis without delaying the clock', async () => {
    let release!: () => void;
    const latency = new Promise<void>((resolve) => (release = resolve));
    const { agent, events, run } = setup({ speech: new FakeSpeechProvider({ latency }), speechEnabled: true });
    const r = agent.speak('Later');
    run(100);
    expect(events.some((e) => e.type === 'speech-started')).toBe(false);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    run(2000);
    expect(r.status).toBe('completed');
    expect(events.find((e) => e.type === 'speech-started')!.timeMs).toBe(100);
  });

  it('wraps balloon text by text elements and scrolls the visible window', () => {
    const { agent, events, run } = setup({ balloonEnabled: true });
    agent.think('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen');
    run(100);
    const first = events.find((e) => e.type === 'balloon') as { balloon: { lines: readonly string[]; visibleLines: readonly string[] } };
    expect(first.balloon.lines.length).toBeGreaterThan(2);
    expect(first.balloon.visibleLines).toHaveLength(2);
    expect(first.balloon.lines.every((l) => l.length <= 32)).toBe(true);
  });

  it('refuses text over 4,096 code units as misuse', () => {
    const { agent } = setup();
    expect(() => agent.speak('x'.repeat(4097))).toThrow();
    expect(agent.queuedRequests).toHaveLength(0);
  });

  it('uses the Speaking state when the shown frame has no mouth overlays', () => {
    const { agent, events, run } = setup();
    agent.play('Bow');
    run(300);
    agent.speak('Hi');
    run(3000);
    expect(events.filter((e) => e.type === 'animation-started').map((e) => (e as { animationName: string }).animationName)).toContain('Talk');
  });
});

describe('multiple agents and resources', () => {
  it('keeps agents independent and lets one wait for another', () => {
    const clock = new ManualClock();
    const host = new AgentHost(clock);
    const source = CharacterSource.fromBytes(buildAcs(character));
    const a = host.create(source, { visibility: 'visible', idle: false });
    const b = host.create(source, { visibility: 'visible', idle: false });
    const wave = a.play('Wave');
    const wait = b.wait(wave);
    const bow = b.play('Bow');
    for (let t = 0; t < 1000; t += 10) { clock.advance(10); host.advance(); }
    expect(wait.endedAtMs).toBe(300);
    expect(bow.startedAtMs).toBe(300);
    expect(a.resources).not.toBe(b.resources);
    host.unload(a);
    expect(a.isDisposed).toBe(true);
  });

  it('releases waits when the other agent is unloaded', () => {
    const clock = new ManualClock();
    const host = new AgentHost(clock);
    const source = CharacterSource.fromBytes(buildAcs(character));
    const a = host.create(source, { visibility: 'visible', idle: false });
    const b = host.create(source, { visibility: 'visible', idle: false });
    const loop = a.play('Loop');
    const wait = b.wait(loop);
    clock.advance(100);
    host.advance();
    host.unload(a);
    expect(loop.reason).toBe('disposed');
    clock.advance(10);
    host.advance();
    expect(wait.status).toBe('completed');
  });

  it('decodes nothing when an agent is created and only what a request needs', () => {
    const { agent, source } = setup();
    expect(agent.resources.statistics.imageDecodes).toBe(0);
    agent.play('Bow');
    expect(agent.resources.statistics.imageDecodes).toBe(1);
    expect(source.character.imageCount).toBe(3);
  });

  it('shares resources only when asked to', () => {
    const clock = new ManualClock();
    const host = new AgentHost(clock);
    const source = CharacterSource.fromBytes(buildAcs(character));
    const a = host.create(source, {});
    const b = host.create(source, { resources: a.resources });
    expect(b.resources).toBe(a.resources);
    host.unload(b);
    expect(a.resources.statistics.generation).toBe(1); // the owner's caches survive
  });

  it('completes every handle and removes listeners on disposal', async () => {
    const { agent, host } = setup();
    let calls = 0;
    agent.on(() => calls++);
    const r = agent.play('Loop');
    agent.dispose();
    await expect(r.completion).resolves.toMatchObject({ status: 'cancelled', reason: 'disposed' });
    host.advance();
    expect(calls).toBe(0);
    expect(() => agent.play('Bow')).toThrow();
  });
});
