// Procedures, functions, parameter passing and recursion (CharacterScript.md §7.3, §7.4).

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { ScriptValue } from '../../../src/basic/values/index.js';
import { TestHost, evalMain, evaluate, limits, out, outEvent, start, summary } from './support.js';

function completed(r: ScriptEvalResult): boolean {
  return r.status === 'completed' && r.refused === undefined;
}

describe('ExecProcedureTests', () => {
  it('swap_ByRefDefault_AndParenthesizedArgumentIsTemporary', () => {
    // §7.4 example
    const r = evalMain(`Dim X As Integer, Y As Integer
X = 1: Y = 2
Swap X, Y
RaiseEvent Out(CStr(X) & CStr(Y))
Swap (X), Y
RaiseEvent Out(CStr(X) & CStr(Y))`, `Private Sub Swap(A As Integer, B As Integer)
    Dim T As Integer
    T = A: A = B: B = T
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['21', '22']);
  });

  it('byVal_IsLocalCopy_AndAliasingSeesWritesAtOnce', () => {
    const r = evalMain(`Dim A As Long
A = 5
Twice A
RaiseEvent Out(CStr(A))
Both A, A
RaiseEvent Out(CStr(A))
M = 1
SeeModule M
RaiseEvent Out(CStr(M))`, `Dim M As Long
Sub Twice(ByVal V As Long)
    V = V * 2
End Sub
Sub Both(P As Long, Q As Long)
    P = 10
    Q = Q + P
End Sub
Sub SeeModule(P As Long)
    P = 7
    RaiseEvent Out("seen " & CStr(M))
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['5', '20', 'seen 7', '7']);
  });

  it('elementAndFieldByRef_PassLocations', () => {
    const r = evalMain(`Dim A(2) As Long
Dim P As Point
Bump A(1)
Bump A(1)
Bump P.Y
RaiseEvent Out(CStr(A(0)) & CStr(A(1)) & CStr(P.X) & CStr(P.Y))`, `Type Point
    X As Long
    Y As Long
End Type
Sub Bump(V As Long)
    V = V + 1
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['0201']);
  });

  it('byRefParameterPassesItsLocationOn', () => {
    const r = evalMain(`Dim V As Long
Outer V
RaiseEvent Out(CStr(V))`, `Sub Outer(P As Long)
    Inner P
End Sub
Sub Inner(Q As Long)
    Q = 42
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['42']);
  });

  it('objectByRef_SetNothingClearsCaller', () => {
    const host = new TestHost();
    const { execution: e } = start(outEvent + `Dim C As Character
Public Sub Main()
    Set C = LoadCharacter("owl")
    Keep C
    RaiseEvent Out(CStr(C Is Nothing))
    Clear C
    RaiseEvent Out(CStr(C Is Nothing))
End Sub
Sub Keep(ByVal X As Character)
    Set X = Nothing
End Sub
Sub Clear(X As Character)
    Set X = Nothing
End Sub`, host);
    expect(e.status).toBe('completed');
    expect(host.out).toEqual(['Out False', 'Out True']);
  });

  it('optionalDefaults_AndNamedArguments', () => {
    const r = evalMain(`Show 1
Show 1, 2
Show C:=5, A:=3
Dim V As Long
V = 9
Opt
Opt V
RaiseEvent Out(CStr(V))`, `Sub Show(ByVal A As Long, Optional ByVal B As Long = 20, Optional ByVal C As Long = 30)
    RaiseEvent Out(CStr(A) & " " & CStr(B) & " " & CStr(C))
End Sub
Sub Opt(Optional P As Long = 4)
    P = P + 1
    RaiseEvent Out("P " & CStr(P))
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['1 20 30', '1 2 30', '3 20 5', 'P 5', 'P 10', '10']);
  });

  it('namedArguments_EvaluatedInWrittenOrder', () => {
    const r = evalMain(`Two B:=Track(2), A:=Track(1)
RaiseEvent Out(Trail)`, `Dim Trail As String
Function Track(ByVal V As Long) As Long
    Trail = Trail & CStr(V)
    Track = V
End Function
Sub Two(ByVal A As Long, ByVal B As Long)
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['21']);
  });

  it('functions_ResultStartsAtDefault_RecursionAndRecords', () => {
    const r = evalMain(`RaiseEvent Out(CStr(Fact(10)) & " " & CStr(Zero()) & "|" & Blank() & "|")
Dim P As Point
P = MakePoint(3, 4)
RaiseEvent Out(CStr(P.X + P.Y) & " " & CStr(MakePoint(1, 2).Y))`, `Type Point
    X As Long
    Y As Long
End Type
Function Fact(ByVal N As Long) As Long
    If N <= 1 Then
        Fact = 1
    Else
        Fact = N * Fact(N - 1)
    End If
End Function
Function Zero() As Double
End Function
Function Blank() As String
End Function
Function MakePoint(ByVal X As Long, ByVal Y As Long) As Point
    MakePoint.X = X
    MakePoint.Y = Y
End Function`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['3628800 0||', '7 2']);
  });

  it('static_KeepsValueBetweenCalls_ExitSubAndExitFunction', () => {
    const r = evalMain(`Counter
Counter
Counter
RaiseEvent Out(CStr(Early(True)) & CStr(Early(False)))`, `Sub Counter()
    Static N As Long
    N = N + 1
    RaiseEvent Out(CStr(N))
    Exit Sub
    RaiseEvent Out("never")
End Sub
Function Early(ByVal B As Boolean) As Long
    Early = 1
    If B Then Exit Function
    Early = 2
End Function`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['1', '2', '3', '12']);
  });

  it('callDepth_EntryIsFrameOne_64Frames', () => {
    // §17: 64 frames; the entry is frame 1, so 63 nested calls fit below it (decision F.5)
    const declarations = `Dim Deepest As Long
Sub Down(ByVal N As Long, ByVal Max As Long)
    Deepest = N
    If N < Max Then Down N + 1, Max
End Sub`;
    let r = evalMain('Down 2, 64\nRaiseEvent Out(CStr(Deepest))', declarations);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['64']);
    r = evalMain('Down 2, 65', declarations);
    expect(r.status).toBe('failed');
    expect(r.error!.number).toBe(28);
    r = evalMain('Down 2, 10', declarations, limits({ maxCallDepth: 9 }));
    expect(r.error!.number).toBe(28);
    r = evalMain('Down 2, 10', declarations, limits({ maxCallDepth: 10 }));
    expect(completed(r), summary(r)).toBe(true);
  });

  it('infiniteRecursion_IsError28_AndCatchable', () => {
    const r = evalMain(`On Error Resume Next
Forever 1
RaiseEvent Out(CStr(Err.number) & " " & CStr(Deepest))`, `Dim Deepest As Long
Sub Forever(ByVal N As Long)
    Deepest = N
    Forever N + 1
End Sub`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['28 63']);
  });

  it('entryArguments_PositionalNamedAndConverted', () => {
    const body = outEvent + `Public Sub Greet(ByVal Name As String, Optional ByVal Times As Integer = 2, Optional Flag As Boolean = False)
    RaiseEvent Out(Name & CStr(Times) & CStr(Flag))
End Sub`;
    const s = ScriptValue.string;
    const l = ScriptValue.long;
    let r = evaluate(body, { entry: 'Greet', args: [s('A')] });
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['A2False']);
    r = evaluate(body, { entry: 'greet', named: [{ name: 'NAME', value: s('B') }, { name: 'times', value: l(5) }] });
    expect(out(r)).toEqual(['B5False']);
    r = evaluate(body, { entry: 'Greet', args: [s('C'), ScriptValue.double(2.5)!] });
    expect(out(r)).toEqual(['C2False']);
    expect(evaluate(body, { entry: 'Greet' }).refused).toEqual(['argument-missing']);
    expect(evaluate(body).refused).toEqual(['unknown-entry']);
    expect(evaluate(body, { entry: 'Greet', args: [l(1)] }).refused).toEqual(['argument-type']);
    expect(evaluate(body, { entry: 'Greet', args: [s('x'), l(40000)] }).refused).toEqual(['argument-type']);
    expect(evaluate(body, { entry: 'Greet', args: [s('x'), l(1), ScriptValue.boolean(true), l(1)] }).refused).toEqual(['argument-unknown']);
    expect(evaluate(body, { entry: 'Greet', args: [s('x')], named: [{ name: 'Name', value: s('y') }] }).refused).toEqual(['argument-unknown']);
    expect(evaluate(body, { entry: 'Greet', named: [{ name: 'Other', value: s('y') }] }).refused).toEqual(['argument-missing', 'argument-unknown']);
  });

  it('entryByRefParameter_RefersToCopy', () => {
    const body = outEvent + `Public Sub Main(N As Long)
    N = N + 1
    RaiseEvent Out(CStr(N))
End Sub`;
    const r = evaluate(body, { args: [ScriptValue.long(1)] });
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['2']);
  });
});
