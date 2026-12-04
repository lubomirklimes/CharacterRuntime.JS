// Checks of the heap interpreter: ByRef references managed by the interpreter (aliasing, element locks), copies of arrays and records,
// unwinding of nested calls, and stepping through calls that block.

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { TestHost, evalMain, instance as createInstance, out, outEvent, start, statementId, summary } from './support.js';

function completed(r: ScriptEvalResult): boolean {
  return r.status === 'completed' && r.refused === undefined;
}

describe('ExecInterpreterTests', () => {
  it('byRef_SameVariableTwice_AliasesSeeEachOther', () => {
    const r = evalMain(`Dim V As Long
Twice V, V
RaiseEvent Out(CStr(V))`, `Sub Twice(A As Long, B As Long)
    A = 5
    B = B * 3
    RaiseEvent Out(CStr(A) & " " & CStr(B))
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['15 15', '15']);
  });

  it('byRef_ElementLocksArray_UntilTheCallReturns', () => {
    const r = evalMain(`ReDim A(1 To 3)
A(2) = 7
Touch A(2)
RaiseEvent Out(CStr(UBound(A)) & " " & CStr(A(2)))`, `Dim A() As Long
Sub Touch(E As Long)
    On Error Resume Next
    ReDim A(1 To 5)
    RaiseEvent Out("redim " & CStr(Err.Number))
    Err.Clear
    Erase A
    RaiseEvent Out("erase " & CStr(Err.Number))
    E = E + 1
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['redim 10', 'erase 10', '3 8']);
  });

  it('copies_AreIndependent_ArraysRecordsAndTemporaries', () => {
    const r = evalMain(`Dim P As Pt, Q As Pt, A(1 To 2) As Pt, B() As Pt
P.X = 1: P.Tags(1) = "a"
Q = P
Q.X = 2: Q.Tags(1) = "b"
A(1) = P
B = A
B(1).Tags(1) = "c"
Bump (P)
RaiseEvent Out(CStr(P.X) & P.Tags(1) & CStr(Q.X) & Q.Tags(1) & A(1).Tags(1) & B(1).Tags(1))`, `Type Pt
    X As Long
    Tags(1 To 2) As String
End Type
Sub Bump(R As Pt)
    R.X = 99
    R.Tags(1) = "z"
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['1a2bac']);
  });

  it('errorInDeepCall_UnwindsEveryFrame_AccountReturnsToBase', () => {
    const host = new TestHost();
    const { instance, execution } = start(outEvent + `Function F(ByVal n As Long, S As String) As Long
    Dim Pad(1 To 3) As String
    Pad(1) = S
    If n = 0 Then Err.Raise 20001
    F = F(n - 1, S & "x")
End Function
Public Sub Main()
    On Error Resume Next
    Dim r As Long
    r = F(40, "abc")
    RaiseEvent Out(CStr(Err.Number))
End Sub`, host);
    expect(execution.status).toBe('completed');
    expect(host.out).toEqual(['Out 20001']);
    expect(instance.account.stringData).toBe(0);
    expect(instance.account.cells).toBe(0);
  });

  it('stepOver_CallThatBlocks_PausesAfterItReturns', () => {
    const host = new TestHost();
    const instance = createInstance(outEvent + `Public Sub Main()
    Wait2
    RaiseEvent Out("after")
End Sub
Sub Wait2()
    Sleep 5
    RaiseEvent Out("woke")
End Sub`, host);
    const program = instance.program;
    instance.setBreakpoints([statementId(program, 'Wait2')]);
    const e = instance.run('Main').execution!;
    host.advance(instance, 0);
    expect(instance.pausedStatement).toBe(statementId(program, 'Wait2'));
    instance.stepOver();
    host.advance(instance, 10);
    expect(host.out).toEqual(['Out woke']);
    expect(instance.pausedStatement).toBe(statementId(program, 'RaiseEvent Out("after")'));
    instance.continueExecution();
    host.advance(instance, 10);
    expect(e.status).toBe('completed');
    expect(host.out).toEqual(['Out woke', 'Out after']);
  });
});
