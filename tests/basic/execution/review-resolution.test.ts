// The language review resolutions of DECISIONS.md §M (M.1–M.3, M.6–M.8).

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { evalMain, evaluate, limits, out, outEvent, start, summary, TestHost } from './support.js';

function isCompleted(r: ScriptEvalResult): boolean {
  return r.refused === undefined && r.status === 'completed';
}

describe('ExecReviewResolutionTests', () => {
  // (the .NET case with a host interface type needs the example environment and is covered there)
  it.each([
    ['Optional ByVal c As Character = Nothing', 'O'],
    ['Optional c As Character = Nothing', 'O'],
    ['Optional ByVal c As Character = Nothing', 'O Nothing'],
    ['Optional ByVal c As Resource = Nothing', 'O'],
  ])('m1_OmittedObjectOptional_IsNothing(%s, %s)', (parameter, call) => {
    const host = new TestHost();
    const { execution } = start(outEvent + `Sub O(${parameter})\n    RaiseEvent Out(CStr(c Is Nothing))\nEnd Sub\nPublic Sub Main()\n    ${call}\nEnd Sub\n`, host);
    expect(execution.status).toBe('completed');
    expect(host.out).toEqual(['Out True']);
  });

  it('m1_EntryOptionalScalarDefault', () => {
    const r = evaluate(outEvent + 'Public Sub Main(Optional ByVal n As Long = 3)\n    RaiseEvent Out("n=" & n)\nEnd Sub\n');
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['n=3']);
  });

  it('m2_LoweredStringLength_AppliesToLiteralsAndFoldedConstants', () => {
    const l = limits({ maxStringLength: 5 });
    let r = evalMain('Dim S As String\nOn Error Resume Next\nS = "abc" & "def"\nRaiseEvent Out(CStr(Err.number) & "|" & S)', '', l);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['14|']);
    r = evalMain('Dim S As String\nOn Error Resume Next\nS = "abcdef"\nRaiseEvent Out(CStr(Err.number))', '', l);
    expect(out(r)).toEqual(['14']);
    r = evalMain('Dim S As String\nS = "abcde"\nRaiseEvent Out(S)', '', l);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['abcde']);
  });

  it('m3_TrailingColonAllowed_LeadingColonUnexpected', () => {
    const r = evalMain('Dim X As Long\nX = 1:\nRaiseEvent Out(CStr(X)):');
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['1']);
  });

  it('m6_LocksStayHeldWhileHandlerRuns_HandlerErrorPropagates', () => {
    const r = evalMain(`ReDim A(1 To 3)
On Error Resume Next
Work
RaiseEvent Out("caller " & CStr(Err.number))
Err.Clear
ReDim A(1)
RaiseEvent Out("free " & CStr(Err.number) & " " & CStr(UBound(A)))`, String.raw`Type Cell
    V As Long
End Type
Dim A() As Cell
Sub Work()
    On Error GoTo H
    With A(2)
        .V = 1 \ 0
    End With
    Exit Sub
H:
    ReDim A(5)
End Sub`);
    expect(isCompleted(r), summary(r)).toBe(true);
    // the handler runs while the With reference still locks A: ReDim is error 10 and propagates to the caller
    expect(out(r)).toEqual(['caller 10', 'free 0 1']);
    expect(r.errors.map((e) => `${e.number} ${e.handled}`)).toEqual(['11 true', '10 true']);
  });

  it('m7_BranchStartsWithClearedErr', () => {
    const r = evalMain(`On Error Resume Next
Err.Raise 20001
Parallel
Branch
    RaiseEvent Out("a " & CStr(Err.number))
Branch
    RaiseEvent Out("b " & CStr(Err.number))
End Parallel
RaiseEvent Out("main " & CStr(Err.number))`);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['a 0', 'b 0', 'main 20001']);
  });

  it('m8_ArrayAssignmentToFixedArrayParameter_IsError10', () => {
    const r = evalMain(`Dim F(1 To 2) As Long
F(1) = 7
On Error Resume Next
Copy F
RaiseEvent Out(CStr(Err.number) & " " & CStr(UBound(F)) & " " & CStr(F(1)))`, `Sub Copy(V() As Long)
    Dim D() As Long
    ReDim D(1 To 5)
    V = D
End Sub`);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['10 2 7']);
  });
});
