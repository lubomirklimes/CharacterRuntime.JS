// Objects, blocking points, cancellation, limits and End (CharacterScript.md §8, §9.2, §9.3, §9.6, §9.7, §10.2).

import { describe, expect, it } from 'vitest';
import { ScriptValue } from '../../../src/basic/values/index.js';
import { ScriptOperation, type ScriptArgument, type ScriptExecution } from '../../../src/basic/execution/index.js';
import {
  TestHost, evalMain, instance as createInstance, limits, outEvent, start, summary,
} from './support.js';

function single<T>(items: readonly T[]): T {
  expect(items).toHaveLength(1);
  return items[0];
}

/** The scalar arguments of a call (Swift `arguments.compactMap { $0.value }`). */
function values(args: readonly ScriptArgument[]): ScriptValue[] {
  return args.map((a) => a.value).filter((v): v is ScriptValue => v !== undefined);
}

const owl = outEvent + 'Dim Owl As Character\n';

describe('ExecHostExecutionTests', () => {
  it('request_BlocksUntilTerminal_ThenContinues', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(owl + `Public Sub Main()
    Set Owl = LoadCharacter("owl")
    Owl.Play "Wave"
    RaiseEvent Out("after")
End Sub
`, host);
    const call = single(host.pending);
    expect(call.member).toBe('Play');
    expect(values(call.args)).toEqual([ScriptValue.string('Wave'), ScriptValue.boolean(false)]);
    expect(host.raised).toEqual([]);
    expect(instance.isIdle).toBe(false);
    host.advance(instance, 50);
    expect(host.raised).toEqual([]);
    call.operation.complete();
    host.advance(instance, 50);
    expect(host.out).toEqual(['Out after']);
    expect(e.status).toBe('completed');
    expect(instance.isIdle).toBe(true);
  });

  it('requestFailure_IsCatchableError_WithCharacterSource', () => {
    const host = new TestHost();
    host.onInvoke = (c) => (c.member === 'Play' ? ScriptOperation.error(1001, c.target.sourceName, 'unknown-animation') : undefined);
    const { execution: e } = start(owl + `Public Sub Main()
    Set Owl = LoadCharacter("owl")
    On Error Resume Next
    Owl.Play "Wave"
    RaiseEvent Out(CStr(Err.number) & " " & Err.source)
End Sub
`, host);
    expect(e.status).toBe('completed');
    expect(host.out).toEqual(['Out 1001 Owl']);
  });

  it('pendingFailure_RaisedWhenStatementResumes', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(owl + `Public Sub Main()
    Set Owl = LoadCharacter("owl")
    Owl.Play "Wave"
    RaiseEvent Out("never")
End Sub
`, host);
    single(host.pending).operation.fail(1020, 'Owl');
    host.advance(instance, 0);
    expect(e.status).toBe('failed');
    expect(e.error!.number).toBe(1020);
    expect(e.error!.source).toBe('Owl');
    expect(host.raised).toEqual([]);
  });

  it('nothingTarget_Is91', () => {
    const host = new TestHost();
    const { execution: e } = start(owl + 'Public Sub Main()\n    Owl.Show\nEnd Sub\n', host);
    expect(e.error!.number).toBe(91);
  });

  it('hostFunction_ResultConvertedOr1060_PropertyReadWrite', () => {
    const results: (ScriptValue | undefined)[] = [ScriptValue.integer(41), ScriptValue.string('x'), undefined];
    const host = new TestHost();
    host.onInvoke = (c) => (c.member === 'LineCount' ? ScriptOperation.done(results.shift()) : ScriptOperation.done());
    const { execution: e } = start(outEvent + `Dim Editor As CodeEditor
Public Sub Main()
    Set Editor = HostObject("editor")
    RaiseEvent Out(CStr(Editor.LineCount() + 1))
    Editor.ReadOnly = True
    RaiseEvent Out(CStr(Editor.ReadOnly) & " " & CStr(Editor.CurrentLine))
    On Error Resume Next
    RaiseEvent Out(CStr(Editor.LineCount()))
    RaiseEvent Out(CStr(Err.number) & " " & Err.source)
    Err.Clear
    RaiseEvent Out(CStr(Editor.LineCount()))
    RaiseEvent Out(CStr(Err.number))
End Sub
`, host);
    expect(e.status).toBe('completed');
    expect(host.out).toEqual(['Out 42', 'Out True 0', 'Out 1060 editor', 'Out 1060']);
  });

  it('hostCall_PendingCompletesLater_ArgumentsAndDefaults', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(outEvent + `Dim Editor As CodeEditor
Public Sub Main()
    Set Editor = HostObject("editor")
    Editor.ShowHint "hi"
    Editor.HighlightLine 3.6
    RaiseEvent Out("done")
End Sub
`, host);
    const first = single(host.pending);
    expect(values(first.args)).toEqual([ScriptValue.string('hi'), ScriptValue.integer(5)]);
    first.operation.complete();
    host.advance(instance, 0);
    const second = single(host.pending);
    expect(values(second.args)).toEqual([ScriptValue.long(4)]);
    second.operation.fail(20001, 'editor', 'busy');
    host.advance(instance, 0);
    expect(e.error!.number).toBe(20001);
    expect(e.error!.description).toBe('busy');
  });

  it('propertyWrite_InvalidValueIsError5', () => {
    const host = new TestHost();
    const { execution: e } = start(owl + 'Public Sub Main()\n    Set Owl = LoadCharacter("owl")\n    Owl.Scale = 0\nEnd Sub\n', host);
    expect(e.error!.number).toBe(5);
  });

  it('cancel_WhileWaiting_AbandonsOperation_ReleasesFrame_NotAnError', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(owl + `Public Sub Main()
    On Error GoTo H
    Set Owl = LoadCharacter("owl")
    Work
    Exit Sub
H:
    RaiseEvent Out("handler")
End Sub
Sub Work()
    Dim L(1 To 10) As String
    L(1) = "abc"
    Owl.Play "Wave"
End Sub
`, host);
    const call = single(host.pending);
    let abandoned = false;
    call.operation.abandoned = () => { abandoned = true; };
    expect(instance.account.cells).toBe(11);
    expect(instance.account.stringData).toBe(3);
    expect(e.cancel()).toBe(true);
    expect(abandoned).toBe(true);
    expect(call.operation.state).toBe('abandoned');
    expect(e.status).toBe('cancelled');
    expect(host.raised).toEqual([]);
    expect(host.errors).toEqual([]);
    expect(instance.account.cells).toBe(1);
    expect(instance.account.stringData).toBe(0);
    expect(instance.isIdle).toBe(true);
    expect(e.cancel()).toBe(false);
    call.operation.complete(); // a late completion is ignored
    host.advance(instance, 0);
    expect(host.finished).toContain(e);
  });

  it('cancel_DuringSleepWithElementReference_ReleasesLock', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Dim A() As Long
Public Sub Main()
    ReDim A(1 To 3)
    Hold A(2)
End Sub
Sub Hold(E As Long)
    Sleep 1000
    E = 1
End Sub
Public Sub Grow()
    ReDim A(1 To 5)
    RaiseEvent Out(CStr(UBound(A)))
End Sub
`, host);
    const e = instance.run('Main').execution!;
    host.advance(instance, 10);
    e.cancel();
    instance.run('Grow');
    host.advance(instance, 10);
    expect(host.out).toEqual(['Out 5']);
  });

  it('cancel_RunningStatementFromHostCallback_HonouredAtNextStatement', () => {
    const host = new TestHost();
    let execution: ScriptExecution | undefined;
    host.onRaise = () => { execution!.cancel(); };
    const instance = createInstance(outEvent + 'Public Sub Main()\n    RaiseEvent Out("a")\n    RaiseEvent Out("b")\nEnd Sub\n', host);
    execution = instance.run('Main').execution;
    host.advance(instance, 0);
    expect(host.out).toEqual(['Out a']);
    expect(execution!.status).toBe('cancelled');
  });

  it('runRefusals_BusyAndEnded', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + 'Public Sub Main()\n    Sleep 10\nEnd Sub\nPublic Sub Stop1()\n    End\nEnd Sub\n', host);
    expect(instance.run('Main').execution).toBeDefined();
    const busy = instance.run('Main');
    expect(busy.execution).toBeUndefined();
    expect(busy.refusals).toEqual(['instance-busy']);
    host.advance(instance, 10);
    const stop = instance.run('Stop1').execution!;
    host.advance(instance, 10);
    expect(stop.status).toBe('ended');
    expect(instance.isEnded).toBe(true);
    expect(host.ended).toBe(1);
    const ended = instance.run('Main');
    expect(ended.execution).toBeUndefined();
    expect(ended.refusals).toEqual(['instance-ended']);
  });

  it('infiniteLoop_StatementsPerTime_Is1050_Uncatchable', () => {
    const r = evalMain(`On Error Resume Next
Do
Loop`);
    expect(r.status).toBe('failed');
    expect(r.error!.number).toBe(1050);
    expect(r.errors.map((e) => e.handled)).toEqual([false]);
  });

  it('statementsPerTime_CounterResetsWhenTimeAdvances', () => {
    // 30 × (1,000 iterations ≈ 2,000 statements) between Sleeps: far below 100,000 per time, above it in total
    let r = evalMain(`Dim I As Long, J As Long
For J = 1 To 30
    For I = 1 To 2000
    Next
    Sleep 1
Next
RaiseEvent Out("done")`, '', limits({ maxStatementsPerTime: 5000 }));
    expect(r.status, summary(r)).toBe('completed');
    r = evalMain(`Dim I As Long
For I = 1 To 6000
Next`, '', limits({ maxStatementsPerTime: 5000 }));
    expect(r.error!.number).toBe(1050);
  });

  it('sleepZeroLoop_StopsAtAdvanceBudget_ThenFailsAtPerTimeLimit', () => {
    // the advance budget never fails anything (decision N.3): each advance stops; the per-time count of the execution fails it
    const host = new TestHost();
    const instance = createInstance(outEvent + 'Public Sub Main()\n    Do\n        Sleep 0\n    Loop\nEnd Sub\n', host);
    instance.budget.limit = 1000; // the per-advance budget is a setting of the host (CS §17), not an instance limit
    const e = instance.run('Main').execution!;
    expect(host.advance(instance, 0)).toBe(false);
    expect(e.status).toBe('running');
    expect(instance.isStoppedByBudget).toBe(true);
    expect(instance.budget.used).toBe(1000);
    const calls = host.advanceFully(instance, 0);
    expect(e.status).toBe('failed');
    expect(e.error!.number).toBe(1050);
    expect(calls).toBe(100); // 100,000 units per time in advances of 1,000
  });

  it('requestsPerExecution_Limit1050', () => {
    const host = new TestHost();
    host.onInvoke = () => ScriptOperation.done();
    const { execution: e } = start(owl + `Public Sub Main()
    Set Owl = LoadCharacter("owl")
    Owl.Show
    Owl.Hide
    On Error Resume Next
    Owl.Show
    RaiseEvent Out(CStr(Err.number))
End Sub
`, host, { limits: limits({ maxRequestsPerExecution: 2 }) });
    expect(host.out).toEqual(['Out 1050']);
    expect(host.calls).toHaveLength(2);
    expect(e.status).toBe('completed');
  });

  it('unload_ClearsEveryReference', () => {
    const host = new TestHost();
    host.onInvoke = () => ScriptOperation.done();
    const { execution: e } = start(owl + `Dim Copies(1) As Character
Public Sub Main()
    Dim Mine As Character
    Set Owl = LoadCharacter("owl")
    Set Mine = Owl
    Set Copies(1) = Owl
    Unload Mine
    RaiseEvent Out(CStr(Owl Is Nothing) & CStr(Mine Is Nothing) & CStr(Copies(1) Is Nothing))
    On Error Resume Next
    Unload Owl
    RaiseEvent Out(CStr(Err.number))
End Sub
`, host);
    expect(e.status).toBe('completed');
    expect(host.out).toEqual(['Out TrueTrueTrue', 'Out 91']);
  });

  it('raiseEvent_ReportsObservationAndCallsListener', () => {
    const host = new TestHost();
    start('Event Finished(ByVal Score As Long, ByVal Who As String)\nPublic Sub Main()\n    RaiseEvent Finished(42, "me")\nEnd Sub\n', host);
    const raised = single(host.observations.flatMap((o) => (o.kind === 'raised' ? [{ event: o.event, arguments: o.arguments }] : [])));
    expect(raised.event).toBe('Finished');
    expect(raised.arguments).toEqual([ScriptValue.long(42), ScriptValue.string('me')]);
    expect(host.out).toEqual(['Finished 42, me']);
  });

  it('dispose_CancelsAndReleasesEverything', () => {
    const host = new TestHost();
    const { instance, execution: e } = start(owl + 'Public Sub Main()\n    Set Owl = LoadCharacter("owl")\n    Owl.Play "Wave"\nEnd Sub\n', host);
    instance.dispose();
    expect(e.status).toBe('cancelled');
    expect(single(host.calls).operation.state).toBe('abandoned');
    expect(instance.isDisposed).toBe(true);
    expect(instance.account.cells).toBe(0);
    expect(instance.settle()).toBe(false);
    // run on a disposed instance is a host defect (a precondition, the .NET ObjectDisposedException)
  });
});
