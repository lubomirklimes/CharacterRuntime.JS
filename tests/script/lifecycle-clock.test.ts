import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/index.js';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptBindings, ScriptHost, ScriptHostMisuseError, ScriptHostObject, type ScriptHostExecution, type ScriptHostInstance,
} from '../../src/script/index.js';
import { CALC_JSON, iface, parse, Rig, runtimeSource } from './support.js';

const rigs: Rig[] = [];
const newRig = () => {
  const rig = new Rig();
  rigs.push(rig);
  return rig;
};
afterEach(() => {
  for (const rig of rigs.splice(0)) rig.dispose();
});

const misuse = (kind: ScriptHostMisuseError['kind']) => (error: unknown) => error instanceof ScriptHostMisuseError && error.kind === kind;
function expectMisuse(f: () => unknown, kind: ScriptHostMisuseError['kind']): void {
  let thrown: unknown;
  try {
    f();
  } catch (error) {
    thrown = error;
  }
  expect(misuse(kind)(thrown), String(thrown)).toBe(true);
}

// Instance and host lifetime (CharacterScript.md §9.7, §10.1): disposal ends the executions, cancels their requests, unloads script-owned
// characters and unbinds host objects; nothing of a disposed instance stays reachable from the script host or its host objects.
describe('script host lifecycle', () => {
  const BUSY = `
Dim A As Character
Dim G As Character
Dim WithEvents C As Calc
Public Sub Main()
    Set C = HostObject("calc")
    Set G = LoadCharacter("guide")
    Set A = HostCharacter("a")
    A.Play "Forever"
End Sub
Private Sub C_Rang(ByVal N As Long)
    Sleep 10000
End Sub
`;
  const calc = () => new ScriptHostObject(iface(CALC_JSON)).method('Add', (c) => c.complete(ScriptValue.long(0)))
    .property('Count', () => ScriptValue.long(0), () => {});

  function bindings(rig: Rig, object: ScriptHostObject): ScriptBindings {
    const b = new ScriptBindings({ resolver: { characters: () => runtimeSource() } });
    b.bindCharacter('a', rig.agents.agents.find((a) => a.name === 'a') ?? rig.agent());
    b.bindHostObject('calc', object);
    return b;
  }

  function startAndDispose(rig: Rig, object: ScriptHostObject): void {
    const instance = rig.create(BUSY, bindings(rig, object));
    const execution = rig.run(instance);
    rig.advance(rig.host.processedTime + 100);
    object.raiseEvent('Rang', [ScriptValue.long(1)]);
    rig.advance(rig.host.processedTime + 100);
    expect(rig.agents.agents.length).toBe(2);
    expect(rig.host.liveRequests.length).toBeGreaterThan(0);
    instance.dispose();
    instance.dispose(); // idempotent
    expect(execution.state).toBe('cancelled'); // §9.7: cancelled as in §9.6
    expect(execution.result).not.toBeNull();
    expectMisuse(() => instance.run(), 'disposed');
  }

  it('leaves nothing behind after an instance is disposed', async () => {
    const rig = newRig();
    const object = calc();
    startAndDispose(rig, object);
    expect(rig.host.instances).toEqual([]);
    expect(rig.host.liveRequests).toEqual([]);
    expect(object.bindingCount).toBe(0);
    expect(rig.agents.agents.map((a) => a.name)).toEqual(['a']); // the host-bound character stays, the loaded one is gone
    expect(rig.agents.agents[0]!.queuedRequests).toEqual([]);
    expect(rig.agents.agents[0]!.activeRequest).toBeNull(); // its request was cancelled
  });

  it('does not accumulate state over many instances', () => {
    const rig = newRig();
    const object = calc();
    for (let i = 0; i < 25; i++) startAndDispose(rig, object);
    expect(rig.host.instances).toEqual([]);
    expect(rig.host.liveRequests).toEqual([]);
    expect(object.bindingCount).toBe(0);
    expect(rig.agents.agents.length).toBe(1);
  });

  it('ends every instance when the script host is disposed', async () => {
    const rig = newRig();
    const object = calc();
    const one = rig.create(BUSY, bindings(rig, object));
    const two = rig.create(BUSY, bindings(rig, object));
    const first = rig.run(one), second = rig.run(two);
    rig.advance(50);
    rig.host.dispose();
    expect(one.isDisposed && two.isDisposed).toBe(true);
    expect([first.state, second.state]).toEqual(['cancelled', 'cancelled']);
    expect((await first.completion).state).toBe('cancelled');
    expect(object.bindingCount).toBe(0);
    expect(rig.agents.agents.length).toBe(1); // the agent host is not owned: only the script-owned characters left
    expectMisuse(() => rig.host.advance(100), 'disposed');
    rig.host.dispose();
  });

  it('checks bindings at creation', () => {
    const rig = newRig(), other = newRig();
    const b = new ScriptBindings().bindCharacter('a', other.agent());
    expectMisuse(() => rig.host.createInstance(parse('Public Sub Main()\nEnd Sub\n'), b), 'invalid-argument');
    // A script that names an unbound host character is refused with its diagnostics.
    const refused = rig.host.createInstance(parse('Dim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("x")\nEnd Sub\n'));
    expect(refused.succeeded).toBe(false);
    expect(refused.refusals.length).toBeGreaterThan(0);
    expect(() => refused.get()).toThrow();
    expectMisuse(() => new ScriptHost(rig.agents, new ManualClock()), 'invalid-argument');
    // A host object without its required members is misuse.
    const incomplete = new ScriptHostObject(iface(CALC_JSON));
    expectMisuse(() => rig.host.createInstance(parse('Public Sub Main()\nEnd Sub\n'), new ScriptBindings().bindHostObject('calc', incomplete)), 'invalid-argument');
  });

  it('resolves names at creation with the descriptions in the bindings', () => {
    const rig = newRig();
    const tree = parse('Dim G As Character\nPublic Sub Main()\n    Set G = LoadCharacter("robot")\nEnd Sub\n');
    // Without descriptions the id is resolved at run time (1031); with them, it refuses the instance (CS §14).
    expect(rig.host.createInstance(tree).succeeded).toBe(true);
    const described = new ScriptBindings({ characterDescriptions: [{ id: 'guide', animations: ['Wave'], states: [] }], resourceDescriptions: [] });
    expect(rig.host.createInstance(tree, described).refusals).toEqual(['character-unresolved']);
  });

  it('takes a snapshot of the bindings', () => {
    const rig = newRig();
    const a = rig.agent('a');
    const b = new ScriptBindings().bindCharacter('a', a);
    const instance = rig.create('Event Out(ByVal S As String)\nDim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\n    RaiseEvent Out(A.Name)\nEnd Sub\n', b);
    b.bindCharacter('a', rig.agent('b'));
    rig.run(instance);
    rig.advance(0);
    expect(rig.raised).toEqual(['Out a @0']);
  });
});

// The advance loop of CharacterScript.md §9.3: T moves only through `advance`, to Sleep deadlines and — while a request is awaited — to the
// agent host's next due time (R2), never by fixed polling; the debugger freezes T; misuse throws.
describe('script host clock', () => {
  const OUT = 'Event Out(ByVal S As String)\n';

  it('steps only to Sleep deadlines without requests', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    Sleep 1000\n    RaiseEvent Out("a")\n    Sleep 500\n    RaiseEvent Out("b")\nEnd Sub\n');
    const execution = rig.run(instance);
    const result = rig.advance(10_000);
    expect(rig.steps).toEqual([1000, 1500, 10_000]);
    expect(rig.raised).toEqual(['Out a @1000', 'Out b @1500']);
    expect(execution.state).toBe('completed');
    expect(rig.host.processedTime).toBe(10_000);
    expect(rig.clock.nowMs).toBe(10_000);
    expect(result.reachedTarget).toBe(true);
    expect(result.processedTime).toBe(10_000);
  });

  it('steps to the agent host due times only while a request is awaited', () => {
    const rig = newRig();
    const b = new ScriptBindings().bindCharacter('a', rig.agent());
    const instance = rig.create(OUT + 'Dim A As Character\nPublic Sub Main()\n    Set A = HostCharacter("a")\n    A.Play "Greet"\n    RaiseEvent Out("done")\nEnd Sub\n', b);
    rig.run(instance);
    rig.advance(5000);
    // Greet has three 100 ms frames: the loop visits the frame boundaries (R2), then jumps to the target.
    const ended = rig.of('script-request-ended');
    expect(ended.length).toBe(1);
    expect(ended[0]!.timeMs).toBe(300);
    expect(ended[0]!.status).toBe('completed');
    expect(rig.raised).toEqual(['Out done @300']);
    expect([...rig.steps].sort((x, y) => x - y)).toEqual(rig.steps);
    expect(new Set(rig.steps).size).toBe(rig.steps.length);
    for (const t of rig.steps) expect(t % 100).toBe(0);
    expect(rig.steps.length).toBeLessThanOrEqual(6);
    expect(rig.steps.at(-1)).toBe(5000);
  });

  it('settles without moving the clock when advanced to the processed time', async () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("x")\nEnd Sub\n');
    const execution = rig.run(instance);
    const pending = execution.completion;
    rig.advance(0);
    expect(rig.steps).toEqual([]);
    expect(rig.raised).toEqual(['Out x @0']);
    expect(execution.state).toBe('completed');
    expect((await pending).state).toBe('completed');
    expect((await execution.completion).get()).toBe('completed');
  });

  it('throws for misuse of advance', () => {
    const rig = newRig();
    rig.advance(100);
    expectMisuse(() => rig.host.advance(99), 'invalid-argument');
    expectMisuse(() => rig.host.advance(Number.NaN), 'invalid-argument');
    expectMisuse(() => rig.host.advance(Number.POSITIVE_INFINITY), 'invalid-argument');
    rig.clock.advance(5);
    expectMisuse(() => rig.host.advance(200), 'invalid-operation');
  });

  it('is not reentrant', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("x")\nEnd Sub\n');
    let inner: unknown;
    instance.onEventRaised = () => {
      try {
        rig.host.advance(50);
      } catch (error) {
        inner = error;
      }
    };
    rig.run(instance);
    rig.advance(10);
    expect(misuse('invalid-operation')(inner)).toBe(true);
  });

  it('freezes the processed time while the debugger suspends an instance', () => {
    const rig = newRig();
    const instance = rig.create(OUT + 'Public Sub Main()\n    Sleep 100\n    RaiseEvent Out("a")\nEnd Sub\n');
    instance.suspend();
    const execution = rig.run(instance);
    const result = rig.advance(1000);
    expect(result.reachedTarget).toBe(false);
    expect(instance.isSuspended).toBe(true);
    expect(rig.host.isSuspended).toBe(true);
    expect(rig.host.processedTime).toBe(0);
    expect(rig.clock.nowMs).toBe(0);
    expect(instance.suspendedStatement).not.toBeNull();
    expect(instance.frames(execution).length).toBeGreaterThan(0);
    expect(execution.state).toBe('running');
    // Resumed, the Sleep counts from the frozen T, not from the target of the suspended call.
    instance.resume();
    rig.advance(1000);
    expect(rig.raised).toEqual(['Out a @100']);
    expect(execution.state).toBe('completed');
  });

  it('numbers executions per script host across instances', () => {
    const rig = newRig();
    const one = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("1")\nEnd Sub\n');
    const two = rig.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("2")\nEnd Sub\n');
    const a = rig.run(one), b = rig.run(two);
    expect([a.id, b.id]).toEqual([1, 2]);
    expect(one.run().refusals).toEqual(['instance-busy']);
    rig.advance(0);
    expect(rig.run(one).id).toBe(3);
    rig.advance(0);
    // Instances settle in creation order.
    expect(rig.raised).toEqual(['Out 1 @0', 'Out 2 @0', 'Out 1 @0']);
  });

  it('reports run refusals instead of throwing', () => {
    const rig = newRig();
    const instance: ScriptHostInstance = rig.create('Public Sub Main(ByVal N As Long)\nEnd Sub\n');
    expect(instance.run('Other').refusals).toEqual(['unknown-entry']);
    expect(instance.run('Main').refusals).toEqual(['argument-missing']);
    expect(() => instance.run('Main').get()).toThrow();
    const started: ScriptHostExecution = instance.run('Main', [ScriptValue.long(1)]).get();
    expect(started.entry).toBe('Main');
    expect(instance.run('Main', null, [{ name: 'n', value: ScriptValue.long(2) }]).refusals).toEqual(['instance-busy']);
  });

  it('rejects an invalid advance budget', () => {
    const rig = newRig();
    expect(rig.host.advanceBudget).toBe(ScriptHost.defaultAdvanceBudget);
    expectMisuse(() => rig.host.setAdvanceBudget(0), 'invalid-argument');
    expectMisuse(() => rig.host.setAdvanceBudget(1.5), 'invalid-argument');
    rig.host.setAdvanceBudget(10);
    expect(rig.host.advanceBudget).toBe(10);
  });
});
