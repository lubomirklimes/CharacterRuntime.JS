// `On Error`, `Resume`, `Err`, propagation and the `script-error` reports (CharacterScript.md §12).

import { describe, expect, it } from 'vitest';
import type { ScriptErrorInfo, ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { TestHost, ev, evalMain, evaluate, id, out, outEvent, start, summary } from './support.js';

function completed(r: ScriptEvalResult): boolean {
  return r.status === 'completed' && r.refused === undefined;
}

describe('ExecErrorHandlingTests', () => {
  it('unhandled_FailsExecution_WithStatementAndReport', () => {
    const body = outEvent + 'Public Sub Main()\n    RaiseEvent Out("a")\n    Dim X As Long\n    X = 1 \\ X\n    RaiseEvent Out("b")\nEnd Sub\n';
    const r = evaluate(body);
    const statement = id(body, 'X = 1 \\ X');
    expect(r.status).toBe('failed');
    expect(r.error?.number).toBe(11);
    expect(r.error?.statement).toBe(statement);
    expect(r.errors).toEqual([{ number: 11, statement, handled: false }]);
    expect(out(r)).toEqual(['a']);
  });

  it('resumeNext_SetsErrAndContinues_HandledReported', () => {
    const body = outEvent + String.raw`Public Sub Main()
    Dim X As Long
    On Error Resume Next
    X = 1 \ 0
    RaiseEvent Out(CStr(Err.number) & " " & CStr(X))
    On Error GoTo 0
    RaiseEvent Out(CStr(Err.number))
End Sub`;
    const r = evaluate(body);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['11 0', '0']);
    expect(r.errors).toEqual([ev(11, id(body, 'X = 1 \\ 0'), true)]);
  });

  it('goToHandler_ResumeNextAfterCallInExpression', () => {
    // §12.4 example: the resumption statement is the call statement in the catching procedure; the target is not written
    const r = evalMain(String.raw`Dim Ratio As Double
Ratio = 7
On Error GoTo Failed
Ratio = Average(0)
RaiseEvent Out("Average is " & CStr(Ratio))
Exit Sub
Failed:
RaiseEvent Out("handler " & CStr(Err.number))
Resume Next`, String.raw`Function Average(ByVal N As Long) As Double
    Average = 10 \ N
End Function`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['handler 11', 'Average is 7']);
    expect(r.errors.length).toBe(1);
    expect(r.errors[0].handled).toBe(true);
  });

  it('resumeLabel_ContinuesAtLabel_AndClearsErr', () => {
    const r = evalMain(String.raw`Dim Tries As Long
On Error GoTo Retry
Again:
Tries = Tries + 1
If Tries < 3 Then Err.Raise 20001, "me", "custom"
RaiseEvent Out("done " & CStr(Tries) & " " & CStr(Err.number))
Exit Sub
Retry:
RaiseEvent Out(CStr(Err.number) & " " & Err.source & " " & Err.description)
Resume Again`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['20001 me custom', '20001 me custom', 'done 3 0']);
  });

  it('blockHeaderError_ResumesAfterWholeBlock', () => {
    // §12.2: an error in a block header makes the whole block the resumption statement
    const r = evalMain(String.raw`Dim Z As Long
On Error Resume Next
If 1 \ Z = 0 Then
    RaiseEvent Out("then")
Else
    RaiseEvent Out("else")
End If
RaiseEvent Out("after if")
Dim I As Long
For I = 1 To 3
    RaiseEvent Out("body " & CStr(I))
    If I = 2 Then Z = 1 \ Z
Next
RaiseEvent Out("after for " & CStr(I))
Do While 1 \ Z = 0
    RaiseEvent Out("never")
Loop
Select Case 1 \ Z
    Case Else
        RaiseEvent Out("never")
End Select
RaiseEvent Out("end")`);
    expect(completed(r), summary(r)).toBe(true);
    // the error inside the For body resumes inside the loop (the statement in the body is the resumption statement)
    expect(out(r)).toEqual(['after if', 'body 1', 'body 2', 'body 3', 'after for 4', 'end']);
  });

  it('errorInsideHandler_PropagatesToCaller', () => {
    const r = evalMain(String.raw`On Error GoTo Outer
Inner
RaiseEvent Out("after inner")
Exit Sub
Outer:
RaiseEvent Out("outer " & CStr(Err.number))
Resume Next`, String.raw`Sub Inner()
    On Error GoTo H
    Err.Raise 20001
    Exit Sub
H:
    RaiseEvent Out("inner " & CStr(Err.number))
    Err.Raise 20002
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['inner 20001', 'outer 20002', 'after inner']);
    expect(r.errors.map((e) => e.handled)).toEqual([true, true]);
    expect(r.errors.map((e) => e.number)).toEqual([20001, 20002]);
  });

  it('propagation_InnermostEnabledHandlerCatches', () => {
    const r = evalMain(String.raw`On Error GoTo H
A
RaiseEvent Out("main continues " & CStr(Err.number))
Exit Sub
H:
RaiseEvent Out("main handler")
Resume Next`, String.raw`Sub A()
    On Error GoTo HA
    B
    RaiseEvent Out("a continues")
    Exit Sub
HA:
    RaiseEvent Out("a handler " & CStr(Err.number))
    Resume Next
End Sub
Sub B()
    Err.Raise 1000 + 5
    RaiseEvent Out("never")
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    // Exit Sub of A after Resume Next: no handler active, Err already cleared by Resume
    expect(out(r)).toEqual(['a handler 1005', 'a continues', 'main continues 0']);
  });

  it('exitSub_ClearsErrOnlyWhenHandlerActive', () => {
    // decision F.9
    const r = evalMain(String.raw`ResumeNextLeavesErr
RaiseEvent Out(CStr(Err.number))
HandlerExit
RaiseEvent Out(CStr(Err.number))
HandlerFallsThrough
RaiseEvent Out(CStr(Err.number))`, String.raw`Sub ResumeNextLeavesErr()
    On Error Resume Next
    Err.Raise 20005
    Exit Sub
End Sub
Sub HandlerExit()
    On Error GoTo H
    Err.Raise 20006
    Exit Sub
H:
    Exit Sub
End Sub
Sub HandlerFallsThrough()
    On Error GoTo H
    Err.Raise 20007
    Exit Sub
H:
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['20005', '0', '0']);
  });

  it('onErrorStatements_ClearErr', () => {
    const r = evalMain(String.raw`On Error Resume Next
Err.Raise 20001
RaiseEvent Out(CStr(Err.number))
On Error Resume Next
RaiseEvent Out(CStr(Err.number))
Err.Raise 20002
Err.Clear
RaiseEvent Out(CStr(Err.number) & "|" & Err.source & "|")`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['20001', '0', '0||']);
  });

  it('resumeOutsideHandler_IsError20_ErrRaiseRange', () => {
    let r = evalMain('Resume Next\nH:');
    expect(r.error!.number).toBe(20);
    r = evalMain('Err.Raise 0');
    expect(r.error!.number).toBe(5);
    r = evalMain('Err.Raise 65536');
    expect(r.error!.number).toBe(5);
    r = evalMain('Err.Raise 65535');
    expect(r.error!.number).toBe(65535);
  });

  it('byRefWritesBeforeErrorRemain', () => {
    const r = evalMain(String.raw`Dim V As Long
On Error Resume Next
WriteThenFail V
RaiseEvent Out(CStr(V) & " " & CStr(Err.number))`, String.raw`Sub WriteThenFail(P As Long)
    P = 3
    Err.Raise 20009
    P = 4
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['3 20009']);
  });

  it('recursiveActivations_HaveOwnHandlerState', () => {
    const r = evalMain('RaiseEvent Out(CStr(Level(3)))', String.raw`Function Level(ByVal N As Long) As Long
    If N = 0 Then Err.Raise 20000 + N
    On Error GoTo H
    Level = Level(N - 1) + 1
    Exit Function
H:
    Level = 100 * N
End Function`);
    expect(completed(r), summary(r)).toBe(true);
    // Level(1) catches the error of Level(0): 100; Level(2) = 101, Level(3) = 102
    expect(out(r)).toEqual(['102']);
  });

  it('errorStatementIsInnermostStatement_CallStackInReport', () => {
    const host = new TestHost();
    const { execution: e } = start(String.raw`Public Sub Main()
    Helper
End Sub
Sub Helper()
    Err.Raise 20123
End Sub`, host);
    expect(e.status).toBe('failed');
    const reports: { error: ScriptErrorInfo; handled: boolean }[] = [];
    for (const o of host.observations) if (o.kind === 'error') reports.push({ error: o.error, handled: o.handled });
    expect(reports.length).toBe(1);
    const error = reports[0];
    expect(error.handled).toBe(false);
    expect(error.error.callStack.map((s) => s.procedure)).toEqual(['Helper', 'Main']);
    expect(error.error.callStack[0].statement).toBe(e.error!.statement);
    expect(e.error!.number).toBe(20123);
  });
});
