// The logical storage accounting of CharacterScript.md §17.1 over the whole instance: argument temporaries are allocated when they are
// made, so pending arguments of nested calls cannot hold copies beyond the limits; every way a call can end releases what it allocated;
// nested records and arrays count all their cells.

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { evalMain, limits, out, outEvent, start, summary, TestHost } from './support.js';

const pair = `Type Pair
    A As Long
    B As Long
End Type
Dim M As Pair

`;

function isCompleted(r: ScriptEvalResult): boolean {
  return r.refused === undefined && r.status === 'completed';
}

describe('ExecStorageAccountingTests', () => {
  it('argumentTemporariesAreAllocatedWhenTheyAreMade', () => {
    // module 2 cells + Main's local 1 = 3; storageCells 6. A record temporary is allocated before later arguments are evaluated:
    // the second (M) needs 2 more cells (7 > 6), so error 7 is raised there and Mark is never called.
    const r = evalMain(`Dim n As Long
On Error Resume Next
n = K((M), (M), Mark(1))
RaiseEvent Out("a " & CStr(Err.number)): Err.Clear
n = K2((M), Mark(2), (M))
RaiseEvent Out("b " & CStr(Err.number)): Err.Clear
J (M)
RaiseEvent Out("c " & CStr(Err.number))`, pair + `
Private Function K(P As Pair, Q As Pair, R As Long) As Long
    K = 1
End Function
Private Function K2(P As Pair, R As Long, Q As Pair) As Long
    K2 = 1
End Function
Private Function Mark(ByVal V As Long) As Long
    RaiseEvent Out("mark " & CStr(V))
    Mark = V
End Function
Private Sub J(P As Pair)
    RaiseEvent Out("j")
End Sub`, limits({ maxStorageCells: 6 }));
    expect(isCompleted(r), summary(r)).toBe(true);
    // b: (M) holds 2 cells (5), then Mark's frame needs 2 (7 > 6); c: nothing leaked, J fits (5)
    expect(out(r)).toEqual(['a 7', 'b 7', 'j', 'c 0']);
  });

  it('nestedPendingTemporariesCountTowardsTheLimit', () => {
    // each level holds a 400,000-cell copy while the inner call's arguments are evaluated: the third copy exceeds 1,000,000
    const r = evalMain(`Dim n As Long
On Error Resume Next
n = K((M), K((M), K((M), 0)))
RaiseEvent Out(CStr(Err.number) & " " & CStr(n)): Err.Clear
n = K((M), 5)
RaiseEvent Out(CStr(Err.number) & " " & CStr(n))`, `Type Big
    A(1 To 400000) As Long
End Type
Dim M As Big
Private Function K(P As Big, ByVal N As Long) As Long
    K = N + 1
End Function`);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['7 0', '0 6']);
  });

  it('failedCallsReleaseTheirTemporaries', () => {
    const host = new TestHost();
    const { instance, execution } = start(outEvent + pair + `
Public Sub Main()
    On Error Resume Next
    Deep 1, (M)
    RaiseEvent Out(CStr(Err.number))
    Err.Clear
    Fail (M), (M)
    RaiseEvent Out(CStr(Err.number))
End Sub
Private Sub Deep(ByVal D As Long, P As Pair)
    Deep D + 1, (M)
End Sub
Private Sub Fail(P As Pair, Q As Pair)
    Err.Raise 5
End Sub
`, host);
    host.advance(instance, 0);
    expect(execution.status).toBe('completed');
    expect(host.out).toEqual(['Out 28', 'Out 5']);
    // only the module variable is left: every temporary and frame was released (call depth, errors)
    expect(instance.account.cells).toBe(2);
    expect(instance.account.stringData).toBe(0);
  });

  it('cancellationReleasesFramesTemporariesAndLocks', () => {
    const host = new TestHost();
    const { instance, execution } = start(outEvent + pair + `
Dim A() As String
Public Sub Main()
    ReDim A(1 To 3)
    A(1) = "abc"
    Hold A(1), (M), "xy" & "z"
End Sub
Private Sub Hold(S As String, P As Pair, T As String)
    Dim L(1 To 10) As String
    L(1) = "12345"
    Sleep 1000
End Sub
`, host);
    host.advance(instance, 0);
    expect(execution.status).toBe('running');
    // module 2 + A's 3 cells; Main's frame 0; Hold's temporaries 2 + 1, locals 10; strings "abc", "xyz", "12345"
    expect(instance.account.cells).toBe(2 + 3 + 3 + 10);
    expect(instance.account.stringData).toBe(3 + 3 + 5);
    expect(execution.cancel()).toBe(true);
    expect(execution.status).toBe('cancelled');
    expect(instance.account.cells).toBe(2 + 3);
    expect(instance.account.stringData).toBe(3);
    // the element reference's lock was released: the array can be resized by the next execution
    const next = instance.run('Main');
    expect(next.refusals).toEqual([]);
    host.advance(instance, 0);
    expect(next.execution!.status).toBe('running');
    expect(host.errors).toEqual([]);
    instance.dispose();
    expect(instance.account.cells).toBe(0);
  });

  it('nestedRecordsAndArraysOfRecordsCountEveryCell', () => {
    // Inner: 1 + 4 = 5 cells; Outer: 5 + 3 × 5 + 1 = 21; Dim w(1 To 2) As Outer: 42 cells; ReDim d(1 To 3) As Outer: 63 cells
    const host = new TestHost();
    const { instance } = start(outEvent + `
Type Inner
    X As Long
    Tags(1 To 4) As String
End Type
Type Outer
    First As Inner
    Rest(1 To 3) As Inner
    Name As String
End Type
Dim W(1 To 2) As Outer
Dim D() As Outer
Public Sub Main()
    On Error Resume Next
    W(2).Rest(3).Tags(4) = "abcd"
    ReDim D(1 To 3)
    RaiseEvent Out(CStr(Err.number))
    ReDim D(1 To 4)
    RaiseEvent Out(CStr(Err.number) & " " & CStr(UBound(D)))
    D(1) = W(2)
    RaiseEvent Out(D(1).Rest(3).Tags(4))
End Sub
`, host, { limits: limits({ maxStorageCells: 42 + 63 + 20 }) });
    host.advance(instance, 0);
    // the fourth Outer (21 cells) would exceed 125: error 7 and D keeps its 3 elements
    expect(host.out).toEqual(['Out 0', 'Out 7 3', 'Out abcd']);
    expect(instance.account.cells).toBe(42 + 63);
    expect(instance.account.stringData).toBe(8);
  });

  it('repeatedCreateRunDisposeLeavesNothingBehind', () => {
    for (let i = 0; i < 200; i++) {
      const host = new TestHost();
      const { instance, execution } = start(outEvent + pair + `
Public Sub Main()
    Dim S As String
    S = String$(1000, "x")
    M.A = Len(S)
    Sleep 10
End Sub
`, host);
      host.advance(instance, i % 2 === 0 ? 0 : 20);
      expect(execution.status).toBe(i % 2 === 0 ? 'running' : 'completed');
      instance.dispose();
      expect(instance.account.cells).toBe(0);
      expect(instance.account.stringData).toBe(0);
      expect(instance.isDisposed).toBe(true);
    }
  });
});
