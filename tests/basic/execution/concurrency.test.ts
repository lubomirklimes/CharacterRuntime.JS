// `Parallel` blocks, events, `Wait For`, `DoEvents` and the debugger (CharacterScript.md §9.4, §9.5, §16.2).

import { describe, expect, it } from 'vitest';
import { ScriptRandom, ScriptValue } from '../../../src/basic/values/index.js';
import {
  TestHost, errorPairs, evalMain, evaluate, id, instance as createInstance, out, outEvent, start, statementId, summary, text,
} from './support.js';

function single<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return items[0];
}

const clicks = outEvent + `Dim WithEvents Owl As Character
Public Sub Main()
    Set Owl = LoadCharacter("owl")
End Sub
Public Sub Busy()
    Sleep 100
    RaiseEvent Out("busy done")
End Sub
Private Sub Owl_Click()
    RaiseEvent Out("click")
End Sub
`;

const debuggee = outEvent + `Public Sub Main()
    Dim X As Long
    X = 1
    Helper X
    RaiseEvent Out(CStr(X))
    Sleep 10
    RaiseEvent Out("late")
End Sub
Sub Helper(V As Long)
    Dim Twice As Long
    Twice = V * 2
    V = Twice
End Sub
`;

describe('ExecConcurrencyTests', () => {
  it('parallel_BranchesInterleaveBySleep_SourceOrderAtSameTime', () => {
    const r = evalMain(`Parallel
Branch
    RaiseEvent Out("a0")
    Sleep 20
    RaiseEvent Out("a20")
Branch
    RaiseEvent Out("b0")
    Sleep 10
    RaiseEvent Out("b10")
    Sleep 10
    RaiseEvent Out("b20")
End Parallel
RaiseEvent Out("end")`);
    expect(r.status, summary(r)).toBe('completed');
    expect(out(r)).toEqual(['a0', 'b0', 'b10', 'a20', 'b20', 'end']);
  });

  it('parallelAny_FirstFinisherWins_OthersCancelled', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(outEvent + `Dim Owl As Character
Public Sub Main()
    Set Owl = LoadCharacter("owl")
    Parallel Any
    Branch
        Owl.Play "Waiting"
        RaiseEvent Out("never")
    Branch
        Sleep 100
        RaiseEvent Out("timeout")
    End Parallel
    RaiseEvent Out("after")
End Sub
`, host);
    const play = single(host.pending);
    host.advance(instance, 100);
    expect(host.out).toEqual(['Out timeout', 'Out after']);
    expect(play.operation.state).toBe('abandoned');
    const cancelled = single(host.cancelledBranches);
    expect(cancelled.index).toBe(0);
    expect(e.status).toBe('completed');
    expect(host.errors).toEqual([]);
  });

  it('parallel_FailureCancelsOthers_RaisedAtParallel_Catchable', () => {
    const body = outEvent + `Public Sub Main()
    On Error Resume Next
    Parallel
    Branch
        Sleep 50
        RaiseEvent Out("never")
    Branch
        Sleep 10
        Err.Raise 20001
    Branch
        Sleep 10
        Err.Raise 20002
    End Parallel
    RaiseEvent Out(CStr(Err.number))
End Sub
`;
    const r = evaluate(body);
    expect(r.status, summary(r)).toBe('completed');
    expect(out(r)).toEqual(['20001']);
    // the second failure of the same round is reported unhandled and discarded; the first is handled at Parallel
    expect(errorPairs(r)).toEqual([[20002, false], [20001, true]]);
    expect(r.errors[1].statement).toBe(id(body, 'Err.Raise 20001'));
  });

  it('parallel_BranchHasOwnErr_AndHandlesItsErrors', () => {
    const r = evalMain(`Parallel
Branch
    On Error Resume Next
    Err.Raise 20005
    Sleep 10
    RaiseEvent Out("a " & CStr(Err.number))
Branch
    Sleep 5
    RaiseEvent Out("b " & CStr(Err.number))
End Parallel
RaiseEvent Out("main " & CStr(Err.number))`);
    expect(r.status, summary(r)).toBe('completed');
    expect(out(r)).toEqual(['b 0', 'a 20005', 'main 0']);
  });

  it('parallel_AliasedByRefWrites_Error1032BeforeAnyBranch', () => {
    const r = evalMain(`Dim V As Long, W As Long
On Error Resume Next
Both V, V
RaiseEvent Out(CStr(Err.number) & " " & CStr(V))
Err.Clear
Both V, W
RaiseEvent Out(CStr(Err.number) & " " & CStr(V) & CStr(W))`, `Sub Both(A As Long, B As Long)
    Parallel
    Branch
        A = 1
    Branch
        B = 2
    End Parallel
End Sub
`);
    expect(r.status, summary(r)).toBe('completed');
    expect(out(r)).toEqual(['1032 0', '0 12']);
  });

  it('parallel_SameCharacterThroughTwoVariables_Error1030', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(outEvent + `Dim A As Character, B As Character
Public Sub Main()
    Set A = LoadCharacter("owl")
    Set B = LoadCharacter("owl")
    A.Show
    Parallel
    Branch
        A.Play "Wave"
    Branch
        B.Play "Wave"
    End Parallel
End Sub
`, host);
    // A.Show (pending) first
    single(host.pending).operation.complete();
    host.advance(instance, 0);
    expect(e.status).toBe('failed');
    expect(e.error!.number).toBe(1030);
    expect(e.error!.branch).toHaveLength(1);
    // the first branch's request was cancelled with its branch
    expect(host.calls[1].operation.state).toBe('abandoned');
  });

  it('parallel_NestedAndRndSharedInInterleavingOrder', () => {
    const generator = new ScriptRandom(3);
    const draws = [0, 1, 2].map(() => text(generator.nextSingle()));
    const r = evalMain(`Parallel
Branch
    Sleep 10
    RaiseEvent Out("a " & CStr(Rnd))
Branch
    Parallel
    Branch
        RaiseEvent Out("b1 " & CStr(Rnd))
    Branch
        Sleep 20
        RaiseEvent Out("b2 " & CStr(Rnd))
    End Parallel
End Parallel`, '', undefined, 3);
    expect(r.status, summary(r)).toBe('completed');
    expect(out(r)).toEqual(['b1 ' + draws[0], 'a ' + draws[1], 'b2 ' + draws[2]]);
  });

  it('parallel_CancellationCancelsEveryBranch', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(outEvent + `Public Sub Main()
    Parallel
    Branch
        Sleep 100
    Branch
        Parallel
        Branch
            Sleep 100
        Branch
            Sleep 200
        End Parallel
    End Parallel
End Sub
`, host);
    expect(e.cancel()).toBe(true);
    expect(e.status).toBe('cancelled');
    expect(instance.branches()).toEqual([]);
    host.advance(instance, 300);
    expect(instance.isIdle).toBe(true);
  });

  // ───────────── events ─────────────

  it('handler_RunsWhenIdle_EventsQueuedWhileBusy', () => {
    const host = new TestHost();
    const { instance } = start(clicks, host);
    const owl = host.character('owl');
    instance.deliverEvent(owl, 'Click', []);
    host.advance(instance, 0);
    expect(host.out).toEqual(['Out click']);
    instance.run('Busy');
    host.advance(instance, 10);
    instance.deliverEvent(owl, 'Click', []);
    instance.deliverEvent(owl, 'DoubleClick', []); // not observed: ignored
    host.advance(instance, 50);
    expect(instance.queuedEvents).toHaveLength(1);
    host.advance(instance, 100);
    expect(host.out).toEqual(['Out click', 'Out busy done', 'Out click']);
    expect(host.takenByHandler).toBe(2);
  });

  it('queueCapacity_DropsAndReports', () => {
    const host = new TestHost();
    const { instance } = start(clicks, host);
    instance.run('Busy');
    host.advance(instance, 0);
    for (let i = 0; i < 66; i++) instance.deliverEvent(host.character('owl'), 'Click', []);
    expect(instance.queuedEvents).toHaveLength(64);
    expect(host.droppedEvents).toBe(2);
  });

  it('waitFor_TakesOldestAndCaptures_EarlyEventsPreserved_RebindingRemoves', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Dim WithEvents Editor As CodeEditor
Public Sub Main()
    Dim L As Long
    Set Editor = HostObject("editor")
    Sleep 10
    Wait For Editor.LineChanged(L)
    RaiseEvent Out(CStr(L))
    Wait For Editor.LineChanged(L)
    RaiseEvent Out(CStr(L))
    Set Editor = HostObject("editor")
    Wait For Editor.LineChanged(L)
    RaiseEvent Out(CStr(L))
End Sub
`, host);
    const e = instance.run('Main').execution!;
    host.advance(instance, 0);
    const editor = host.hostObjects.get('editor')!;
    instance.deliverEvent(editor, 'LineChanged', [ScriptValue.long(1)]);
    instance.deliverEvent(editor, 'LineChanged', [ScriptValue.long(2)]);
    instance.deliverEvent(editor, 'LineChanged', [ScriptValue.long(3)]);
    host.advance(instance, 10);
    expect(host.out).toEqual(['Out 1', 'Out 2']);
    expect(host.removedEvents).toBe(1);
    instance.deliverEvent(editor, 'LineChanged', [ScriptValue.long(4)]);
    host.advance(instance, 10);
    expect(host.out).toEqual(['Out 1', 'Out 2', 'Out 4']);
    expect(e.status).toBe('completed');
  });

  it('doEvents_RunsQueuedHandlers_FailureDoesNotFailCaller', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Dim WithEvents Owl As Character
Dim N As Long
Public Sub Main()
    Set Owl = LoadCharacter("owl")
    Sleep 10
    DoEvents
    RaiseEvent Out("after " & CStr(N))
End Sub
Private Sub Owl_Click()
    N = N + 1
    If N = 1 Then Err.Raise 20001
    RaiseEvent Out("click " & CStr(N))
End Sub
`, host);
    const e = instance.run('Main').execution!;
    host.advance(instance, 0);
    instance.deliverEvent(host.character('owl'), 'Click', []);
    instance.deliverEvent(host.character('owl'), 'Click', []);
    host.advance(instance, 10);
    expect(host.out).toEqual(['Out click 2', 'Out after 2']);
    expect(e.status).toBe('completed');
    expect(host.errorPairs).toEqual([[20001, false]]);
    expect(host.finished).toHaveLength(3);
  });

  it('end_ClearsQueue_RemovedByEnd', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Dim WithEvents Owl As Character
Public Sub Main()
    Set Owl = LoadCharacter("owl")
    Sleep 10
    End
End Sub
Private Sub Owl_Click()
End Sub
`, host);
    const e = instance.run('Main').execution!;
    host.advance(instance, 0);
    instance.deliverEvent(host.character('owl'), 'Click', []);
    host.advance(instance, 10);
    expect(e.status).toBe('ended');
    expect(instance.queuedEvents).toHaveLength(0);
    expect(host.removedEvents).toBe(1);
  });

  // ───────────── debugger ─────────────

  it('breakpoint_PausesAndInspects_StepIntoOverOut', () => {
    const host = new TestHost();
    const instance = createInstance(debuggee, host);
    const program = instance.program;
    const helperCall = statementId(program, 'Helper X');
    const twiceAssign = statementId(program, 'Twice = V * 2');
    instance.setBreakpoints([helperCall]);
    const e = instance.run('Main').execution!;
    host.advance(instance, 0);
    expect(instance.isSuspended).toBe(true);
    expect(instance.pausedStatement).toBe(helperCall);
    const paused = single(host.pausedReports);
    expect(paused.reason).toBe('breakpoint');
    const frame = single(instance.frames(instance.pausedFiber!));
    expect(frame.procedure).toBe('Main');
    expect(single(frame.variables.filter((v) => v.name === 'X')).scalar).toEqual(ScriptValue.long(1));
    // while suspended nothing runs
    host.advance(instance, 5);
    expect(host.raised).toEqual([]);
    instance.stepInto();
    host.advance(instance, 0);
    // Dim has no run-time effect and no bound statement: the first statement of Helper is the assignment
    expect(instance.pausedStatement).toBe(twiceAssign);
    expect(instance.frames(instance.pausedFiber!).map((f) => f.procedure)).toEqual(['Helper', 'Main']);
    instance.stepOver();
    host.advance(instance, 0);
    expect(instance.pausedStatement).toBe(statementId(program, 'V = Twice'));
    instance.stepOut();
    host.advance(instance, 0);
    expect(instance.pausedStatement).toBe(statementId(program, 'RaiseEvent Out(CStr(X))'));
    expect(host.pausedReports[host.pausedReports.length - 1].reason).toBe('step');
    instance.stepOver();
    host.advance(instance, 0);
    expect(host.out).toEqual(['Out 2']);
    expect(instance.pausedStatement).toBe(statementId(program, 'Sleep 10'));
    // stepping over a blocking point pauses after it, at its logical time
    instance.stepOver();
    host.advance(instance, 20);
    expect(instance.pausedStatement).toBe(statementId(program, 'RaiseEvent Out("late")'));
    instance.continueExecution();
    host.advance(instance, 20);
    expect(e.status).toBe('completed');
    expect(instance.isSuspended).toBe(false);
  });

  it('debugger_ModuleVariablesAndCancelWhilePaused', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Type P
    X As Long
    Name As String
End Type
Dim Points(1 To 2) As P
Dim Count As Long
Public Sub Main()
    Count = 3
    Points(2).Name = "b"
    RaiseEvent Out("x")
End Sub
`, host);
    instance.setBreakpoints([statementId(instance.program, 'RaiseEvent Out("x")')]);
    const e = instance.run('Main').execution!;
    host.advance(instance, 0);
    const vars = instance.moduleVariableViews();
    expect(single(vars.filter((v) => v.name === 'Count')).scalar).toEqual(ScriptValue.long(3));
    const points = single(vars.filter((v) => v.name === 'Points'));
    expect(points.children!.map((c) => c.name)).toEqual(['(1)', '(2)']);
    expect(single(points.children![1].children!.filter((c) => c.name === 'Name')).scalar).toEqual(ScriptValue.string('b'));
    e.cancel();
    expect(instance.isSuspended).toBe(false);
    expect(e.status).toBe('cancelled');
    expect(host.raised).toEqual([]);
  });

  it('debugger_BreakpointInBranch_ShowsBranchPathAndCallStack', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Public Sub Main()
    Parallel
    Branch
        Sleep 10
    Branch
        Inner
    End Parallel
End Sub
Sub Inner()
    RaiseEvent Out("in")
End Sub
`, host);
    instance.setBreakpoints([statementId(instance.program, 'RaiseEvent Out("in")')]);
    instance.run('Main');
    host.advance(instance, 0);
    const paused = single(host.pausedReports);
    expect(paused.callStack.map((s) => s.procedure)).toEqual(['Inner', 'Main']);
    expect(instance.pausedFiber!.branchPath).toHaveLength(1);
    expect(instance.branches()).toHaveLength(3);
    instance.continueExecution();
    host.advance(instance, 10);
    expect(instance.isIdle).toBe(true);
  });
});
