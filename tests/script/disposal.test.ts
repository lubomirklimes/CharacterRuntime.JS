import { afterEach, describe, expect, it } from 'vitest';
import type { CharacterAgent } from '../../src/index.js';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHostMisuseError, ScriptHostObject, type ScriptAdvanceResult, type ScriptHostCall, type ScriptHostInstance,
} from '../../src/script/index.js';
import { CALC_JSON, iface, Rig, runtimeSource } from './support.js';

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
const disposedMisuse = (f: () => unknown) => {
  let thrown: unknown;
  try {
    f();
  } catch (error) {
    thrown = error;
  }
  expect(thrown instanceof ScriptHostMisuseError && thrown.kind === 'disposed', String(thrown)).toBe(true);
};

function bind(options: { calc?: ScriptHostObject; agent?: CharacterAgent; resolving?: () => void } = {}): ScriptBindings {
  const b = new ScriptBindings({ resolver: { characters: () => { options.resolving?.(); return runtimeSource(); } } });
  if (options.agent) b.bindCharacter('a', options.agent);
  if (options.calc) b.bindHostObject('calc', options.calc);
  return b;
}

const calcObject = (add: (call: ScriptHostCall) => void) => new ScriptHostObject(iface(CALC_JSON)).method('Add', add)
  .property('Count', () => ScriptValue.long(0), () => {});

function stopped(rig: Rig, result: ScriptAdvanceResult, t: number): void {
  expect(result.reachedTarget).toBe(false);
  expect(rig.host.processedTime).toBe(t);
  expect(rig.clock.nowMs).toBe(t); // the clock and the agent host did not move on
  for (const s of rig.steps) expect(s).toBeLessThanOrEqual(t);
  expect(rig.host.instances).toEqual([]);
  expect(rig.host.liveRequests).toEqual([]);
  expect(rig.host.isSuspended).toBe(false);
  disposedMisuse(() => rig.host.advance(t));
  disposedMisuse(() => rig.host.advance(t + 1000));
}

// Disposal of the script host or of an instance while an `advance` runs (CharacterScript.md §9.6, §9.7, §10.1): it takes effect at once at
// T, the advance stops — the clock and the agent host do not move further, the remaining settle rounds do not run, `reachedTarget` is
// false — and nothing of the disposed instances runs, stays subscribed or keeps a runtime request; every later operation is misuse.
describe('script host disposal', () => {
  it('stops the advance when a listener disposes the host', () => {
    const rig = newRig();
    const one = rig.create(OUT + 'Public Sub Main()\n    Sleep 5\n    RaiseEvent Out("x")\n    RaiseEvent Out("never")\nEnd Sub\n');
    const two = rig.create(OUT + 'Public Sub Main()\n    Sleep 7\n    RaiseEvent Out("two")\nEnd Sub\n');
    const record = one.onEventRaised!;
    one.onEventRaised = (e) => {
      record(e);
      rig.host.dispose();
      rig.host.dispose(); // repeated disposal is harmless
    };
    const a = rig.run(one), b = rig.run(two);
    const result = rig.host.advance(100);
    stopped(rig, result, 5);
    expect(rig.raised).toEqual(['Out x @5']); // the running statement finishes; nothing runs after it
    expect(one.isDisposed && two.isDisposed).toBe(true);
    expect(a.state).toBe('cancelled');
    expect(b.state).toBe('cancelled');
    disposedMisuse(() => one.run());
    one.dispose();
    rig.host.dispose();
  });

  it('stops the advance when a host method disposes the host', () => {
    const rig = newRig();
    const calc = calcObject((call) => {
      rig.host.dispose();
      call.complete(ScriptValue.long(5));
    });
    const one = rig.create(OUT + 'Dim C As Calc\nPublic Sub Main()\n    Set C = HostObject("calc")\n    Sleep 3\n    Dim N As Long\n    N = C.Add(2, 3)\n    RaiseEvent Out(CStr(N))\nEnd Sub\n', bind({ calc }));
    const two = rig.create(OUT + 'Public Sub Main()\n    Sleep 4\n    RaiseEvent Out("two")\nEnd Sub\n');
    const a = rig.run(one), b = rig.run(two);
    stopped(rig, rig.host.advance(100), 3);
    expect(rig.raised).toEqual([]);
    expect(a.state).toBe('cancelled');
    expect(b.state).toBe('cancelled');
    expect(calc.bindingCount).toBe(0);
    calc.raiseEvent('Rang', [ScriptValue.long(1)]); // no instance is subscribed any more
  });

  it('abandons a deferred host call on disposal and ignores a later completion', async () => {
    const rig = newRig();
    let pending: ScriptHostCall | null = null;
    const calc = calcObject((call) => (pending = call));
    const one = rig.create(OUT + 'Dim C As Calc\nPublic Sub Main()\n    Set C = HostObject("calc")\n    RaiseEvent Out(CStr(C.Add(2, 3)))\nEnd Sub\n', bind({ calc }));
    const two = rig.create(OUT + 'Public Sub Main()\n    Sleep 5\n    RaiseEvent Out("two")\nEnd Sub\n');
    let cancelSignals = 0;
    const record = two.onEventRaised!;
    two.onEventRaised = (e) => {
      record(e);
      rig.host.dispose();
    };
    const a = rig.run(one);
    rig.run(two);
    // the call is pending from the first settle; register for its cancellation then
    rig.host.advance(1);
    pending!.onCancel(() => cancelSignals++);
    stopped(rig, rig.host.advance(100), 5);
    expect(pending!.isCancelled).toBe(true); // §9.6: host calls receive a cancellation signal
    expect(cancelSignals).toBe(1);
    expect(a.state).toBe('cancelled');
    await Promise.resolve();
    pending!.complete(ScriptValue.long(5)); // a completion after disposal
    pending!.complete(ScriptValue.long(5));
    expect(rig.raised).toEqual(['Out two @5']);
  });

  it('ignores a deferred host call completed after its handler disposed the host', () => {
    const rig = newRig();
    let pending: ScriptHostCall | null = null;
    const calc = calcObject((call) => {
      pending = call;
      rig.host.dispose();
    });
    const one = rig.create(OUT + 'Dim C As Calc\nPublic Sub Main()\n    Set C = HostObject("calc")\n    RaiseEvent Out(CStr(C.Add(2, 3)))\nEnd Sub\n', bind({ calc }));
    const a = rig.run(one);
    stopped(rig, rig.host.advance(100), 0);
    expect(pending!.isCancelled).toBe(true);
    pending!.complete(ScriptValue.long(5));
    expect(rig.raised).toEqual([]);
    expect(a.state).toBe('cancelled');
  });

  it('cancels only the scripts\' requests', () => {
    const rig = newRig();
    const agent = rig.agent();
    const one = rig.create(OUT + `Dim A As Character
Dim G As Character
Public Sub Main()
    Set A = HostCharacter("a")
    Set G = LoadCharacter("guide")
    Parallel
    Branch
        A.Play "Forever"
    Branch
        G.Play "Forever"
    Branch
        Sleep 5
        RaiseEvent Out("dispose")
        RaiseEvent Out("never")
    End Parallel
End Sub
`, bind({ agent }));
    const unloaded: string[] = [];
    rig.host.onCharacterUnloaded = (e) => unloaded.push(e.id);
    const record = one.onEventRaised!;
    one.onEventRaised = (e) => {
      record(e);
      rig.host.dispose();
    };
    const execution = rig.run(one);
    rig.advance(2);
    const requests = rig.host.liveRequests.map((r) => r.request);
    expect(requests.length).toBe(2);
    const own = agent.play('Wave'); // the host's own request, queued behind the script's
    const result = rig.host.advance(100);
    stopped(rig, result, 5);
    expect(rig.raised).toEqual(['Out dispose @5']);
    expect(execution.state).toBe('cancelled');
    for (const r of requests) {
      expect(r.status).toBe('cancelled');
      expect(r.endedAtMs).toBe(5);
    }
    expect(unloaded).toEqual(['guide']);
    expect(rig.agents.agents).toEqual([agent]); // the script-owned character is gone, the host-bound one stays
    expect(own.isTerminal).toBe(false); // the host's own request is untouched (§9.6)
    expect(result.scriptEvents.filter((e) => e.type === 'script-request-ended').length).toBe(2);
    rig.clock.set(1000);
    rig.agents.advance(); // the application drives its agent host again
    expect(own.status).toBe('completed');
  });

  it('disposes the host while another instance is suspended', () => {
    const rig = newRig();
    const one = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("one")\nEnd Sub\n');
    const two = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("two")\nEnd Sub\n');
    one.suspend();
    const record = two.onEventRaised!;
    two.onEventRaised = (e) => {
      record(e);
      rig.host.dispose();
    };
    const a = rig.run(one);
    rig.run(two);
    stopped(rig, rig.host.advance(100), 0);
    expect(one.isSuspended).toBe(false);
    expect(a.state).toBe('cancelled');
    expect(rig.raised).toEqual(['Out two @0']);
    disposedMisuse(() => one.resume());

    // between two advances, while suspended
    const other = newRig();
    const three = other.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("three")\nEnd Sub\n');
    three.suspend();
    const c = other.run(three);
    expect(other.advance(10).reachedTarget).toBe(false);
    other.host.dispose();
    expect(three.isSuspended || other.host.isSuspended).toBe(false);
    expect(c.state).toBe('cancelled');
  });

  for (const trigger of ['script-request-ended', 'loaded', 'unloaded'] as const) {
    it(`disposes the host from a script host listener (${trigger})`, () => {
      // no listener sees a half-disposed host, nothing is modified while enumerated
      const rig = newRig();
      const agent = rig.agent();
      const one = rig.create(OUT + `Dim A As Character
Dim G As Character
Public Sub Main()
    Set A = HostCharacter("a")
    A.Play "Wave"
    Set G = LoadCharacter("guide")
    G.Play "Forever"
End Sub
`, bind({ agent }));
      const two = rig.create(OUT + 'Dim G As Character\nPublic Sub Main()\n    Set G = LoadCharacter("guide")\n    Sleep 1000\nEnd Sub\n', bind());
      let listened = 0;
      if (trigger === 'script-request-ended') one.onScriptEvent = (e) => {
        if (e.type === trigger) {
          listened++;
          rig.host.dispose();
        }
      };
      if (trigger === 'loaded') rig.host.onCharacterLoaded = () => {
        listened++;
        rig.host.dispose();
      };
      if (trigger === 'unloaded') {
        rig.host.onCharacterUnloaded = () => {
          listened++;
          rig.host.dispose();
        };
        // the disposal itself unloads the script-owned characters: the listener disposes again, reentrantly
        one.onScriptEvent = (e) => {
          if (e.type === 'script-request-ended') rig.host.dispose();
        };
      }
      const a = rig.run(one), b = rig.run(two);
      const result = rig.host.advance(10_000);
      expect(listened).toBeGreaterThan(0);
      expect(result.reachedTarget).toBe(false);
      expect(rig.host.instances).toEqual([]);
      expect(rig.host.liveRequests).toEqual([]);
      expect(rig.agents.agents).toEqual([agent]);
      expect(a.state !== 'running' && b.state === 'cancelled').toBe(true);
      disposedMisuse(() => rig.host.advance(rig.host.processedTime));
    });
  }

  for (const from of ['listener', 'method'] as const) {
    it(`lets the advance continue when an instance disposes itself from its ${from}`, () => {
      const rig = newRig();
      let one: ScriptHostInstance | null = null;
      const calc = calcObject((call) => {
        one!.dispose();
        call.complete(ScriptValue.long(1));
      });
      one = rig.create(OUT + `Dim C As Calc
Public Sub Main()
    Set C = HostObject("calc")
    Parallel
    Branch
        Sleep 5
        RaiseEvent Out("x")
        Dim N As Long
        N = C.Add(1, 2)
        RaiseEvent Out("never")
    Branch
        Sleep 50
        RaiseEvent Out("never")
    End Parallel
End Sub
`, bind({ calc }));
      const two = rig.create(OUT + 'Public Sub Main()\n    Sleep 7\n    RaiseEvent Out("two")\nEnd Sub\n');
      if (from === 'listener') {
        const record = one.onEventRaised!;
        one.onEventRaised = (e) => {
          record(e);
          one!.dispose();
        };
      }
      const a = rig.run(one), b = rig.run(two);
      expect(rig.advance(100).reachedTarget).toBe(true);
      expect(rig.raised).toEqual(['Out x @5', 'Out two @7']);
      expect(one.isDisposed).toBe(true);
      expect(a.state).toBe('cancelled');
      expect(b.state).toBe('completed');
      expect(rig.host.instances).toEqual([two]);
      expect(calc.bindingCount).toBe(0);
    });
  }

  for (const statement of ['A.MoveTo C.Add(100, 0), 0', 'A.Play "Forever" & Left$("x", C.Add(0, 0))', 'Set G = LoadCharacter("guide")', 'A.Left = C.Add(1, 0)']) {
    it(`lets nothing of the statement that disposed reach the runtime: ${statement}`, () => {
      const rig = newRig();
      const agent = rig.agent();
      const calc = calcObject((call) => {
        rig.host.dispose();
        call.complete(ScriptValue.long(call.arguments[0]!.longValue!));
      });
      // LoadCharacter: the host's character resolver is the callback that disposes
      const bindings = bind({ calc, agent, resolving: () => rig.host.dispose() });
      const one = rig.create(OUT + `Dim C As Calc\nDim A As Character\nDim G As Character\nPublic Sub Main()\n    Set C = HostObject("calc")\n    Set A = HostCharacter("a")\n    Sleep 3\n    ${statement}\n    RaiseEvent Out("never")\nEnd Sub\n`, bindings);
      const a = rig.run(one);
      const result = rig.host.advance(100);
      expect(result.reachedTarget).toBe(false);
      expect(rig.host.processedTime).toBe(3);
      expect(rig.raised).toEqual([]);
      expect(a.state).toBe('cancelled');
      expect(rig.host.liveRequests).toEqual([]);
      expect(rig.agents.agents).toEqual([agent]);
      expect(agent.queuedRequests).toEqual([]);
      expect(agent.activeRequest === null || agent.activeRequest.isTerminal).toBe(true);
    });
  }

  it('loads no character when the character options callback disposes', () => {
    const rig = newRig();
    const agent = rig.agent();
    const calc = calcObject((call) => call.complete(ScriptValue.long(0)));
    rig.host.characterOptions = () => {
      rig.host.dispose();
      return {};
    };
    const one = rig.create(OUT + 'Dim G As Character\nPublic Sub Main()\n    Sleep 3\n    Set G = LoadCharacter("guide")\n    RaiseEvent Out("never")\nEnd Sub\n', bind({ calc, agent }));
    const a = rig.run(one);
    expect(rig.host.advance(100).reachedTarget).toBe(false);
    expect(rig.raised).toEqual([]);
    expect(a.state).toBe('cancelled');
    expect(rig.agents.agents).toEqual([agent]);
  });

  it('ignores input for a disposed host', () => {
    const rig = newRig();
    const agent = rig.agent();
    const calc = calcObject((call) => call.complete(ScriptValue.long(0)));
    const one = rig.create(OUT + 'Dim WithEvents C As Calc\nDim WithEvents A As Character\nPublic Sub Main()\n    Set C = HostObject("calc")\n    Set A = HostCharacter("a")\n    Sleep 100\nEnd Sub\nSub C_Rang(ByVal N As Long)\nEnd Sub\nSub A_Click()\nEnd Sub\n', bind({ calc, agent }));
    rig.run(one);
    rig.advance(10);
    calc.raiseEvent('Rang', [ScriptValue.long(1)]); // pending input dropped by the disposal
    one.reportClick(agent);
    rig.host.dispose();
    expect(calc.bindingCount).toBe(0);
    calc.raiseEvent('Rang', [ScriptValue.long(2)]);
    disposedMisuse(() => one.reportClick(agent));
    expect(rig.host.input.hasItems).toBe(false);
  });
});
