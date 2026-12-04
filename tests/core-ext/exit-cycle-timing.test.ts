import { describe, expect, it } from 'vitest';
import { AgentHost, CharacterSource, ManualClock, type AgentEvent, type RandomSource } from '../../src/index.js';
import { buildAcs, solid } from '../helpers/acs-builder.js';

// The refused transition that ends an exit path (exit-cycle, Runtime.md §6, §19) and an invalid branch sample (random-sample, §4.2)
// happen when the frame is left: at its end, however the host's ticks fall (§2).

const character = buildAcs({
  images: [solid(2, 2, 1), solid(2, 2, 2)],
  animations: [
    { name: 'B', frames: [{ ms: 100, layers: [[0, 0, 0]] }] },
    // Stopped in frame 0: the exit path 1 → 2 → 1 repeats frame 1 at once.
    { name: 'Cycle', frames: [{ ms: 1000, layers: [[0, 0, 0]], exit: 1 }, { ms: 10, layers: [[1, 0, 0]], exit: 2 }, { ms: 10, layers: [[0, 0, 0]], exit: 1 }] },
    // Stopped in frame 0: frame 1 branches to itself (a draw every time) until the 256 exit transitions are used up.
    { name: 'Loop', frames: [{ ms: 1000, layers: [[0, 0, 0]], exit: 1 }, { ms: 10, layers: [[1, 0, 0]], exit: -2, branches: [[1, 100]] }, { ms: 10, layers: [[0, 0, 0]] }] },
    { name: 'Draw', frames: [{ ms: 10, layers: [[0, 0, 0]] }, { ms: 10, layers: [[1, 0, 0]], branches: [[0, 50]] }] },
  ],
});

const fixed = (sample: number): RandomSource => ({ nextPercent: () => sample, nextInt: () => 0 });

/** Advances to `end` in steps of `step` ms, or (step 0) only at the reported due times. */
function drive(sample: number, step: number, end: number, start: (agent: ReturnType<AgentHost['create']>, advanceTo: (t: number) => void) => void) {
  const clock = new ManualClock(0);
  const host = new AgentHost(clock);
  const agent = host.create(CharacterSource.fromBytes(character), { visibility: 'visible', idle: false, balloonEnabled: false, random: fixed(sample) });
  const events: AgentEvent[] = [];
  const advanceTo = (t: number) => {
    clock.set(t);
    events.push(...host.advance());
  };
  start(agent, advanceTo);
  for (let i = 0; i < 100_000 && clock.nowMs < end; i++) {
    const t = Math.min(end, step > 0 ? clock.nowMs + step : Math.max(clock.nowMs, host.nextDueTime() ?? end));
    advanceTo(t);
  }
  return { agent, events };
}

describe('exit-cycle and random-sample timing', () => {
  const cases: [string, number][] = [];
  for (const step of [0, 1, 5, 10, 20, 3000]) cases.push(['Cycle', step]);
  for (const step of [0, 1, 10, 2560, 2570, 3000]) cases.push(['Loop', step]);
  it.each(cases)('ends the exit path of %s at the end of the frame being left (step %d ms)', (name, step) => {
    let next = null as ReturnType<ReturnType<AgentHost['create']>['play']> | null;
    const { events } = drive(0, step, 3000, (agent, advanceTo) => {
      const first = agent.play(name);
      advanceTo(50);
      expect(first.cancel()).toBe(true);
      next = agent.play('B');
    });
    const end = name === 'Loop' ? 50 + 257 * 10 : 70;
    expect(events.filter((e) => e.type === 'runtime-error').map((e) => [e.timeMs, e.type === 'runtime-error' ? e.source : ''])).toEqual([[end, 'exit-cycle']]);
    expect(events.filter((e) => e.type === 'frame' && e.animation === 0).map((e) => e.timeMs)).toEqual([end]);
    expect([next!.status, next!.endedAtMs]).toEqual(['completed', end + 100]);
  });

  it.each([0, 1, 5, 10, 20, 100])('fails a request on an invalid branch sample at the end of the frame being left (step %d ms)', (step) => {
    let request = null as ReturnType<ReturnType<AgentHost['create']>['play']> | null;
    drive(100, step, 100, (agent) => {
      request = agent.play('Draw');
    });
    expect([request!.status, request!.failureCode, request!.endedAtMs]).toEqual(['failed', 'random-sample', 20]);
  });
});
