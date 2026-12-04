// The debugger and inspection contract of CharacterScript.md §16.6 on the public SDK: suspension reasons and their precedence, pending
// pauses, no branch starting while suspended, execution contexts and their frames, variable categories, array metadata and pages, misuse,
// and passive inspection changing nothing. (The conformance group S17 covers the canonical results.)
import { afterEach, describe, expect, it } from 'vitest';
import { ScriptValue } from '../../src/basic/values/index.js';
import {
  ScriptExecutionContext, ScriptHostMisuseError, type ScriptDebugVariable, type ScriptHostInstance,
} from '../../src/script/index.js';
import { Rig, ScriptBindings, statementId as id } from './support.js';

const OUT = 'Event Out(ByVal S As String)\n';

let rig: Rig;
afterEach(() => rig?.dispose());

function fresh(): Rig {
  rig = new Rig();
  return rig;
}

describe('suspension points and reasons (§16.6)', () => {
  it('starts no branch while the instance is suspended: the remaining branches start right after the suspended one blocks', () => {
    const r = fresh();
    const instance = r.create(OUT + `
Public Sub Main()
    Parallel
    Branch
        RaiseEvent Out("one")
        Sleep 10
        RaiseEvent Out("one later")
    Branch
        RaiseEvent Out("two")
    End Parallel
End Sub
`);
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("one")')]);
    r.run(instance);
    expect(r.advance(0).reachedTarget).toBe(false);
    expect(instance.isSuspended).toBe(true);
    expect(r.raised).toEqual([]);
    const contexts = instance.executionContexts();
    expect(contexts.map((c) => c.state)).toEqual(['waiting', 'suspended', 'not-started']);
    expect(contexts[0]!.wait).toBe('branches');
    expect(contexts[2]!.callStack).toEqual([]);
    // more advances while suspended run nothing
    expect(r.advance(0).reachedTarget).toBe(false);
    expect(r.raised).toEqual([]);
    instance.setBreakpoints([]);
    instance.resume();
    r.advance(20);
    // the same order as without the suspension
    expect(r.raised).toEqual(['Out one @0', 'Out two @0', 'Out one later @10']);
  });

  it('resumes nested Parallel starts innermost first', () => {
    const r = fresh();
    const instance = r.create(OUT + `
Public Sub Main()
    Parallel
    Branch
        Parallel
        Branch
            RaiseEvent Out("i1")
            Sleep 5
        Branch
            RaiseEvent Out("i2")
        End Parallel
    Branch
        RaiseEvent Out("o2")
    End Parallel
End Sub
`);
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("i1")')]);
    r.run(instance);
    r.advance(0);
    expect(r.raised).toEqual([]);
    expect(instance.executionContexts().map((c) => [c.branch.length, c.state])).toEqual([
      [0, 'waiting'], [1, 'waiting'], [2, 'suspended'], [2, 'not-started'], [1, 'not-started'],
    ]);
    instance.setBreakpoints([]);
    instance.resume();
    r.advance(10);
    expect(r.raised).toEqual(['Out i1 @0', 'Out i2 @0', 'Out o2 @0']);
    expect(r.of('script-ended').map((e) => e.status)).toEqual(['completed']);
  });

  it('reports an explicit pause with reason pause; a breakpoint wins at the same statement and satisfies the pause', () => {
    const r = fresh();
    const instance = r.create(OUT + 'Public Sub Main()\n    Sleep 10\n    RaiseEvent Out("a")\n    RaiseEvent Out("b")\nEnd Sub\n');
    r.run(instance);
    r.advance(5);
    expect(instance.suspendReason).toBeNull();
    instance.suspend();
    expect(instance.suspendPending).toBe(true);
    instance.suspend(); // requesting again changes nothing
    expect(instance.suspendPending).toBe(true);
    r.advance(100);
    expect(instance.isSuspended).toBe(true);
    expect(instance.suspendReason).toBe('pause');
    expect(instance.suspendPending).toBe(false);
    const paused = r.of('script-paused');
    expect(paused.map((e) => [e.reason, e.statement, e.branch])).toEqual([['pause', id(instance, 'RaiseEvent Out("a")'), []]]);
    expect(r.host.processedTime).toBe(10);
    // a breakpoint and a pending pause at the same statement: breakpoint, and the pause is satisfied
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("b")')]);
    instance.resume();
    instance.suspend();
    expect(instance.suspendPending).toBe(true);
    r.advance(100);
    expect(instance.suspendReason).toBe('breakpoint');
    expect(instance.suspendPending).toBe(false);
    instance.resume();
    r.advance(100);
    expect(r.of('script-paused').map((e) => e.reason)).toEqual(['pause', 'breakpoint']);
    expect(r.raised).toEqual(['Out a @10', 'Out b @10']);
  });

  it('a step and a pending pause at the same statement report step', () => {
    const r = fresh();
    const instance = r.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("a")\n    RaiseEvent Out("b")\nEnd Sub\n');
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("a")')]);
    r.run(instance);
    r.advance(0);
    instance.setBreakpoints([]);
    instance.stepOver();
    instance.suspend();
    r.advance(0);
    expect(instance.suspendReason).toBe('step');
    expect(instance.suspendPending).toBe(false);
  });

  it('suspend while suspended does nothing: resuming does not suspend again at once', () => {
    const r = fresh();
    const instance = r.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("a")\n    RaiseEvent Out("b")\nEnd Sub\n');
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("a")')]);
    r.run(instance);
    r.advance(0);
    instance.suspend();
    expect(instance.suspendPending).toBe(false);
    instance.setBreakpoints([]);
    instance.resume();
    expect(r.advance(0).reachedTarget).toBe(true);
    expect(r.raised).toEqual(['Out a @0', 'Out b @0']);
  });
});

describe('withdrawing and keeping a pending pause (§16.6)', () => {
  it('cancelSuspend withdraws only a pending pause and changes nothing else', () => {
    const r = fresh();
    const instance = r.create(OUT + 'Public Sub Main()\n    Sleep 10\n    RaiseEvent Out("a")\n    RaiseEvent Out("b")\nEnd Sub\n');
    expect(instance.cancelSuspend()).toBe(false); // nothing pending
    r.run(instance);
    r.advance(5);
    instance.suspend();
    const t = r.host.processedTime;
    expect(instance.cancelSuspend()).toBe(true);
    expect(instance.suspendPending).toBe(false);
    expect(r.host.processedTime).toBe(t);
    expect(r.raised).toEqual([]);
    expect(instance.cancelSuspend()).toBe(false);
    // while suspended it never resumes
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("a")')]);
    r.advance(100);
    expect(instance.isSuspended).toBe(true);
    expect(instance.cancelSuspend()).toBe(false);
    expect(instance.isSuspended).toBe(true);
    expect(r.advance(100).reachedTarget).toBe(false);
    instance.setBreakpoints([]);
    instance.resume();
    r.advance(100);
    expect(r.raised).toEqual(['Out a @10', 'Out b @10']);
  });

  it('cancelSuspend keeps an active step', () => {
    const r = fresh();
    const instance = r.create(OUT + 'Public Sub Main()\n    RaiseEvent Out("a")\n    Sleep 10\n    RaiseEvent Out("b")\nEnd Sub\n');
    instance.setBreakpoints([id(instance, 'Sleep 10')]);
    r.run(instance);
    r.advance(0);
    instance.setBreakpoints([]);
    instance.stepOver(); // the step target is the statement after the Sleep
    r.advance(5);
    instance.suspend();
    expect(instance.cancelSuspend()).toBe(true);
    r.advance(100);
    expect(instance.suspendReason).toBe('step');
    expect(instance.suspendedStatement).toBe(id(instance, 'RaiseEvent Out("b")'));
    expect(r.host.processedTime).toBe(10);
  });

  it('a pending pause outlives completion and cancellation, takes effect in a later execution, and is cleared by disposal', () => {
    const r = fresh();
    const a = r.agent();
    const instance = r.create(`
Dim A As Character
Public Sub Main()
    Set A = HostCharacter("a")
    A.Play "Greet"
End Sub
Public Sub Waits()
    Sleep 1000
End Sub
`, new ScriptBindings().bindCharacter('a', a));
    r.run(instance);
    r.advance(100);
    instance.suspend();
    r.advance(1000); // Main ends without another statement
    expect(instance.isIdle).toBe(true);
    expect(instance.suspendPending).toBe(true);
    const waits = r.run(instance, 'Waits');
    r.advance(1000);
    expect(instance.isSuspended).toBe(true);
    expect(instance.suspendReason).toBe('pause');
    expect(instance.executionContexts().map((c) => c.execution.entry)).toEqual(['Waits']);
    instance.resume();
    r.advance(1000);
    instance.suspend();
    expect(waits.cancel()).toBe(true); // cancelling the execution keeps the pause pending
    expect(instance.suspendPending).toBe(true);
    instance.dispose();
    expect(instance.suspendPending).toBe(false);
  });

  it('End clears a pending pause and an ended instance takes none', () => {
    const r = fresh();
    const instance = r.create('Public Sub Main()\n    Sleep 10\nEnd Sub\nPublic Sub Finish()\n    End\nEnd Sub\n');
    instance.suspend();
    expect(instance.suspendPending).toBe(true);
    r.run(instance, 'Finish');
    // the pause takes effect before End, a suspension point
    r.advance(0);
    expect(instance.suspendReason).toBe('pause');
    // a pause requested while End runs (from the listener of its events) does not stay pending
    instance.onScriptEvent = () => instance.suspend();
    instance.resume();
    r.advance(0);
    expect(instance.isEnded).toBe(true);
    expect(instance.suspendPending).toBe(false);
    instance.suspend();
    expect(instance.suspendPending).toBe(false);
  });
});

describe('execution contexts and frames (§16.6)', () => {
  it('lists snapshots; frames follow the live context, also of a branch that is not suspended', () => {
    const r = fresh();
    const instance = r.create(OUT + `
Dim Count As Long
Public Sub Main()
    Dim Mine As Long
    Mine = 7
    Parallel
    Branch
        Count = 1
        Sleep 30
    Branch
        Sleep 10
        Helper 3
    End Parallel
End Sub
Sub Helper(ByVal N As Long)
    Sleep 50
End Sub
`);
    r.run(instance);
    r.advance(20);
    expect(instance.isSuspended).toBe(false);
    const contexts = instance.executionContexts();
    expect(contexts.length).toBe(3);
    const [main, first, helper] = contexts as [ScriptExecutionContext, ScriptExecutionContext, ScriptExecutionContext];
    expect([main.kind, main.parent, main.parallel, main.wait]).toEqual(['execution', null, null, 'branches']);
    expect(first.parallel).toEqual({ statement: id(instance, 'Parallel'), any: false, position: 1 });
    expect([first.wait, first.wakeTimeMs]).toEqual(['sleep', 30]);
    expect(helper.kind).toBe('branch');
    expect(helper.parent).toEqual([]);
    expect(helper.wait).toBe('sleep');
    expect(helper.wakeTimeMs).toBe(60);
    expect(helper.procedure).toBe('Helper');
    expect(helper.callStack.map((f) => f.procedure)).toEqual(['Helper', 'Main']);
    const frames = instance.frames(helper);
    expect(frames.map((f) => f.procedure)).toEqual(['Helper', 'Main']);
    const n = frames[0]!.variables[0]!;
    expect([n.name, n.category, n.passing]).toEqual(['N', 'parameter', 'ByVal']);
    expect(n.value?.equals(ScriptValue.long(3))).toBe(true);
    expect(frames[1]!.variables.find((v) => v.name === 'Mine')!.value?.longValue).toBe(7);
    expect(helper.isSuspension).toBe(false);
    expect(helper.is(helper.execution, helper.branch)).toBe(true);
    expect(helper.is(helper.execution, [])).toBe(false);
    // the snapshot never changes; the finished context has no frames
    r.advance(100);
    expect(helper.state).toBe('waiting');
    expect(Object.isFrozen(helper)).toBe(true);
    expect(instance.frames(helper)).toEqual([]);
    expect(instance.executionContexts()).toEqual([]);
  });

  it('script-paused identifies the suspended context', () => {
    const r = fresh();
    const instance = r.create(OUT + `
Public Sub Main()
    Parallel
    Branch
        Sleep 10
    Branch
        Sleep 20
        RaiseEvent Out("x")
    End Parallel
End Sub
`);
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("x")')]);
    r.run(instance);
    r.advance(100);
    const paused = r.of('script-paused');
    expect(paused.length).toBe(1);
    const suspended = instance.executionContexts().filter((c) => c.isSuspension);
    expect(suspended.length).toBe(1);
    expect(suspended[0]!.is(paused[0]!.execution, paused[0]!.branch)).toBe(true);
    expect(suspended[0]!.state).toBe('suspended');
    expect(suspended[0]!.parallel!.position).toBe(2);
    // frames(execution) gives the suspended context, with the legacy eager elements
    expect(instance.frames(paused[0]!.execution!)[0]!.statement).toBe(id(instance, 'RaiseEvent Out("x")'));
  });

  it('refuses foreign and disposed targets and invalid pages', () => {
    const r = fresh();
    const one = r.create('Public Sub Main()\n    Sleep 10\nEnd Sub\n');
    const two = r.create('Dim A() As Long\nPublic Sub Main()\n    Sleep 10\nEnd Sub\n');
    r.run(one);
    r.advance(0);
    const context = one.executionContexts()[0]!;
    const misuse = (f: () => unknown, kind: string) => {
      try {
        f();
      } catch (e) {
        expect(e).toBeInstanceOf(ScriptHostMisuseError);
        expect((e as ScriptHostMisuseError).kind).toBe(kind);
        return;
      }
      throw new Error('no misuse error');
    };
    misuse(() => two.frames(context), 'invalid-argument');
    const array = two.moduleVariables({ elements: false })[0]!;
    misuse(() => one.arrayElements(array, 0, 1), 'invalid-argument');
    misuse(() => one.arrayInfo(array), 'invalid-argument');
    misuse(() => two.arrayElements(array, -1, 1), 'invalid-argument');
    misuse(() => two.arrayElements(array, 0, -1), 'invalid-argument');
    misuse(() => two.arrayElements(array, 0.5, 1), 'invalid-argument');
    misuse(() => two.arrayElements({ ...array }, 0, 1), 'invalid-argument'); // a copy is not a variable the instance reported
    expect(two.arrayElements(array, 0, 10)).toEqual([]); // no storage
    one.dispose();
    misuse(() => one.executionContexts(), 'disposed');
    misuse(() => one.frames(context), 'disposed');
    misuse(() => one.moduleVariables(), 'disposed');
    misuse(() => one.cancelSuspend(), 'disposed');
    expect(one.suspendPending).toBe(false);
  });
});

describe('variables and arrays (§16.6)', () => {
  it('gives array metadata without elements and reads bounded pages', () => {
    const r = fresh();
    const instance = r.create(`
Dim Big() As Double
Dim Small(2 To 3, -1 To 0) As Long
Public Sub Main()
    ReDim Big(1 To 500000)
    Big(250000) = 2.5
    Small(3, 0) = 9
    Sleep 10
    ReDim Big(1 To 3)
End Sub
`);
    r.run(instance);
    r.advance(0);
    const started = performance.now();
    const variables = instance.moduleVariables({ elements: false });
    const elapsed = performance.now() - started;
    const big = variables[0]!;
    expect(big.children).toBeNull();
    expect(big.array).toEqual({ elementType: 'Double', allocated: true, fixed: false, rank: 1, bounds: [{ lower: 1, upper: 500000 }], count: 500000 });
    expect(elapsed).toBeLessThan(200);
    const page = instance.arrayElements(big, 249999, 3);
    expect(page.map((e) => e.name)).toEqual(['(250000)', '(250001)', '(250002)']);
    expect(page[0]!.value?.numericValue).toBe(2.5);
    expect([page[0]!.category, page[0]!.declaration, page[0]!.passing]).toEqual(['element', null, null]);
    expect(instance.arrayElements(big, 0, Number.MAX_SAFE_INTEGER).length).toBe(10_000);
    expect(instance.arrayElements(big, 0, 1000).length).toBe(1000);
    expect(instance.arrayElements(big, 500000, 10)).toEqual([]);
    expect(instance.arrayElements(big, 499999, 10).map((e) => e.name)).toEqual(['(500000)']);
    const small = variables[1]!;
    expect(small.array!.bounds).toEqual([{ lower: 2, upper: 3 }, { lower: -1, upper: 0 }]);
    expect(small.array!.fixed).toBe(true);
    expect(instance.arrayElements(small, 0, 10).map((e) => `${e.name}=${e.value?.longValue}`))
      .toEqual(['(2, -1)=0', '(2, 0)=0', '(3, -1)=0', '(3, 0)=9']);
    // the legacy view keeps its first 1,000 elements and now also has the metadata
    const legacy = instance.moduleVariables()[0]!;
    expect(legacy.children!.length).toBe(1000);
    expect(legacy.array!.count).toBe(500000);
    // the variable's metadata is a snapshot; arrayInfo and pages follow the array's current storage
    r.advance(20);
    expect(big.array!.count).toBe(500000);
    expect(instance.arrayInfo(big).count).toBe(3);
    expect(instance.arrayElements(big, 0, 10).map((e) => e.name)).toEqual(['(1)', '(2)', '(3)']);
  });

  it('classifies variables: parameters (with passing), result, locals, statics, module variables, fields and elements', () => {
    const r = fresh();
    const instance = r.create(OUT + `
Private Type Point
    X As Long
    Y As Long
End Type
Dim WithEvents Owl As Character
Dim Kept As Long
Dim Where As Point
Public Sub Main()
    Dim X As Long
    Dim Values(1 To 2) As Long
    X = 4
    Kept = Twice(X, X, Values)
End Sub
Function Twice(ByVal V As Long, R As Long, A() As Long) As Long
    Static Seen As Long
    Dim Tmp As Long
    Seen = Seen + 1
    Tmp = V * 2
    RaiseEvent Out("here")
    Twice = Tmp
End Function
`);
    instance.setBreakpoints([id(instance, 'RaiseEvent Out("here")')]);
    r.run(instance);
    r.advance(0);
    const context = instance.executionContexts()[0]!;
    const frame = instance.frames(context)[0]!;
    expect(frame.variables.map((v) => [v.name, v.category, v.passing])).toEqual([
      ['V', 'parameter', 'ByVal'], ['R', 'parameter', 'ByRef'], ['A', 'parameter', 'array'], ['Twice', 'result', null],
      ['Tmp', 'local', null], ['Seen', 'static', null],
    ]);
    expect(frame.variables[1]!.value?.longValue).toBe(4); // the ByRef parameter shows its target's value
    expect(frame.variables[2]!.array).toMatchObject({ fixed: true, count: 2, elementType: 'Long' });
    expect(frame.variables[2]!.type).toBe('Long()');
    expect(frame.variables[4]!.declaration).not.toBeNull();
    expect(frame.variables[4]!.declaration!.startLine).toBe(19);
    const module = instance.moduleVariables({ elements: false });
    expect(module.map((v) => [v.name, v.category, v.withEvents])).toEqual([['Owl', 'module', true], ['Kept', 'module', false], ['Where', 'module', false]]);
    expect([module[0]!.value, module[0]!.object, module[0]!.objectKind, module[0]!.agent]).toEqual([null, null, null, null]);
    expect(module[2]!.children!.map((f) => [f.name, f.category, f.declaration!.startLine])).toEqual([['X', 'field', 5], ['Y', 'field', 6]]);
  });

  it('never exposes interpreter storage: results are frozen plain data', () => {
    const r = fresh();
    const instance = r.create('Dim A(1 To 3) As Long\nPublic Sub Main()\n    Sleep 10\nEnd Sub\n');
    r.run(instance);
    r.advance(0);
    const v: ScriptDebugVariable = instance.moduleVariables({ elements: false })[0]!;
    expect(Object.isFrozen(v)).toBe(true);
    expect(Object.keys(v).sort()).toEqual(
      ['agent', 'array', 'category', 'children', 'declaration', 'name', 'object', 'objectKind', 'passing', 'type', 'value', 'withEvents']);
    expect(JSON.stringify(v.array)).toBe('{"elementType":"Long","allocated":true,"fixed":true,"rank":1,"bounds":[{"lower":1,"upper":3}],"count":3}');
    const context = instance.executionContexts()[0]!;
    expect(Object.keys(context)).not.toContain('fiber');
    expect(() => { (v as { name: string }).name = 'B'; }).toThrow();
  });
});

describe('passive inspection (§16.6 Guarantees)', () => {
  const BUSY = `
Dim A As Character
Dim B As Character
Dim Values(1 To 50) As Single
Event Out(ByVal S As String)
Public Sub Main()
    Dim I As Long
    Set A = HostCharacter("a")
    Set B = HostCharacter("b")
    For I = 1 To 50
        Values(I) = Rnd
    Next
    Parallel
    Branch
        A.Play "Greet"
        RaiseEvent Out(CStr(Rnd))
    Branch
        Sleep 70
        B.Play "Wave"
        RaiseEvent Out(CStr(Values(7)))
    Branch
        Sleep 0
        RaiseEvent Out(CStr(Int(Rnd * 1000)))
    End Parallel
    A.Play "Wave"
    RaiseEvent Out("end " & CStr(Rnd))
End Sub
`;

  function trace(inspect: boolean): string[] {
    const r = fresh();
    const a = r.agent('a'), b = r.agent('b');
    const names = new Map([[a.id, 'a'], [b.id, 'b']]);
    const bindings = new ScriptBindings().bindCharacter('a', a).bindCharacter('b', b);
    const instance: ScriptHostInstance = r.create(BUSY, bindings, { seed: 42 });
    const out: string[] = [];
    const look = (): void => {
      if (!inspect || instance.isDisposed) return;
      for (const c of instance.executionContexts()) {
        for (const f of instance.frames(c)) for (const v of f.variables) if (v.array) instance.arrayElements(v, 0, 100);
      }
      for (const v of instance.moduleVariables({ elements: false })) if (v.array) instance.arrayElements(v, 0, 100);
      void instance.moduleVariables();
      void instance.suspendPending;
      void instance.suspendReason;
    };
    const raised = instance.onEventRaised;
    instance.onEventRaised = (e) => { look(); raised?.(e); };
    instance.onScriptEvent = () => look();
    r.run(instance);
    for (let t = 0; t <= 1200; t += 16) {
      const result = r.advance(t);
      for (const item of result.trace) {
        out.push(item.kind === 'script'
          ? `${item.event.timeMs} ${item.event.type} ${item.event.statement ?? ''} ${item.event.request?.id ?? ''}`
          : `${names.get(item.event.agentId)} ${JSON.stringify({ ...item.event, agentId: 0 })}`);
      }
      look();
    }
    out.push(...r.raised);
    return out;
  }

  it('produces the same trace, requests and random numbers with inspection after every advance and inside the listeners', () => {
    const plain = trace(false);
    rig.dispose();
    const inspected = trace(true);
    expect(plain.length).toBeGreaterThan(20);
    expect(inspected).toEqual(plain);
  });
});
