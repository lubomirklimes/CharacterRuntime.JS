import { afterEach, describe, expect, it } from 'vitest';
import type { CharacterAgent } from '../../src/index.js';
import { ScriptLimits } from '../../src/basic/syntax/index.js';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHostMisuseError, ScriptHostObject, ScriptResource, type ScriptHostCall, type ScriptHostExecution,
  type ScriptHostInstance, type ScriptResolver, type ScriptTraceItem,
} from '../../src/script/index.js';
import { iface, Rig } from './support.js';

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

function withCharacter(source: string, resolver: ScriptResolver | null = null): { rig: Rig; instance: ScriptHostInstance; agent: CharacterAgent } {
  const rig = newRig();
  const agent = rig.agent();
  const b = new ScriptBindings({ resolver }).bindCharacter('a', agent);
  return { rig, instance: rig.create(OUT + 'Dim A As Character\n' + source, b), agent };
}

// Host robustness at the edges of CharacterScript.md §9.3/§9.6/§10: the runtime's bounded event buffer, non-finite property values,
// failing listeners, overlong host strings, object identity of leases and handles, resource read failures and host misuse.
describe('runtime event delivery (§9.3)', () => {
  it('does not overflow the runtime event buffer with thousands of instant requests at one time', () => {
    const { rig, instance, agent } = withCharacter(`Public Sub Main()
    Set A = HostCharacter("a")
    Dim i As Long
    For i = 1 To 3000
        A.Wait 0
    Next
    RaiseEvent Out("done")
End Sub
`);
    const execution = rig.run(instance);
    const result = rig.advance(0);
    expect(execution.state).toBe('completed');
    expect(rig.raised).toEqual(['Out done @0']);
    expect(result.runtimeEvents.filter((e) => e.type === 'request-completed').length).toBe(3000);
    expect(rig.of('script-request-ended').length).toBe(3000);
    agent.play('Greet');
    rig.advance(1000);
    expect(agent.activeRequest).toBeNull();
  });

  it('keeps the execution order of runtime and script events in the trace', () => {
    const { rig, instance } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    A.Wait 0\n    A.Wait 0\nEnd Sub\n');
    rig.run(instance);
    const trace = rig.advance(0).trace;
    const item = (i: ScriptTraceItem) => i.event.type;
    expect(trace.map(item).filter((n) => ['script-submitted', 'script-request-ended', 'request-completed'].includes(n))).toEqual([
      'script-submitted', 'request-completed', 'script-request-ended', 'script-submitted', 'request-completed', 'script-request-ended',
    ]);
  });
});

describe('non-finite property values', () => {
  it('raises an overflow for a non-finite character property read', () => {
    const { rig, instance } = withCharacter(`Public Sub Main()
    Set A = HostCharacter("a")
    On Error Resume Next
    A.Scale = 1E+307
    RaiseEvent Out("set " & Err.Number)
    Err.Clear
    Dim w As Double
    w = A.Width
    RaiseEvent Out("width " & Err.Number & " " & Err.Source)
    Err.Clear
    w = A.Height
    RaiseEvent Out("height " & Err.Number)
    Err.Clear
    w = A.Scale
    RaiseEvent Out("scale " & Err.Number & " " & (w = 1E+307))
End Sub
`);
    const execution = rig.run(instance);
    rig.advance(10);
    expect(rig.raised).toEqual(['Out set 0 @0', 'Out width 6 a @0', 'Out height 6 @0', 'Out scale 0 True @0']);
    expect(execution.state).toBe('completed');
  });
});

describe('failing listeners', () => {
  it('neither hangs the execution nor leaks the request when a request-ended listener fails', () => {
    const { rig, instance } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    A.Play "Greet"\n    RaiseEvent Out("after")\nEnd Sub\n');
    let armed = true;
    instance.onScriptEvent = (e) => {
      if (armed && e.type === 'script-request-ended') {
        armed = false;
        throw new RangeError('listener bug');
      }
    };
    const execution = rig.run(instance);
    expect(() => rig.host.advance(1000)).toThrow('listener bug');
    expect(rig.host.processedTime).toBe(1000);
    expect(execution.state).toBe('completed');
    expect(rig.raised).toEqual(['Out after @300']);
    expect(rig.host.liveRequests).toEqual([]);
    // The events of the interrupted advance are returned by the next one.
    expect(rig.advance(2000).scriptEvents.some((e) => e.type === 'script-ended')).toBe(true);
    expect(instance.isIdle).toBe(true);
  });

  it('lets a failing script-ended listener see the completion and the requests already cancelled', async () => {
    const { rig, instance, agent } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    A.PlayState "SPEAKING"\n    Sleep 100\n    Err.Raise 5\nEnd Sub\n');
    let execution: ScriptHostExecution | null = null;
    let completedFirst = false;
    instance.onScriptEvent = (e) => {
      if (e.type !== 'script-ended') return;
      completedFirst = execution!.result !== null;
      throw new RangeError('listener');
    };
    execution = rig.run(instance);
    const completion = execution.completion;
    expect(() => rig.host.advance(1000)).toThrow(RangeError);
    expect(completedFirst).toBe(true);
    expect((await completion).state).toBe('failed');
    expect(execution.state).toBe('failed');
    expect(execution.error!.number).toBe(5);
    expect(() => execution!.result!.get()).toThrow();
    expect(instance.isIdle).toBe(true);
    expect(rig.host.liveRequests).toEqual([]);
    rig.advance(5000);
    expect(agent.activeRequest).toBeNull();
  });

  it('does not interrupt the statement when a RaiseEvent listener fails', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    Parallel\n    Branch\n        RaiseEvent Out("a")\n    Branch\n        Sleep 5\n    End Parallel\n    RaiseEvent Out("z")\nEnd Sub\n');
    const record = instance.onEventRaised!;
    instance.onEventRaised = (e) => {
      record(e);
      if (e.arguments[0]!.stringValue === 'a') throw new RangeError('listener');
    };
    const execution = rig.run(instance);
    expect(() => rig.host.advance(10)).toThrow(RangeError);
    expect(rig.raised).toEqual(['Out a @0', 'Out z @5']);
    expect(execution.state).toBe('completed');
    rig.advance(20);
  });

  it('rethrows a listener failure during dispose after the disposal', () => {
    const { rig, instance } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    A.Play "Greet"\nEnd Sub\n');
    instance.onScriptEvent = (e) => {
      if (e.type === 'script-ended') throw new RangeError('listener');
    };
    const execution = rig.run(instance);
    rig.advance(0);
    expect(() => instance.dispose()).toThrow(RangeError);
    expect(instance.isDisposed).toBe(true);
    expect(execution.state).toBe('cancelled');
    expect(rig.host.liveRequests).toEqual([]);
    expect(rig.host.instances).toEqual([]);
  });
});

describe('host strings and the string limit', () => {
  const ED_JSON = `{"interface": "Ed", "events": [{"name": "A", "parameters": [{"name": "S", "type": "String"}]}], "members": [
    {"name": "Get", "kind": "function", "returns": "String", "parameters": []},
    {"name": "Go", "kind": "sub", "parameters": []},
    {"name": "Text", "kind": "property", "type": "String", "access": "read"}]}`;
  const ed = (text: () => string, go?: (c: ScriptHostCall) => void) => new ScriptHostObject(iface(ED_JSON))
    .method('Get', (c) => c.complete(ScriptValue.string(text())))
    .method('Go', go ?? ((c) => c.complete()))
    .property('Text', () => ScriptValue.string(text()));
  const READS = OUT + `Dim E As Ed
Public Sub Main()
    Set E = HostObject("ed")
    Dim s As String
    On Error Resume Next
    s = E.Get()
    RaiseEvent Out("fn " & Len(s) & " " & Err.Number)
    Err.Clear
    s = E.Text
    RaiseEvent Out("prop " & Len(s) & " " & Err.Number)
End Sub
`;

  function readHostStrings(length: number, limits: ScriptLimits | null = null): string[] {
    const rig = newRig();
    const execution = rig.run(rig.create(READS, new ScriptBindings().bindHostObject('ed', ed(() => 'x'.repeat(length))), { seed: 0, limits }));
    rig.advance(0);
    return [...rig.raised, execution.state + ' ' + (execution.error?.number ?? '')];
  }

  it('raises 1060 for host strings longer than the instance limit', () => {
    expect(readHostStrings(65_536)).toEqual(['Out fn 65536 0 @0', 'Out prop 65536 0 @0', 'completed ']);
    expect(readHostStrings(200_000)).toEqual(['Out fn 0 1060 @0', 'Out prop 0 1060 @0', 'completed ']);
    // a lowered limit (the script's own texts below stay within 12 scalar values)
    const lowered = new ScriptLimits({ maxStringLength: 12 });
    expect(readHostStrings(12, lowered)).toEqual(['Out fn 12 0 @0', 'Out prop 12 0 @0', 'completed ']);
    expect(readHostStrings(13, lowered)).toEqual(['Out fn 0 1060 @0', 'Out prop 0 1060 @0', 'completed ']);
  });

  it('refuses overlong entry arguments', () => {
    const rig = newRig();
    const ENTRY = OUT + 'Public Sub Main(ByVal S As String)\n RaiseEvent Out(CStr(Len(S)))\nEnd Sub\n';
    const instance = rig.create(ENTRY);
    expect(instance.run('Main', [ScriptValue.string('x'.repeat(65_537))]).refusals).toEqual(['argument-type']);
    expect(instance.run('Main', null, [{ name: 'S', value: ScriptValue.string('x'.repeat(70_000)) }]).refusals).toEqual(['argument-type']);
    const lowered = rig.create(ENTRY, undefined, { seed: 0, limits: new ScriptLimits({ maxStringLength: 4 }) });
    expect(lowered.run('Main', [ScriptValue.string('12345')]).refusals).toEqual(['argument-type']);
    expect(lowered.run('Main', [ScriptValue.string('1234')]).succeeded).toBe(true);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 4 @0']);
  });

  it('treats raising an overlong string event as misuse', () => {
    const rig = newRig();
    const e = ed(() => '');
    rig.create(OUT + 'Dim WithEvents E As Ed\nPublic Sub Main()\n Set E = HostObject("ed")\nEnd Sub\nPrivate Sub E_A(ByVal S As String)\n RaiseEvent Out(CStr(Len(S)))\nEnd Sub\n',
      new ScriptBindings().bindHostObject('ed', e), { seed: 0, limits: new ScriptLimits({ maxStringLength: 100 }) });
    rig.run(rig.host.instances[0]!);
    rig.advance(0);
    expect(() => e.raiseEvent('A', [ScriptValue.string('x'.repeat(101))])).toThrow(ScriptHostMisuseError);
    e.raiseEvent('A', [ScriptValue.string('x'.repeat(100))]);
    rig.advance(1);
    expect(rig.raised).toEqual(['Out 100 @0']);
    expect(() => new ScriptHostObject(iface(ED_JSON)).raiseEvent('A', [ScriptValue.string('x'.repeat(65_537))])).toThrow(ScriptHostMisuseError);
  });

  it('treats invalid instance limits as misuse', () => {
    const rig = newRig();
    expect(() => rig.create('Public Sub Main()\nEnd Sub\n', undefined, { limits: new ScriptLimits({ maxStringLength: 65_537 }) })).toThrow(ScriptHostMisuseError);
  });

  describe('object identity', () => {
    it('makes one host object under two names one object with one lease', () => {
      const rig = newRig();
      let inFlight = 0, most = 0;
      const pending: ScriptHostCall[] = [];
      const e = ed(() => '', (c) => {
        inFlight++;
        most = Math.max(most, inFlight);
        pending.push(c);
      });
      const instance = rig.create(OUT + `Dim X As Ed, Y As Ed
Public Sub Main()
    Set X = HostObject("e1")
    Set Y = HostObject("e2")
    RaiseEvent Out("same " & (X Is Y))
    Parallel
    Branch
        X.Go
    Branch
        On Error Resume Next
        Y.Go
        RaiseEvent Out("y " & Err.Number & " " & Err.Source)
    End Parallel
End Sub
`, new ScriptBindings().bindHostObject('e1', e).bindHostObject('e2', e));
      rig.run(instance);
      rig.advance(0);
      expect(most).toBe(1);
      expect(e.bindingCount).toBe(1);
      expect(rig.raised).toEqual(['Out same True @0', 'Out y 1030 e1 @0']);
      pending[0]!.complete();
      rig.advance(1);
      expect(instance.isIdle).toBe(true);
      instance.dispose();
      expect(e.bindingCount).toBe(0);
    });

    it('makes one agent under two character names one character', () => {
      const rig = newRig();
      const agent = rig.agent();
      const instance = rig.create(OUT + `Dim C As Character, D As Character
Public Sub Main()
    Set C = HostCharacter("a")
    Set D = HostCharacter("b")
    RaiseEvent Out("same " & (C Is D) & " " & D.Name)
    Parallel
    Branch
        C.Left = 5
        Sleep 10
    Branch
        On Error Resume Next
        D.Top = 5
        RaiseEvent Out("d " & Err.Number)
    End Parallel
End Sub
`, new ScriptBindings().bindCharacter('a', agent).bindCharacter('b', agent));
      rig.run(instance);
      rig.advance(100);
      expect(rig.raised).toEqual(['Out same True a @0', 'Out d 1030 @0']);
    });
  });
});

describe('resource reads', () => {
  for (const mediaType of ['text/plain', 'audio/wav', 'audio/mpeg']) {
    it(`makes any exception of a resource read error 1042 (${mediaType})`, () => {
      let reads = 0;
      const r = new ScriptResource({
        id: 'r', mediaType, durationMs: mediaType === 'audio/mpeg' ? 500 : null,
        read: () => {
          reads++;
          throw new TypeError('disk');
        },
      });
      const use = mediaType === 'text/plain' ? '    s = LoadResString("r")\n' : '    A.Speak "hi", LoadResource("r")\n';
      const { rig, instance } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    On Error Resume Next\n    Dim s As String\n' + use
        + '    RaiseEvent Out(Err.Number & " " & Err.Source)\n    Err.Clear\n' + use + '    RaiseEvent Out(CStr(Err.Number))\nEnd Sub\n',
      { resources: (id) => (id === 'r' ? r : null) });
      rig.run(instance);
      rig.advance(0);
      expect(rig.raised).toEqual(['Out 1042 r @0', 'Out 1042 @0']);
      expect(reads).toBe(1);
    });
  }
});

describe('host misuse in callbacks', () => {
  const ED_JSON = `{"interface": "Ed", "members": [{"name": "Go", "kind": "sub", "parameters": []},
    {"name": "Text", "kind": "property", "type": "String", "access": "read"}]}`;

  it('propagates a reentrant advance inside a host call as misuse', () => {
    const rig = newRig();
    const e = new ScriptHostObject(iface(ED_JSON)).method('Go', (c) => {
      rig.host.advance(5);
      c.complete();
    }).property('Text', () => ScriptValue.string(''));
    rig.run(rig.create(OUT + 'Dim E As Ed\nPublic Sub Main()\n Set E = HostObject("ed")\n On Error Resume Next\n E.Go\n RaiseEvent Out(CStr(Err.Number))\nEnd Sub\n',
      new ScriptBindings().bindHostObject('ed', e)));
    expect(() => rig.host.advance(10)).toThrow(/not reentrant/);
    expect(rig.raised).toEqual([]);
  });

  it('propagates misuse inside a property accessor', () => {
    const rig = newRig();
    const e = new ScriptHostObject(iface(ED_JSON)).method('Go', (c) => c.complete())
      .property('Text', () => {
        rig.host.advance(1);
        return ScriptValue.string('');
      });
    rig.run(rig.create(OUT + 'Dim E As Ed\nPublic Sub Main()\n Set E = HostObject("ed")\n On Error Resume Next\n Dim s As String\n s = E.Text\n RaiseEvent Out(CStr(Err.Number))\nEnd Sub\n',
      new ScriptBindings().bindHostObject('ed', e)));
    expect(() => rig.host.advance(10)).toThrow(ScriptHostMisuseError);
  });
});

describe('requests cancelled before they start', () => {
  it('raises 1020 for a PlayState the host cancels before it starts', () => {
    const { rig, instance, agent } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    On Error Resume Next\n    A.PlayState "SPEAKING"\n    RaiseEvent Out("after " & Err.Number)\nEnd Sub\n');
    agent.play('Greet');
    rig.run(instance);
    rig.advance(10);
    expect(rig.raised).toEqual([]);
    expect(agent.queuedRequests.length).toBe(1);
    agent.queuedRequests[0]!.cancel();
    rig.advance(20);
    expect(rig.raised).toEqual(['Out after 1020 @10']); // host input between advances is observed at T
  });

  it('observes a request the host cancels between advances at the processed time, not by its completion Promise', async () => {
    const { rig, instance, agent } = withCharacter('Public Sub Main()\n    Set A = HostCharacter("a")\n    On Error Resume Next\n    A.Play "Forever"\n    RaiseEvent Out("after " & Err.Number)\nEnd Sub\n');
    rig.run(instance);
    rig.advance(50);
    const request = agent.activeRequest!;
    request.cancel();
    // whenever the request's completion Promise resolves, nothing observable happens before the next advance
    await new Promise((r) => setTimeout(r, 0));
    expect(rig.raised).toEqual([]);
    rig.advance(1000);
    expect(rig.raised).toEqual([`Out after 1020 @${Math.max(50, request.endedAtMs!)}`]);
  });
});
