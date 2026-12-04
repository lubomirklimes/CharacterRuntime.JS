// Storage locations that survive blocking operations, reference lifetimes, aggregate accounting and budget resumption.
import { describe, expect, it } from 'vitest';
import { ScriptStatementBudget } from '../../../src/basic/execution/index.js';
import { ScriptValue } from '../../../src/basic/values/index.js';
import { TestHost, evalMain, instance, limits, out, outEvent, start, summary } from './support.js';

describe('ByRef as real storage locations', () => {
  it('a ByRef parameter sees writes made by a handler while the procedure is suspended', () => {
    const host = new TestHost();
    const body = outEvent + `Dim WithEvents Bot As Character
Dim g As Long
Public Sub Main()
    Set Bot = LoadCharacter("robot")
    P g
    RaiseEvent Out(CStr(g))
End Sub
Sub P(ByRef x As Long)
    x = 5
    Sleep 10
    DoEvents
    x = x + 1
End Sub
Sub Bot_Click()
    g = g + 100
End Sub
`;
    const { instance, execution } = start(body, host);
    instance.deliverEvent(host.character('robot'), 'Click', []);
    host.advanceFully(instance, 20);
    expect(execution.status).toBe('completed');
    expect(host.out).toEqual(['Out 106']);
  });

  it('an array element passed ByRef keeps its location across a Sleep and locks the array', () => {
    const r = evalMain(`Dim a() As Long
ReDim a(3)
On Error Resume Next
P a, a(2)
RaiseEvent Out(CStr(Err.Number) & " " & a(2))
Err.Clear
ReDim a(5)
RaiseEvent Out(CStr(Err.Number) & " " & UBound(a))`,
    `Sub P(b() As Long, ByRef x As Long)
    x = 7
    Sleep 5
    ReDim b(10)
    x = x + 1
End Sub`);
    expect(summary(r)).toContain('status completed');
    // ReDim inside P fails with 10 (a(2) is referenced by x); P has no handler, so the error leaves P and Main resumes after the
    // call; the lock ends with the call
    expect(out(r)).toEqual(['10 7', '0 5']);
    expect(r.errors.map((e) => e.number)).toEqual([10]);
  });

  it('Erase of an array whose element is held by a record With is error 10 until End With', () => {
    const r = evalMain(`Dim a(2) As Pt
Dim e As Long
On Error Resume Next
With a(1)
    .X = 3
    Erase a
    e = Err.Number
End With
Err.Clear
Erase a
RaiseEvent Out(e & " " & Err.Number & " " & a(1).X)`, 'Type Pt\n    X As Long\nEnd Type');
    expect(out(r)).toEqual(['10 0 0']);
  });

  it('a parenthesized argument is a temporary: the variable is not changed', () => {
    const r = evalMain('Dim v As Long\nv = 1\nP (v)\nRaiseEvent Out(CStr(v))\nP v\nRaiseEvent Out(CStr(v))', 'Sub P(ByRef x As Long)\n    Sleep 1\n    x = 9\nEnd Sub');
    expect(out(r)).toEqual(['1', '9']);
  });
});

describe('aggregate storage accounting', () => {
  const rec = 'Type Rec\n    S As String\n    N(9) As Long\nEnd Type\n';

  it('repeated record temporaries (parenthesized arguments) are released: the counts return to the baseline', () => {
    const host = new TestHost();
    const body = outEvent + rec + `Dim rr As Rec
Public Sub Main()
    Dim i As Long
    rr.S = String$(1000, "x")
    For i = 1 To 500
        Q (rr)
    Next
    RaiseEvent Out("done")
End Sub
Sub Q(c As Rec)
    c.S = c.S & "y"
    Sleep 0
End Sub
`;
    const { instance, execution } = start(body, host);
    host.advanceFully(instance, 0);
    expect(execution.status).toBe('completed');
    expect(instance.account.stringData).toBe(1000);
    expect(instance.account.cells).toBe(11);
  });

  it('a record temporary beyond the string data limit is error 7 at the call and allocates nothing', () => {
    const r = evalMain(`On Error Resume Next
rr.S = String$(600, "x")
Q (rr)
RaiseEvent Out(CStr(Err.Number))`, rec + 'Dim rr As Rec\nSub Q(c As Rec)\n    RaiseEvent Out("entered")\nEnd Sub', limits({ maxStringData: 1000 }));
    expect(out(r)).toEqual(['7']);
  });

  it('pending temporaries of nested calls count together', () => {
    const r = evalMain(`On Error Resume Next
s = String$(400, "x")
RaiseEvent Out(CStr(F((s), F((s), F((s), 0)))))
RaiseEvent Out(CStr(Err.Number))`, 'Dim s As String\nFunction F(ByRef a As String, ByVal n As Long) As Long\n    F = n + 1\nEnd Function', limits({ maxStringData: 1500 }));
    // s (400) + three temporaries of 400 each = 1600 > 1500: the third temporary is refused
    expect(out(r)).toEqual(['7']);
  });
});

describe('advance budget', () => {
  it('a tiny budget gives the same trace as an unlimited one, resuming exactly where it stopped', () => {
    const body = outEvent + `Public Sub Main()
    Dim i As Long, t As Long
    For i = 1 To 2000
        t = t + F(i)
        If i Mod 500 = 0 Then RaiseEvent Out(CStr(t))
    Next
End Sub
Function F(ByVal n As Long) As Long
    If n Mod 2 = 0 Then F = n Else F = -n
End Function
`;
    const run = (budget: number): { out: string[]; calls: number } => {
      const host = new TestHost();
      const inst = instance(body, host);
      inst.budget = new ScriptStatementBudget(budget);
      inst.run('Main');
      const calls = host.advanceFully(inst, 0);
      return { out: host.out, calls };
    };
    const full = run(ScriptStatementBudget.defaultLimit);
    const tiny = run(7);
    expect(tiny.out).toEqual(full.out);
    expect(full.out).toEqual(['Out 250', 'Out 500', 'Out 750', 'Out 1000']);
    expect(tiny.calls).toBeGreaterThan(1000);
  });

  it('an entry argument converts as for assignment', () => {
    const host = new TestHost();
    const { execution } = start(outEvent + 'Public Sub Main(ByVal n As Integer)\n    RaiseEvent Out(CStr(n))\nEnd Sub', host,
      { args: [ScriptValue.double(2.5)!] });
    expect(execution.status).toBe('completed');
    expect(host.out).toEqual(['Out 2']);
  });
});
