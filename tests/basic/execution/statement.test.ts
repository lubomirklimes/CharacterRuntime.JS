// Statements, control flow and expressions (CharacterScript.md §6, §7.1, §7.2), observed through `RaiseEvent`.

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { ScriptRandom } from '../../../src/basic/values/index.js';
import { evalMain, out, summary, text } from './support.js';

function completed(r: ScriptEvalResult): boolean {
  return r.status === 'completed' && r.refused === undefined;
}

describe('ExecStatementTests', () => {
  it('conformanceExample_RoundingAndMod', () => {
    // CF §13.4 example
    const r = evalMain(String.raw`Dim N As Long
N = 2.5
RaiseEvent Out(CStr(N) & " " & CStr(3.5 \ 1) & " " & CStr(-7 Mod 3) & " " & Str$(5) & " " & CStr(-2 ^ 2))`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['2 4 -1  5 -4']);
    expect(r.errors).toEqual([]);
    expect(r.error).toBeUndefined();
  });

  it('ifElseIfElse_TakesFirstTrueClause', () => {
    const r = evalMain(`Dim I As Integer
For I = 1 To 4
    If I = 1 Then
        RaiseEvent Out("one")
    ElseIf I < 3 Then
        RaiseEvent Out("two")
    ElseIf I < 4 Then
        RaiseEvent Out("three")
    Else
        RaiseEvent Out("other")
    End If
Next
If I = 5 Then RaiseEvent Out("five") Else RaiseEvent Out("no")`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['one', 'two', 'three', 'other', 'five']);
  });

  it('selectCase_ValuesRangesIsAndElse', () => {
    const r = evalMain(`Dim I As Long
For I = 0 To 7
    Select Case I
        Case 0
            RaiseEvent Out("zero")
        Case 1, 2
            RaiseEvent Out("small")
        Case 3 To 4
            RaiseEvent Out("range")
        Case Is >= 6
            RaiseEvent Out("big")
        Case Else
            RaiseEvent Out("else")
    End Select
Next`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['zero', 'small', 'small', 'range', 'range', 'else', 'big', 'big']);
  });

  it('selectCase_SelectorEvaluatedOnceAndItemsUntilMatch', () => {
    // §7.2: e evaluated once, items in order until one matches
    const r = evalMain(`Select Case Count()
    Case Count(), Count()
        RaiseEvent Out("matched")
    Case Count()
        RaiseEvent Out("late")
End Select
RaiseEvent Out(CStr(N))`, 'Dim N As Long\nFunction Count() As Long\n    N = N + 1\n    Count = N\nEnd Function\n');
    expect(completed(r), summary(r)).toBe(true);
    // selector 1; first case items 2, 3 do not match; second case 4 does not match
    expect(out(r)).toEqual(['4']);
  });

  it('for_FinalValueIsFirstFailingValue_AndNegativeStep', () => {
    const r = evalMain(`Dim I As Integer
Dim S As String
For I = 10 To 1 Step -3
    S = S & CStr(I) & ","
Next I
RaiseEvent Out(S & CStr(I))
For I = 5 To 1
    RaiseEvent Out("never")
Next
RaiseEvent Out(CStr(I))`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['10,7,4,1,-2', '5']);
  });

  it('for_BoundsEvaluatedOnceInOrder', () => {
    const r = evalMain(`Dim I As Long
Dim Count As Long
For I = Track(1) To Track(3) Step Track(1)
    Count = Count + 1
Next
RaiseEvent Out(Trail & " " & CStr(Count))`, 'Dim Trail As String\nFunction Track(ByVal V As Long) As Long\n    Trail = Trail & CStr(V)\n    Track = V\nEnd Function\n');
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['131 3']);
  });

  it('for_ZeroStepIsError5_AndIntegerOverflowIsError6', () => {
    let r = evalMain(`Dim I As Integer
For I = 1 To 2 Step 0
Next`);
    expect(r.status).toBe('failed');
    expect(r.error!.number).toBe(5);
    r = evalMain(`Dim I As Integer
For I = 32766 To 32767
Next`);
    expect(r.status).toBe('failed');
    expect(r.error!.number).toBe(6);
  });

  it('doLoops_AllForms', () => {
    const r = evalMain(`Dim I As Long
Do While I < 3
    I = I + 1
Loop
RaiseEvent Out(CStr(I))
Do
    I = I + 1
Loop Until I >= 10
RaiseEvent Out(CStr(I))
Do Until I = 0
    I = I - 2
Loop
RaiseEvent Out(CStr(I))
Do
    I = I + 1
Loop While I < 0
RaiseEvent Out(CStr(I))
While I < 5
    I = I + 2
Wend
RaiseEvent Out(CStr(I))
Do
    I = I + 1
    If I = 9 Then Exit Do
Loop
RaiseEvent Out(CStr(I))`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['3', '10', '0', '1', '5', '9']);
  });

  it('exitFor_LeavesInnermostLoop', () => {
    const r = evalMain(`Dim I As Long, J As Long, S As String
For I = 1 To 3
    For J = 1 To 3
        If J = 2 Then Exit For
        S = S & CStr(I) & CStr(J) & " "
    Next
Next
RaiseEvent Out(S)`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['11 21 31 ']);
  });

  it('with_RecordIsReferenceAndEvaluatedOnce', () => {
    const r = evalMain(`Dim Path(1 To 2) As Waypoint
With Path(Pick())
    .X = 5
    .Y = .X * 2
End With
RaiseEvent Out(CStr(Path(2).X) & " " & CStr(Path(2).Y) & " " & CStr(Picks))`, `Type Waypoint
    X As Long
    Y As Long
End Type
Dim Picks As Long
Function Pick() As Long
    Picks = Picks + 1
    Pick = 2
End Function`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['5 10 1']);
  });

  it('evaluationOrder_IndexThenValueThenBoundsCheck', () => {
    // §6.8: an out-of-range target index raises 9 after the right-hand side was evaluated; nothing is written
    const r = evalMain(`Dim A(1 To 1) As Long
On Error Resume Next
A(Next1()) = Next1()
RaiseEvent Out(CStr(Err.number) & " " & CStr(N) & " " & CStr(A(1)))`, 'Dim N As Long\nFunction Next1() As Long\n    N = N + 2\n    Next1 = N\nEnd Function\n');
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['9 4 0']);
  });

  it('strings_ConcatenationAndBuiltins', () => {
    const r = evalMain(`Dim S As String
S = "Ahoj"
S = S & ", " & UCase$("svete") & vbTab
RaiseEvent Out(S & CStr(Len(S)))
RaiseEvent Out(Mid$("abcdef", 2, 3) & Left$("xyz", 2) & Right$("xyz", 1))`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['Ahoj, SVETE\t12', 'bcdxyz']);
  });

  it('unfoldedConstantExpression_FailsAtRunTime', () => {
    // decision I.5: a foldable expression outside Const and declaration bounds that fails is a run-time error
    let r = evalMain(`Dim X As Integer
RaiseEvent Out("before")
X = 32767 + 1
RaiseEvent Out("after")`);
    expect(r.status).toBe('failed');
    expect(r.error!.number).toBe(6);
    expect(out(r)).toEqual(['before']);
    r = evalMain(String.raw`On Error Resume Next
RaiseEvent Out(CStr(1 \ 0))
RaiseEvent Out(CStr(Err.number))`);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['11']);
  });

  it('rnd_IsDeterministicPerSeed_AndRandomizeRestarts', () => {
    const body = `Dim A As Single, B As Single
A = Rnd
Randomize 7
B = Rnd
Randomize 7
RaiseEvent Out(CStr(B = Rnd))
Randomize
RaiseEvent Out(CStr(A = Rnd))`;
    const r1 = evalMain(body, '', undefined, 42);
    expect(completed(r1), summary(r1)).toBe(true);
    expect(out(r1)).toEqual(['True', 'True']);
  });

  it('rnd_MatchesGeneratorSequence', () => {
    // §11.5: (u >> 8) / 2^24 of the instance generator seeded with the instance seed
    const generator = new ScriptRandom(5);
    const expected = [0, 1, 2].map(() => text(generator.nextSingle()));
    const r = evalMain('RaiseEvent Out(CStr(Rnd))\nRaiseEvent Out(CStr(Rnd()))\nRaiseEvent Out(CStr(Rnd))', '', undefined, 5);
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(expected);
  });

  it('end_EndsTheInstance', () => {
    const r = evalMain('RaiseEvent Out("a")\nEnd\nRaiseEvent Out("b")');
    expect(r.status).toBe('ended');
    expect(out(r)).toEqual(['a']);
    expect(r.error).toBeUndefined();
  });

  it('sleep_AdvancesLogicalClock', () => {
    let r = evalMain('Sleep 100\nRaiseEvent Out("a")\nSleep 0\nSleep 600000\nRaiseEvent Out("b")');
    expect(completed(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['a', 'b']);
    r = evalMain('Sleep 600001');
    expect(r.error!.number).toBe(5);
    r = evalMain('Sleep -1');
    expect(r.error!.number).toBe(5);
  });
});
