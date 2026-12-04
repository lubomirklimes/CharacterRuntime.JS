import { afterEach, describe, expect, it } from 'vitest';
import { FakeSpeechProvider } from '../../src/index.js';
import { ScriptBindings } from '../../src/script/index.js';
import { Rig, runtimeSource } from './support.js';

// Deterministic delivery of everything asynchronous (CharacterScript.md §9.3, §9.8): platform completions (a speech provider's
// synthesis, request completion Promises), clicks reported from callbacks and stale callbacks are observed only at the processed time of
// an advance, never in Promise resolution order; agent Pause by the host (RT §2) is not debugger suspension.

const rigs: Rig[] = [];
const newRig = () => {
  const rig = new Rig();
  rigs.push(rig);
  return rig;
};
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
});

const OUT = 'Event Out(ByVal S As String)\n';
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('asynchronous platform completions', () => {
  async function slowSpeech(extraAdvances: number): Promise<string[]> {
    const rig = newRig();
    let release!: () => void;
    const latency = new Promise<void>((r) => (release = r));
    const agent = rig.agent('a', { speech: new FakeSpeechProvider({ latency }), speechEnabled: true, balloonEnabled: false });
    const instance = rig.create(OUT + 'Dim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\n    A.Speak "Hello there"\n    RaiseEvent Out("spoken")\nEnd Sub\n',
      new ScriptBindings().bindCharacter('a', agent));
    rig.run(instance);
    const lines: string[] = [];
    const record = (events: readonly { type: string; timeMs: number }[]) => {
      for (const e of events) if (e.type === 'speech-started' || e.type === 'speech-ended') lines.push(`${e.type} @${e.timeMs}`);
    };
    record(rig.advance(1000).runtimeEvents);
    expect(lines).toEqual([]); // the synthesis has not finished: nothing to wait for but the target
    release();
    await flush();
    // advances to the same time take input, but do not move the runtime
    for (let i = 0; i < extraAdvances; i++) record(rig.advance(1000).runtimeEvents);
    record(rig.advance(10_000).runtimeEvents);
    return [...lines, ...rig.raised];
  }

  it('observes an asynchronous speech synthesis at the processed time of the next advance', async () => {
    const once = await slowSpeech(0);
    expect(once[0]).toBe('speech-started @1000');
    expect(once.at(-1)).toMatch(/^Out spoken @\d+$/);
    // the result does not depend on how many advances to the same time the host makes
    expect(await slowSpeech(3)).toEqual(once);
  });

  it('never resumes a statement from a request completion Promise', async () => {
    const rig = newRig();
    const agent = rig.agent();
    const instance = rig.create(OUT + 'Dim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\n    A.Play "Greet"\n    RaiseEvent Out("played")\nEnd Sub\n',
      new ScriptBindings().bindCharacter('a', agent));
    rig.run(instance);
    rig.advance(100);
    const request = rig.host.liveRequests[0]!.request;
    let resolved = false;
    void request.completion.then(() => (resolved = true));
    // the application drives nothing; the request is still running at T = 100
    await flush();
    expect(resolved).toBe(false);
    rig.advance(300);
    expect(rig.raised).toEqual(['Out played @300']); // resumed inside the advance, before the Promise continuation runs
    expect(resolved).toBe(false);
    await flush();
    expect(resolved).toBe(true);
  });

  it('stamps a click reported from a Promise continuation with the T of the next advance', async () => {
    const results: string[][] = [];
    for (const split of [[50, 50], [50, 120]]) {
      const rig = newRig();
      const agent = rig.agent();
      const instance = rig.create(OUT + 'Dim WithEvents A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\nEnd Sub\nPrivate Sub A_Click()\n    RaiseEvent Out("click")\nEnd Sub\n',
        new ScriptBindings().bindCharacter('a', agent));
      rig.run(instance);
      rig.advance(split[0]!);
      void Promise.resolve().then(() => instance.reportClick(agent));
      await flush();
      rig.advance(split[1]!);
      results.push([...rig.raised]);
    }
    expect(results).toEqual([['Out click @50'], ['Out click @50']]);
  });
});

describe('stale host callbacks', () => {
  it('ignores a click on a character the script has unloaded', () => {
    const rig = newRig();
    let loaded: import('../../src/index.js').CharacterAgent | null = null;
    rig.host.onCharacterLoaded = (e) => (loaded = e.agent);
    const instance = rig.create(OUT + `Dim WithEvents G As Character
Public Sub Main()
    Set G = LoadCharacter("guide")
    Sleep 10
    Unload G
    Set G = LoadCharacter("guide")
    Sleep 1000
End Sub
Private Sub G_Click()
    RaiseEvent Out("click")
End Sub
`, new ScriptBindings({ resolver: { characters: () => runtimeSource() } }));
    const execution = rig.run(instance);
    rig.advance(5);
    const first = loaded!;
    rig.advance(20);
    expect(loaded).not.toBe(first);
    instance.reportClick(first); // the unloaded agent: no handle of this instance any more
    rig.advance(30);
    expect(rig.raised).toEqual([]);
    expect(execution.state).toBe('running');
  });

  it('ignores a click for an instance disposed before the click is taken', () => {
    const rig = newRig();
    const agent = rig.agent();
    const instance = rig.create(OUT + 'Dim WithEvents A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\nEnd Sub\nPrivate Sub A_Click()\n    RaiseEvent Out("click")\nEnd Sub\n',
      new ScriptBindings().bindCharacter('a', agent));
    rig.run(instance);
    rig.advance(0);
    instance.reportClick(agent);
    instance.dispose();
    expect(rig.advance(10).reachedTarget).toBe(true);
    expect(rig.raised).toEqual([]);
    expect(rig.of('script-event-queued')).toEqual([]);
  });
});

describe('agent pause is not debugger suspension', () => {
  it('lets T move while a paused agent holds the awaited request', () => {
    const rig = newRig();
    const agent = rig.agent();
    const instance = rig.create(OUT + 'Dim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\n    A.Play "Greet"\n    RaiseEvent Out("done")\nEnd Sub\n',
      new ScriptBindings().bindCharacter('a', agent));
    const execution = rig.run(instance);
    rig.advance(100);
    agent.pause();
    const result = rig.advance(5000);
    // a paused agent's requests do not progress and NextDueTime ignores it: the script waits, T reaches the target
    expect(result.reachedTarget).toBe(true);
    expect(rig.host.isSuspended).toBe(false);
    expect(execution.state).toBe('running');
    expect(rig.raised).toEqual([]);
    agent.resume();
    rig.advance(6000);
    expect(rig.raised).toEqual(['Out done @5200']); // the remaining 200 ms of Greet after the resume
    expect(execution.state).toBe('completed');
  });
});
