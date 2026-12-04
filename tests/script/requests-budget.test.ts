import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, CharacterAgent } from '../../src/index.js';
import { ScriptLimits } from '../../src/basic/syntax/index.js';
import { ScriptBindings, ScriptHost, ScriptHostMisuseError, type ScriptHostInstance } from '../../src/script/index.js';
import { Rig, runtimeSource } from './support.js';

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
const at = (r: string) => r.substring(0, r.indexOf(' @'));

// Character requests of scripts (CharacterScript.md §8.3, §9.1, §9.6): cancellation of the requests an execution owns only, Stop by the
// host (1020), PlayState preemption (D-17, V-10), script-owned characters (§8.1, §8.2).
describe('script host requests', () => {
  function start(body: string): { rig: Rig; agent: CharacterAgent; instance: ScriptHostInstance } {
    const rig = newRig();
    const agent = rig.agent();
    const instance = rig.create(OUT + 'Dim A As Character\n' + body, new ScriptBindings().bindCharacter('a', agent));
    return { rig, agent, instance };
  }

  it('cancels only the requests an execution owns', async () => {
    const { rig, agent, instance } = start('Public Sub Main()\n    Set A = HostCharacter("a")\n    A.Play "Forever"\nEnd Sub\n');
    const execution = rig.run(instance);
    rig.advance(250);
    const hostRequest = agent.play('Wave'); // the host's own request, queued behind the script's
    expect(execution.cancel()).toBe(true);
    expect(execution.cancel()).toBe(false);
    rig.advance(1000);
    expect(execution.state).toBe('cancelled');
    expect((await execution.completion).state).toBe('cancelled');
    const ended = rig.of('script-request-ended');
    expect(ended.length).toBe(1);
    expect(ended[0]!.status).toBe('cancelled');
    expect(ended[0]!.timeMs).toBe(250);
    expect(hostRequest.status).toBe('completed');
    expect(rig.host.liveRequests).toEqual([]);
  });

  it('raises error 1020 in the script for a Stop by the host', () => {
    const { rig, agent, instance } = start(`Public Sub Main()
    Set A = HostCharacter("a")
    On Error Resume Next
    A.Play "Forever"
    RaiseEvent Out(CStr(Err.Number) & " " & Err.Source)
End Sub
`);
    const execution = rig.run(instance);
    rig.advance(100);
    agent.stopAll();
    rig.advance(200);
    expect(rig.raised).toEqual(['Out 1020 a @100']);
    expect(execution.state).toBe('completed');
  });

  it('lets the next request preempt a PlayState', () => {
    // D-17 / V-10: PlayState completes when its request starts; the next request of the same character preempts it.
    const { rig, instance } = start(`Public Sub Main()
    Set A = HostCharacter("a")
    A.PlayState "GREETINGS"
    RaiseEvent Out("state")
    A.Play "Wave"
    RaiseEvent Out("wave")
End Sub
`);
    rig.run(instance);
    const runtime: AgentEvent[] = [...rig.advance(1000).runtimeEvents];
    expect(rig.raised).toEqual(['Out state @0', 'Out wave @200']);
    const cancelled = runtime.filter((e) => e.type === 'request-cancelled');
    expect(cancelled.length).toBe(1);
    expect(cancelled[0]!.timeMs).toBe(0);
    expect((cancelled[0] as Extract<AgentEvent, { type: 'request-cancelled' }>).reason).toBe('interrupted');
    // The state request's operation completed when it started; the request itself ends preempted.
    expect(rig.of('script-request-ended').map((e) => [e.status, e.timeMs])).toEqual([['cancelled', 0], ['completed', 200]]);
  });

  it('loads script-owned characters hidden and unloads them', () => {
    const rig = newRig();
    const loaded: string[] = [], unloaded: string[] = [];
    rig.host.onCharacterLoaded = (e) => loaded.push(e.id);
    rig.host.onCharacterUnloaded = (e) => unloaded.push(e.id);
    const b = new ScriptBindings({ resolver: { characters: (id) => (id === 'guide' ? runtimeSource() : null) } });
    const instance = rig.create(OUT + `Dim G As Character
Dim H As Character
Public Sub Main()
    Set G = LoadCharacter("guide")
    Set H = LoadCharacter("guide")
    RaiseEvent Out(CStr(G Is H) & " " & CStr(G.Visible) & " " & G.Name)
    G.Show
    Unload G
    On Error Resume Next
    G.Play "Wave"
    RaiseEvent Out(CStr(Err.Number))
    Err.Clear
    Set G = LoadCharacter("robot")
    RaiseEvent Out(CStr(Err.Number))
    Set G = LoadCharacter("guide")
End Sub
`, b);
    const execution = rig.run(instance);
    rig.advance(2000);
    expect(execution.state).toBe('completed');
    // §8.2: Unload sets the variables that refer to the character to Nothing (91); an unknown id is 1031.
    expect(rig.raised.map(at)).toEqual(['Out True False guide', 'Out 91', 'Out 1031']);
    expect(loaded).toEqual(['guide', 'guide']);
    expect(unloaded).toEqual(['guide']);
    expect(rig.agents.agents.length).toBe(1);
    const agent = rig.agents.agents[0]!;
    expect(agent.name).toBe('guide');
    expect(agent.visibility).toBe('hidden');
    expect(agent.position).toEqual({ x: 0, y: 0 });
    instance.dispose();
    expect(unloaded).toEqual(['guide', 'guide']);
    expect(rig.agents.agents).toEqual([]);
  });

  it('applies the host character options to script-owned characters', () => {
    const rig = newRig();
    rig.host.characterOptions = (id) => ({ idle: false, scale: id === 'guide' ? 2 : 1, visibility: 'visible', name: 'ignored' });
    const b = new ScriptBindings({ resolver: { characters: () => runtimeSource() } });
    const instance = rig.create(OUT + 'Dim G As Character\nPublic Sub Main()\n    Set G = LoadCharacter("guide")\n    RaiseEvent Out(G.Name & " " & G.Scale & " " & G.Width & " " & G.Visible & " " & G.IdleEnabled)\nEnd Sub\n', b);
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out guide 2 48 False False @0']);
  });

  it('refuses to unload host-bound characters and keeps them after disposal', () => {
    const { rig, agent, instance } = start('Public Sub Main()\n    Set A = HostCharacter("a")\n    Unload A\nEnd Sub\n');
    const execution = rig.run(instance);
    rig.advance(0);
    expect(execution.error!.number).toBe(5);
    expect(execution.error!.source).toBe('a');
    instance.dispose();
    expect(rig.agents.agents).toEqual([agent]);
  });

  it('maps request failures to the errors of §12.3', () => {
    const { rig, instance } = start(`Public Sub Main()
    Set A = HostCharacter("a")
    On Error Resume Next
    A.Play "NoSuchAnimation"
    RaiseEvent Out(CStr(Err.Number) & " " & Err.Source)
    Err.Clear
    A.PlayState "NoSuchState"
    RaiseEvent Out(CStr(Err.Number))
    Err.Clear
    A.Wait 600001
    RaiseEvent Out(CStr(Err.Number))
    Err.Clear
    A.Speak String(4097, "x")
    RaiseEvent Out(CStr(Err.Number))
    Err.Clear
    A.Scale = 0
    RaiseEvent Out(CStr(Err.Number))
    Err.Clear
    A.MoveTo 1E+308 * 10, 0
    RaiseEvent Out(CStr(Err.Number))
End Sub
`);
    rig.run(instance);
    rig.advance(100);
    expect(rig.raised.map(at)).toEqual(['Out 1001 a', 'Out 1004', 'Out 5', 'Out 5', 'Out 5', 'Out 6']);
  });

  it('uses the timed wait request for Character.Wait (R1), not Sleep', () => {
    const { rig, agent, instance } = start('Public Sub Main()\n    Set A = HostCharacter("a")\n    A.Wait 250\n    RaiseEvent Out("waited")\nEnd Sub\n');
    rig.run(instance);
    const result = rig.advance(1000);
    expect(rig.raised).toEqual(['Out waited @250']);
    const started = result.runtimeEvents.filter((e) => e.type === 'request-started');
    expect(started.map((e) => (e as Extract<AgentEvent, { type: 'request-started' }>).kind)).toEqual(['wait']);
    expect(agent.activeRequest).toBeNull();
  });

  it('continues a branch without error when Stop of the same execution ends its request', () => {
    const { rig, instance } = start(`Public Sub Main()
    Set A = HostCharacter("a")
    Parallel
    Branch
        A.Play "Forever"
        RaiseEvent Out("loop ended " & CStr(Err.Number))
    Branch
        Sleep 300
        A.Stop
    End Parallel
    RaiseEvent Out("joined")
End Sub
`);
    const execution = rig.run(instance);
    rig.advance(1000);
    expect(rig.raised).toEqual(['Out loop ended 0 @300', 'Out joined @300']);
    expect(execution.state).toBe('completed');
  });

  it('reads and writes character properties', () => {
    const { rig, agent, instance } = start(`Public Sub Main()
    Set A = HostCharacter("a")
    A.Left = 10
    A.Top = 20
    A.Scale = 1.5
    A.BalloonEnabled = False
    A.SoundEffectsEnabled = False
    RaiseEvent Out(A.Name & " " & A.Left & " " & A.Top & " " & A.Width & " " & A.Height & " " & A.Visible & " " & A.BalloonEnabled & " " & A.SoundEffectsEnabled & " " & A.SpeechEnabled)
End Sub
`);
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out a 10 20 36 30 True False False False @0']);
    expect(agent.position).toEqual({ x: 10, y: 20 });
    expect(agent.scale).toBe(1.5);
  });
});

// The per-advance budget of CharacterScript.md §9.3 *Partial advance* and §17: a script host setting; running out fails nothing, the
// advance returns with T ≤ target and `reachedTarget` false, and the next advance continues exactly, so the trace never depends on how
// the host splits time into advances.
describe('script host budget', () => {
  const BUSY = `Event Out(ByVal S As String)
Dim A As Character
Public Sub Main()
    Set A = HostCharacter("a")
    Dim i As Long, j As Long, s As String
    For i = 1 To 40
        s = s & CStr(i)
    Next
    Parallel
    Branch
        A.Play "Greet"
        RaiseEvent Out("played " & Len(s))
    Branch
        For j = 1 To 30
            Sleep 7
        Next
        RaiseEvent Out("slept")
    End Parallel
    A.Wait 0
    A.Wait 0
    RaiseEvent Out("end")
End Sub
`;
  const SPINNER = `Event Out(ByVal S As String)
Public Sub Main()
    Dim n As Long
    Do While n < 300
        n = n + 1
        If n Mod 20 = 0 Then RaiseEvent Out("tick " & n)
        If n Mod 50 = 0 Then Sleep 3
        If n Mod 70 = 0 Then DoEvents
    Loop
End Sub
`;

  function trace(budget: number | null, targets: readonly number[], requestEventsOnly = false, partial?: [number, number][]): string[] {
    const rig = newRig();
    if (budget !== null) rig.host.setAdvanceBudget(budget);
    const busy = rig.create(BUSY, new ScriptBindings().bindCharacter('a', rig.agent()));
    const spinner = rig.create(SPINNER);
    busy.tracing = spinner.tracing = true;
    rig.run(busy);
    rig.run(spinner);
    const lines: string[] = [];
    for (const target of targets) {
      for (;;) {
        const result = rig.host.advance(target);
        for (const item of result.trace) {
          if (item.kind === 'script') {
            const e = item.event;
            lines.push(`${e.type} @${e.timeMs} i${e.instance === busy ? 1 : 2} x${e.execution?.id ?? ''} s${e.statement ?? ''} b${e.branch?.join('.') ?? ''} ${e.status ?? ''} ${e.event ?? ''}`);
          } else if (!requestEventsOnly || ['request-started', 'request-completed', 'request-cancelled'].includes(item.event.type)) {
            lines.push(JSON.stringify({ ...item.event, agentId: 0 }));
          }
        }
        if (result.reachedTarget) break;
        expect(rig.host.processedTime).toBeLessThanOrEqual(target);
        partial?.push([rig.host.processedTime, target]);
      }
      expect(rig.host.processedTime).toBe(target);
    }
    lines.push(...rig.raised);
    return lines;
  }

  const TARGETS = [0, 100, 250, 1000, 3000];

  it('gives the same trace with tiny budgets as with the default', () => {
    const expected = trace(null, TARGETS);
    expect(expected).toContain('Out end @300');
    expect(expected).toContain('Out tick 300 @15');
    for (const budget of [1, 2, 3, 5, 17, 250]) {
      const partial: [number, number][] = [];
      expect(trace(budget, TARGETS, false, partial)).toEqual(expected);
      expect(partial.length).toBeGreaterThan(0);
    }
  });

  it('gives the same script trace for arbitrary splits of time and budget', () => {
    const expected = trace(null, TARGETS, true);
    for (const [budget, step] of [[1, 1], [3, 7], [11, 33], [1_000_000, 10], [2, 70]] as const) {
      const targets = [0];
      for (let t = step; t < 3000; t += step) targets.push(t);
      targets.push(3000);
      expect(trace(budget, targets, true)).toEqual(expected);
    }
  });

  it('stops at a statement boundary without moving time when the budget is exhausted', () => {
    const rig = newRig();
    rig.host.setAdvanceBudget(10);
    const instance = rig.create('Event Out(ByVal S As String)\nPublic Sub Main()\n Dim i As Long\n For i = 1 To 100\n Next\n RaiseEvent Out("done")\n Sleep 50\n RaiseEvent Out("later")\nEnd Sub\n');
    const execution = rig.run(instance);
    const first = rig.host.advance(1000);
    expect(first.reachedTarget).toBe(false);
    expect(rig.host.processedTime).toBe(0);
    expect(rig.clock.nowMs).toBe(0);
    expect(execution.state).toBe('running');
    expect(rig.raised).toEqual([]);
    let advances = 1;
    while (!rig.host.advance(1000).reachedTarget) advances++;
    expect(advances).toBeGreaterThanOrEqual(10);
    expect(advances).toBeLessThanOrEqual(12);
    expect(rig.raised).toEqual(['Out done @0', 'Out later @50']);
    expect(execution.state).toBe('completed');
    expect(rig.host.advance(1000).reachedTarget).toBe(true);
  });

  it('is a host setting, not an instance limit', () => {
    const rig = newRig();
    expect(rig.host.advanceBudget).toBe(1_000_000);
    expect(ScriptHost.defaultAdvanceBudget).toBe(1_000_000);
    expect(() => rig.host.setAdvanceBudget(0)).toThrow(ScriptHostMisuseError);
    rig.create('Public Sub Main()\nEnd Sub\n', undefined, { seed: 0, limits: new ScriptLimits({ maxStatementsPerTime: 10 }) });
    expect(rig.host.advanceBudget).toBe(1_000_000);
    // the per-time limit stays per execution: a runaway execution fails with 1050, its neighbour runs on
    const bad = rig.run(rig.create('Public Sub Main()\n Do\n Loop\nEnd Sub\n'));
    const good = rig.run(rig.create('Event Out(ByVal S As String)\nPublic Sub Main()\n Sleep 5\n RaiseEvent Out("ok")\nEnd Sub\n'));
    rig.advance(10);
    expect(bad.error!.number).toBe(1050);
    expect(good.state).toBe('completed');
    expect(rig.raised).toEqual(['Out ok @5']);
  });
});
