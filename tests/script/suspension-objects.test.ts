import { afterEach, describe, expect, it } from 'vitest';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHostCallError, ScriptHostMisuseError, ScriptHostObject, type ScriptHostCall, type ScriptHostInstance,
} from '../../src/script/index.js';
import { CALC_JSON, iface, parse, Rig, statementId as id } from './support.js';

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

// `reachedTarget` while the debugger suspends execution (CharacterScript.md §9.3 *Paused execution*): an advance in which an instance is,
// or becomes, suspended returns with T where the instance was suspended and `reachedTarget` false — also when that T equals the target —
// and no advance moves T while the instance stays suspended.
describe('script host suspension', () => {
  function frozen(rig: Rig, target: number, t: number): void {
    const steps = rig.steps.length;
    const result = rig.advance(target);
    expect(result.reachedTarget).toBe(false);
    expect(result.trace).toEqual([]);
    expect(rig.host.processedTime).toBe(t);
    expect(rig.clock.nowMs).toBe(t);
    expect(rig.steps.length).toBe(steps); // no agent of the script host advanced
  }

  it('stops the advance at a breakpoint before the target', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    Sleep 50\n    RaiseEvent Out("x")\n    Sleep 100\n    RaiseEvent Out("y")\nEnd Sub\n');
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("x")')]);
    const execution = rig.run(instance);
    const result = rig.advance(100);
    expect(result.reachedTarget).toBe(false);
    expect(instance.isSuspended && rig.host.isSuspended).toBe(true);
    expect(rig.host.processedTime).toBe(50);
    frozen(rig, 100, 50); // repeated advances while suspended
    frozen(rig, 50, 50); // even with target = T
    frozen(rig, 400, 50);
    instance.setBreakpoints([]);
    instance.resume();
    expect(rig.advance(100).reachedTarget).toBe(true); // resuming continues from T
    expect(rig.raised).toEqual(['Out x @50']);
    expect(rig.advance(150).reachedTarget).toBe(true);
    expect(rig.raised).toEqual(['Out x @50', 'Out y @150']);
    expect(execution.state).toBe('completed');
  });

  it('does not report the target reached for a breakpoint exactly at the target time', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    Sleep 100\n    RaiseEvent Out("x")\nEnd Sub\n');
    instance.setBreakpoints([id(instance, 'RaiseEvent')]);
    rig.run(instance);
    const result = rig.advance(100);
    expect(instance.isSuspended).toBe(true);
    expect(rig.host.processedTime).toBe(100);
    expect(result.reachedTarget).toBe(false); // §9.3 Paused execution: false although T = target
    frozen(rig, 100, 100);
    instance.resume();
    expect(rig.advance(100).reachedTarget).toBe(true);
    expect(rig.raised).toEqual(['Out x @100']);
  });

  it('does not report the target reached for a suspension at the first settle of an advance at T', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("x")\nEnd Sub\n');
    instance.suspend();
    rig.run(instance);
    expect(rig.advance(0).reachedTarget).toBe(false);
    expect(instance.isSuspended).toBe(true);
    frozen(rig, 0, 0);
    instance.resume();
    expect(rig.advance(0).reachedTarget).toBe(true);
    expect(rig.raised).toEqual(['Out x @0']);
  });

  it('suspends again after every completed step', () => {
    const rig = newRig();
    const instance = rig.create(OUT + `Public Sub Main()
    Dim X As Long
    X = 1
    Helper X
    RaiseEvent Out(CStr(X))
    Sleep 10
    RaiseEvent Out("late")
End Sub
Sub Helper(V As Long)
    V = V * 2
    V = V + 1
End Sub
`);
    instance.setBreakpoints([id(instance, 'Helper X')]);
    const execution = rig.run(instance);
    expect(rig.advance(0).reachedTarget).toBe(false);
    expect(instance.suspendedStatement).toBe(id(instance, 'Helper X'));
    instance.stepInto();
    expect(rig.advance(0).reachedTarget).toBe(false);
    expect(instance.suspendedStatement).toBe(id(instance, 'V = V * 2'));
    expect(instance.frames(execution)[0]!.procedure).toBe('Helper');
    instance.stepOver();
    expect(rig.advance(0).reachedTarget).toBe(false);
    expect(instance.suspendedStatement).toBe(id(instance, 'V = V + 1'));
    instance.stepOut();
    expect(rig.advance(0).reachedTarget).toBe(false);
    expect(instance.suspendedStatement).toBe(id(instance, 'RaiseEvent Out(CStr(X))'));
    const main = instance.frames(execution)[0]!;
    expect(main.procedure).toBe('Main');
    expect(main.variables.find((v) => v.name === 'X')?.value?.longValue).toBe(3);
    instance.stepOver();
    expect(rig.advance(0).reachedTarget).toBe(false);
    expect(instance.suspendedStatement).toBe(id(instance, 'Sleep 10'));
    expect(rig.raised).toEqual(['Out 3 @0']);
    // stepping over a blocking point: the execution waits (not suspended) and pauses after it, at its logical time
    instance.stepOver();
    expect(rig.advance(5).reachedTarget).toBe(true);
    expect(instance.isSuspended).toBe(false);
    expect(rig.advance(20).reachedTarget).toBe(false);
    expect(rig.host.processedTime).toBe(10);
    expect(instance.suspendedStatement).toBe(id(instance, 'RaiseEvent Out("late")'));
    instance.resume();
    expect(rig.advance(20).reachedTarget).toBe(true);
    expect(rig.raised).toEqual(['Out 3 @0', 'Out late @10']);
    expect(execution.state).toBe('completed');
    expect(rig.of('script-paused').map((e) => e.reason)).toEqual(['breakpoint', 'step', 'step', 'step', 'step', 'step']);
  });

  it('freezes every instance of the script host while one is suspended', () => {
    const rig = newRig();
    const one = rig.create(OUT + 'Public Sub Main()\n    Sleep 40\n    RaiseEvent Out("one")\nEnd Sub\n');
    const two = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("two")\n    Sleep 30\n    RaiseEvent Out("two late")\nEnd Sub\n');
    one.setBreakpoints([id(one, 'RaiseEvent')]);
    rig.run(one);
    rig.run(two);
    expect(rig.advance(40).reachedTarget).toBe(false); // suspended at the target time; two ran at 30 as usual
    expect(rig.host.processedTime).toBe(40);
    expect(rig.raised).toEqual(['Out two @0', 'Out two late @30']);
    expect(rig.host.isSuspended && !two.isSuspended).toBe(true);
    frozen(rig, 40, 40);
    one.resume();
    expect(rig.advance(40).reachedTarget).toBe(true);
    expect(rig.raised).toEqual(['Out two @0', 'Out two late @30', 'Out one @40']);

    // the other instance suspended in the same settle: that settle finishes for the first one (it runs as usual)
    const three = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("three")\nEnd Sub\n');
    const four = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("four")\nEnd Sub\n');
    four.suspend();
    rig.run(three);
    rig.run(four);
    expect(rig.advance(60).reachedTarget).toBe(false);
    expect(rig.host.processedTime).toBe(40);
    expect(rig.raised.at(-1)).toBe('Out three @40');
    four.resume();
    expect(rig.advance(60).reachedTarget).toBe(true);
    expect(rig.raised.at(-1)).toBe('Out four @40');
  });

  it('suspends the instance at a breakpoint in a Parallel branch', () => {
    const rig = newRig();
    const instance = rig.create(OUT + `Public Sub Main()
    Parallel
    Branch
        Sleep 20
        RaiseEvent Out("b1")
    Branch
        Sleep 40
        RaiseEvent Out("b2")
    End Parallel
    RaiseEvent Out("end")
End Sub
`);
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("b1")')]);
    const execution = rig.run(instance);
    expect(rig.advance(20).reachedTarget).toBe(false);
    expect(rig.host.processedTime).toBe(20);
    expect(instance.isSuspended).toBe(true);
    frozen(rig, 100, 20);
    instance.setBreakpoints([]);
    instance.resume();
    expect(rig.advance(100).reachedTarget).toBe(true);
    expect(rig.raised).toEqual(['Out b1 @20', 'Out b2 @40', 'Out end @40']);
    expect(execution.state).toBe('completed');
  });

  it('shows module variables to the debugger', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Dim Count As Long\nDim Names(1) As String\nPublic Sub Main()\n    Count = 7\n    Names(1) = "b"\n    RaiseEvent Out("x")\nEnd Sub\n');
    instance.setBreakpoints([id(instance, 'RaiseEvent')]);
    rig.run(instance);
    rig.advance(0);
    const variables = instance.moduleVariables();
    expect(variables.map((v) => v.name)).toEqual(['Count', 'Names']);
    expect(variables[0]!.value?.longValue).toBe(7);
    expect(variables[1]!.children?.map((c) => c.value?.stringValue)).toEqual(['', 'b']);
  });
});

// Host objects (CharacterScript.md §10.2): synchronous and deferred completion, failures (20,000–29,999 and 1060), missing optional
// members (438), cancellation of an abandoned call, properties, events to several instances (§9.5) and unbinding.
describe('script host objects', () => {
  const SCRIPT = `Event Out(ByVal S As String)
Dim C As Calc
Public Sub Main()
    Set C = HostObject("calc")
    Dim N As Long
    On Error Resume Next
    N = C.Add(2, 3)
    RaiseEvent Out(CStr(N) & " " & CStr(Err.Number))
End Sub
`;

  function start(add: (call: ScriptHostCall) => void, script = SCRIPT, count = 0): { rig: Rig; calc: ScriptHostObject; instance: ScriptHostInstance } {
    const rig = newRig();
    let stored = count;
    const calc = new ScriptHostObject(iface(CALC_JSON)).method('Add', add)
      .property('Count', () => ScriptValue.long(stored), (v) => (stored = v.longValue!));
    return { rig, calc, instance: rig.create(script, new ScriptBindings().bindHostObject('calc', calc)) };
  }

  const sum = (c: ScriptHostCall) => c.arguments[0]!.longValue! + c.arguments[1]!.longValue!;

  it('continues the statement on a synchronous completion', () => {
    const calls: ScriptHostCall[] = [];
    const { rig, instance } = start((c) => {
      calls.push(c);
      c.complete(ScriptValue.long(sum(c)));
    });
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 5 0 @0']);
    expect(calls.length).toBe(1);
    expect([calls[0]!.number, calls[0]!.binding, calls[0]!.member]).toEqual([1, 'calc', 'Add']);
    expect(calls[0]!.isCompleted).toBe(true);
    expect(rig.of('script-host-call').length).toBe(1);
    const call = rig.of('script-host-call')[0]!;
    expect([call.object, call.member, call.call, call.arguments!.map((a) => a.longValue)]).toEqual(['calc', 'Add', 1, [2, 3]]);
    const results = rig.of('script-host-result');
    expect(results.length).toBe(1);
    expect(results[0]!.result!.longValue).toBe(5);
    expect(results[0]!.errorNumber).toBeNull();
  });

  it('resumes at the next settle on a deferred completion', () => {
    let pending: ScriptHostCall | null = null;
    const { rig, instance } = start((c) => (pending = c));
    const execution = rig.run(instance);
    rig.advance(100);
    expect(rig.raised).toEqual([]);
    expect(execution.state).toBe('running');
    expect(rig.steps).toEqual([100]); // a pending host call is not a request: no runtime step before the target
    pending!.complete(ScriptValue.long(9));
    pending!.complete(ScriptValue.long(10)); // every completion after the first is ignored
    rig.advance(250);
    expect(rig.raised).toEqual(['Out 9 0 @100']);
    expect(rig.of('script-host-result').map((e) => e.timeMs)).toEqual([100]);
  });

  it('takes a completion delivered from a Promise continuation at the next settle, before the clock moves', async () => {
    let pending: ScriptHostCall | null = null;
    const { rig, instance } = start((c) => (pending = c));
    rig.run(instance);
    rig.advance(0);
    await Promise.resolve().then(() => pending!.complete(ScriptValue.long(4)));
    rig.advance(1);
    expect(rig.raised).toEqual(['Out 4 0 @0']); // input is taken by the settle at T, before the clock moves
  });

  for (const [number, expected] of [[20_000, 20_000], [29_999, 29_999], [undefined, 1060]] as const) {
    it(`fails with host error ${expected}`, () => {
      const { rig, instance } = start((c) => c.fail(number));
      rig.run(instance);
      rig.advance(0);
      expect(rig.raised).toEqual([`Out 0 ${expected} @0`]);
      expect(rig.of('script-host-result').map((e) => e.errorNumber)).toEqual([expected]);
    });
  }

  it('makes a ScriptHostCallError thrown by a handler a host error', () => {
    const { rig, instance } = start(() => {
      throw new ScriptHostCallError(21_000);
    });
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 0 21000 @0']);
  });

  it('makes broken handlers error 1060 and lets misuse inside a handler propagate', () => {
    let misuse: unknown;
    const first = start((c) => {
      try {
        c.fail(19_999);
      } catch (error) {
        misuse = error;
      }
      throw new SyntaxError('host bug');
    });
    first.rig.run(first.instance);
    first.rig.advance(0);
    expect(misuse).toBeInstanceOf(ScriptHostMisuseError);
    expect(first.rig.raised).toEqual(['Out 0 1060 @0']); // the handler threw (its own bug, after a misuse it caught): 1060

    const second = start((c) => c.fail(5));
    second.rig.run(second.instance);
    // a misuse escaping the handler propagates as misuse
    expect(() => second.rig.host.advance(0)).toThrow(ScriptHostMisuseError);

    const third = start((c) => c.complete(ScriptValue.string('five')));
    third.rig.run(third.instance);
    third.rig.advance(0);
    expect(third.rig.raised).toEqual(['Out 0 1060 @0']); // a function result that does not convert

    const fourth = start(() => {
      throw new Error('host bug');
    });
    fourth.rig.run(fourth.instance);
    fourth.rig.advance(0);
    expect(fourth.rig.raised).toEqual(['Out 0 1060 @0']);
  });

  it('raises 438 for an optional member the host does not implement', () => {
    const { rig, instance } = start((c) => c.complete(ScriptValue.long(0)), `Event Out(ByVal S As String)
Dim C As Calc
Public Sub Main()
    Set C = HostObject("calc")
    On Error Resume Next
    C.Hint
    RaiseEvent Out(CStr(Err.Number) & " " & Err.Source)
End Sub
`);
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 438 calc @0']);
    expect(rig.of('script-host-call')).toEqual([]); // no host call is made (§10.2)
  });

  it('treats a required member the host does not implement as misuse', () => {
    const rig = newRig();
    const calc = new ScriptHostObject(iface(CALC_JSON)).method('Add', (c) => c.complete());
    expect(() => rig.host.createInstance(parse(SCRIPT), new ScriptBindings().bindHostObject('calc', calc))).toThrow(ScriptHostMisuseError);
    expect(rig.host.instances).toEqual([]);
    expect(() => calc.method('Missing', () => {})).toThrow(ScriptHostMisuseError);
    expect(() => calc.property('Add', () => ScriptValue.long(0))).toThrow(ScriptHostMisuseError);
    expect(() => calc.property('Count', () => ScriptValue.long(0))).toThrow(ScriptHostMisuseError); // readwrite needs a setter
  });

  it('cancels an abandoned call and ignores its late completion', () => {
    let pending: ScriptHostCall | null = null;
    const { rig, instance } = start((c) => (pending = c));
    const execution = rig.run(instance);
    rig.advance(10);
    expect(pending!.isCancelled).toBe(false);
    let signalled = false;
    pending!.onCancel(() => (signalled = true));
    execution.cancel();
    expect(pending!.isCancelled).toBe(true);
    expect(signalled).toBe(true);
    pending!.complete(ScriptValue.long(1));
    rig.advance(20);
    expect(rig.raised).toEqual([]);
    expect(execution.state).toBe('cancelled');
    expect(rig.of('script-host-result')).toEqual([]);
  });

  it('reads and writes properties synchronously', () => {
    const { rig, instance } = start((c) => c.complete(ScriptValue.long(0)), `Event Out(ByVal S As String)
Dim C As Calc
Public Sub Main()
    Set C = HostObject("calc")
    C.Count = C.Count + 40
    RaiseEvent Out(CStr(C.Count))
End Sub
`, 2);
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 42 @0']);
  });

  it('makes a failing property accessor error 1060 with the binding name as source', () => {
    const rig = newRig();
    const calc = new ScriptHostObject(iface(CALC_JSON)).method('Add', (c) => c.complete(ScriptValue.long(0)))
      .property('Count', () => {
        throw new Error('broken');
      }, () => {
        throw new Error('broken');
      });
    const instance = rig.create(OUT + 'Dim C As Calc\nPublic Sub Main()\n    Set C = HostObject("calc")\n    On Error Resume Next\n    Dim N As Long\n    N = C.Count\n    RaiseEvent Out(Err.Number & " " & Err.Source)\n    Err.Clear\n    C.Count = 1\n    RaiseEvent Out(Err.Number & " " & Err.Source)\nEnd Sub\n',
      new ScriptBindings().bindHostObject('calc', calc));
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out 1060 calc @0', 'Out 1060 calc @0']);
  });

  it('delivers events to every bound instance and stops after disposal', () => {
    const LISTENER = `Event Out(ByVal S As String)
Dim WithEvents C As Calc
Public Sub Main()
    Set C = HostObject("calc")
End Sub
Private Sub C_Rang(ByVal N As Long)
    RaiseEvent Out(CStr(N))
End Sub
`;
    const rig = newRig();
    const calc = new ScriptHostObject(iface(CALC_JSON)).method('Add', (c) => c.complete(ScriptValue.long(0)))
      .property('Count', () => ScriptValue.long(0), () => {});
    const bindings = new ScriptBindings().bindHostObject('calc', calc);
    const one = rig.create(LISTENER, bindings);
    const two = rig.create(LISTENER, bindings);
    expect(calc.bindingCount).toBe(2);
    rig.run(one);
    rig.run(two);
    rig.advance(0);
    calc.raiseEvent('Rang', [ScriptValue.integer(7)]); // converted to the parameter type (Long)
    rig.advance(10);
    expect(rig.raised).toEqual(['Out 7 @0', 'Out 7 @0']); // queued at the settle at T (0), before the clock moves
    expect(() => calc.raiseEvent('Rang')).toThrow(ScriptHostMisuseError);
    expect(() => calc.raiseEvent('Missing')).toThrow(ScriptHostMisuseError);
    expect(() => calc.raiseEvent('Rang', [ScriptValue.string('x')])).toThrow(ScriptHostMisuseError);
    one.dispose();
    expect(calc.bindingCount).toBe(1);
    calc.raiseEvent('Rang', [ScriptValue.long(8)]);
    rig.advance(20);
    expect(rig.raised).toEqual(['Out 7 @0', 'Out 7 @0', 'Out 8 @10']);
    two.dispose();
    expect(calc.bindingCount).toBe(0);
    expect(rig.host.instances).toEqual([]);
  });

  it('completes an asynchronous method as host input of the next advance', async () => {
    const rig = newRig();
    let resolve!: (v: ScriptValue) => void;
    const calc = new ScriptHostObject(iface(CALC_JSON))
      .asyncMethod('Add', (args) => (args[0]!.longValue === 0 ? Promise.reject(new ScriptHostCallError(25_000)) : new Promise((r) => (resolve = r))))
      .property('Count', () => ScriptValue.long(0), () => {});
    const instance = rig.create(OUT + 'Dim C As Calc\nPublic Sub Main()\n    Set C = HostObject("calc")\n    On Error Resume Next\n    RaiseEvent Out(CStr(C.Add(1, 2)))\n    Dim N As Long\n    N = C.Add(0, 0)\n    RaiseEvent Out(CStr(N) & " " & Err.Number)\nEnd Sub\n',
      new ScriptBindings().bindHostObject('calc', calc));
    rig.run(instance);
    rig.advance(100);
    expect(rig.raised).toEqual([]);
    resolve(ScriptValue.long(3));
    await new Promise((r) => setTimeout(r, 0));
    rig.advance(150); // taken at T = 100 before the clock moves
    expect(rig.raised).toEqual(['Out 3 @100']);
    await new Promise((r) => setTimeout(r, 0));
    rig.advance(200);
    expect(rig.raised).toEqual(['Out 3 @100', 'Out 0 25000 @150']);
  });

  it('aborts the signal of an asynchronous method when the script abandons the call', async () => {
    const rig = newRig();
    let signal: AbortSignal | null = null;
    const calc = new ScriptHostObject(iface(CALC_JSON))
      .asyncMethod('Add', (_args, s) => {
        signal = s;
        return new Promise(() => {});
      })
      .property('Count', () => ScriptValue.long(0), () => {});
    const instance = rig.create(OUT + 'Dim C As Calc\nPublic Sub Main()\n    Set C = HostObject("calc")\n    RaiseEvent Out(CStr(C.Add(1, 2)))\nEnd Sub\n',
      new ScriptBindings().bindHostObject('calc', calc));
    const execution = rig.run(instance);
    rig.advance(10);
    expect(signal!.aborted).toBe(false);
    execution.cancel();
    expect(signal!.aborted).toBe(true);
  });
});
