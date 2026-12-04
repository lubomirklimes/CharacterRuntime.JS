// Adversarial checks of CharacterScript execution (CharacterScript.md §5.2, §7.4, §9, §12, §17): references across blocking points,
// array locks, storage accounting with record copies, recursion without the native stack, work budgets, Parallel, events, the debugger
// and disposal from host callbacks. The scripts are written from the specification; only public API is used.
import { describe, expect, it } from 'vitest';
import { ScriptValue } from '../../src/basic/index.js';
import { ScriptBindings, ScriptHostObject, type ScriptHostCall } from '../../src/script/index.js';
import { Rig, CALC_JSON, iface, statementId } from '../script/support.js';
import { evaluate, program } from './script-helpers.js';

const run = (body: string, declarations = '', procedures = '', options = {}) => evaluate(program(body, declarations, procedures), options);

describe('ByRef references (§7.4)', () => {
  it('aliases survive Sleep: two ByRef parameters and a module variable see each other at once', () => {
    const r = run('X = 1\n Bump X, X\n RaiseEvent Out("X=" & X)', 'Dim X As Long', `
Sub Bump(A As Long, B As Long)
  A = A + 1
  Sleep 10
  RaiseEvent Out("B=" & B)
  B = B * 10
  Sleep 0
  RaiseEvent Out("A=" & A)
  X = X + 5
  DoEvents
  RaiseEvent Out("A=" & A & " B=" & B)
End Sub`);
    expect(r.status).toBe('completed');
    expect(r.values).toEqual(['B=2', 'A=20', 'A=25 B=25', 'X=25']);
  });

  it('an element reference keeps its index (evaluated once at the call) across Sleep, and locks the array', () => {
    const r = run('ReDim V(1 To 3)\n I = 2\n Touch V(I)\n RaiseEvent Out(V(1) & "," & V(2) & "," & V(3) & " " & UBound(V))', 'Dim V() As Long\nDim I As Long', `
Sub Touch(E As Long)
  I = 3
  Sleep 5
  E = 7
  On Error Resume Next
  ReDim V(1 To 10)
  RaiseEvent Out("ReDim " & Err.Number)
  Err.Clear
  Erase V
  RaiseEvent Out("Erase " & Err.Number)
  Err.Clear
  Dim W() As Long
  ReDim W(1 To 1)
  V = W
  RaiseEvent Out("assign " & Err.Number)
End Sub`);
    expect(r.status).toBe('completed');
    expect(r.values).toEqual(['ReDim 10', 'Erase 10', 'assign 10', '0,7,0 3']);
    expect(r.errors).toEqual([10, 10, 10]);
  });

  it('a parenthesized argument is a temporary; writes before an error remain', () => {
    const r = run('X = 1\n Twice (X)\n RaiseEvent Out(CStr(X))\n On Error Resume Next\n Fail X\n RaiseEvent Out(CStr(X))', 'Dim X As Long', `
Sub Twice(A As Long)
  A = A * 2
End Sub
Sub Fail(A As Long)
  A = 42
  A = A / 0
End Sub`);
    expect(r.values).toEqual(['1', '42']);
    expect(r.errors).toEqual([11]);
  });

  it('a ByRef record field reference survives recursion into outer frames', () => {
    const r = run('Dim P As Pt\n Deep P.X, 20\n RaiseEvent Out(CStr(P.X))', 'Private Type Pt\n X As Long\n Y As Long\nEnd Type', `
Sub Deep(Target As Long, ByVal N As Long)
  If N = 0 Then
    Sleep 1
    Target = Target + 100
  Else
    Target = Target + 1
    Deep Target, N - 1
  End If
End Sub`);
    expect(r.values).toEqual(['120']);
  });
});

describe('storage accounting (§17.1)', () => {
  const rec = 'Private Type Rec\n A(1 To 30) As Long\nEnd Type';

  it('record copies count their cells, and a refused allocation changes nothing', () => {
    const limits = { maxStorageCells: 100 };
    // module: Fixed (2 × 30 = 60 cells) + Dyn (0) + Count (1)
    const r = run(`On Error Resume Next
 ReDim Dyn(1 To 1)
 RaiseEvent Out("redim1 " & Err.Number & " " & UBound(Dyn))
 Err.Clear
 ReDim Dyn(1 To 2)
 RaiseEvent Out("redim2 " & Err.Number & " " & UBound(Dyn))
 Err.Clear
 Dyn = Fixed
 RaiseEvent Out("assign " & Err.Number & " " & UBound(Dyn))
 Err.Clear
 Dim Local1 As Long
 Copy
 RaiseEvent Out("copy " & Err.Number)`, `${rec}\nDim Fixed(1 To 2) As Rec\nDim Dyn() As Rec\nDim Count As Long`, `
Sub Copy()
  Dim Tmp As Rec
  Tmp = Fixed(1)
End Sub`, { limits });
    expect(r.status).toBe('completed');
    // Main's frame holds Local1 (1 cell): 62 + 30 = 92 fits, 62 + 60 does not; Copy's frame needs 30 more: 92 + 30 > 100
    expect(r.values).toEqual(['redim1 0 1', 'redim2 7 1', 'assign 7 1', 'copy 7']);
  });

  it('string data counts scalar values and is checked before a write', () => {
    const r = run(`On Error Resume Next
 S = String$(60, "\u{1F600}")
 T = S
 RaiseEvent Out("T " & Err.Number & " " & Len(T))
 Err.Clear
 S = ""
 T = String$(60, "x")
 RaiseEvent Out("T2 " & Err.Number & " " & Len(T))`, 'Dim S As String\nDim T As String', '', { limits: { maxStringData: 100 } });
    expect(r.values).toEqual(['T 7 0', 'T2 0 60']);
  });

  it('the element count is computed without 32-bit wrap-around', () => {
    const r = run(`On Error Resume Next
 ReDim A(1 To 65536, 1 To 65537)
 RaiseEvent Out("a " & Err.Number)
 Err.Clear
 ReDim A(-2147483647 - 1 To 2147483647)
 RaiseEvent Out("b " & Err.Number)
 Err.Clear
 ReDim A(1 To 2, 1 To 2, 1 To 2, 1 To 2, 1 To 2, 1 To 2, 1 To 2, 1 To 2, 1 To 2)
 RaiseEvent Out("c " & Err.Number)
 Err.Clear
 ReDim A(5 To 4)
 RaiseEvent Out("d " & Err.Number)`, 'Dim A() As Byte');
    expect(r.values).toEqual(['a 7', 'b 7', 'c 9', 'd 9']);
  });
});

describe('recursion and the call depth (§7.3, §17)', () => {
  const recurse = `
Function Depth(ByVal N As Long) As Long
  If N = 0 Then
    Depth = 0
  Else
    Depth = 1 + Depth(N - 1)
  End If
End Function`;

  it('fails with error 28 exactly beyond the call depth, catchable in the caller', () => {
    // Main is frame 1; Depth(N) needs N + 1 frames
    expect(run('RaiseEvent Out(CStr(Depth(62)))', '', recurse).values).toEqual(['62']);
    const r = run('RaiseEvent Out(CStr(Depth(63)))', '', recurse);
    expect([r.status, r.error]).toEqual(['failed', 28]);
    const handled = run('On Error Resume Next\n RaiseEvent Out(CStr(Depth(500)))\n RaiseEvent Out("after " & Err.Number)', '', recurse);
    expect(handled.values).toEqual(['after 28']);
    expect(run('RaiseEvent Out(CStr(Depth(126)))', '', recurse, { limits: { maxCallDepth: 128 } }).values).toEqual(['126']);
  });

  it('deep script recursion with deep expressions does not overflow the native stack', () => {
    const nested = (n: number): string => (n === 0 ? 'Deep(N - 1)' : `(1 + ${nested(n - 1)})`);
    const source = `
Function Deep(ByVal N As Long) As Long
  If N <= 0 Then
    Deep = 0
  Else
    Deep = ${nested(14)} - 14
  End If
End Function`;
    const r = run('RaiseEvent Out(CStr(Deep(126)))', '', source, { limits: { maxCallDepth: 128 } });
    expect(r.diagnostics).toEqual([]);
    expect([r.status, r.values]).toEqual(['completed', ['0']]);
  });

  it('a handler of every frame catches errors raised below it, innermost first', () => {
    const r = run('RaiseEvent Out(CStr(Outer()))', '', `
Function Outer() As Long
  On Error GoTo Failed
  Outer = Inner(3)
  Exit Function
Failed:
  Outer = -Err.Number
End Function
Function Inner(ByVal N As Long) As Long
  If N = 0 Then Err.Raise 30000, "src", "deep"
  Inner = Inner(N - 1)
End Function`);
    expect(r.values).toEqual(['-30000']);
  });
});

describe('work units (§9.3, §17)', () => {
  it('an infinite loop at one logical time fails with 1050, which On Error does not catch', () => {
    const r = run('On Error Resume Next\n Do\n Loop\n RaiseEvent Out("never")');
    expect([r.status, r.error, r.values]).toEqual(['failed', 1050, []]);
    const sleeps = run('On Error Resume Next\n Do\n Sleep 0\n Loop');
    expect([sleeps.status, sleeps.error]).toEqual(['failed', 1050]);
  });

  it('the per-time budget resets when time advances', () => {
    const r = run('Dim I As Long\n For I = 1 To 30\n Sleep 1\n Next\n RaiseEvent Out("done")', '', '', { limits: { maxStatementsPerTime: 10 } });
    expect(r.values).toEqual(['done']);
    const tight = run('Dim I As Long\n For I = 1 To 30\n N = N + 1\n Next', 'Dim N As Long', '', { limits: { maxStatementsPerTime: 10 } });
    expect([tight.status, tight.error]).toEqual(['failed', 1050]);
  });

  it('bulk operations count ⌊n / 1,024⌋ units', () => {
    // each concatenation of 10,240 scalars costs 10 units plus 1 for the statement
    const body = 'Dim I As Long\n S = Space$(10239)\n For I = 1 To 5\n T = S & "x"\n Next';
    expect(run(body, 'Dim S As String\nDim T As String', '', { limits: { maxStatementsPerTime: 200 } }).status).toBe('completed');
    expect(run(body, 'Dim S As String\nDim T As String', '', { limits: { maxStatementsPerTime: 60 } }).error).toBe(1050);
  });

  it('results never depend on the per-advance budget (partial advance)', () => {
    const source = program(`Dim I As Long
 For I = 1 To 50
  If I Mod 7 = 0 Then Sleep 3
  N = N + I * CLng(Rnd * 100)
  RaiseEvent Out(CStr(N))
 Next`, 'Dim N As Long');
    const reference = evaluate(source, { seed: 9 }).out;
    expect(reference.length).toBe(50);
    for (const budget of [1, 2, 3, 7, 64]) expect(evaluate(source, { seed: 9, advanceBudget: budget }).out, `budget ${budget}`).toEqual(reference);
  });
});

describe('Parallel (§9.4)', () => {
  it('branches start in source order and interleave deterministically; Parallel Any cancels losers without an error', () => {
    const r = run(`Parallel Any
 Branch
  RaiseEvent Out("a1")
  Sleep 10
  RaiseEvent Out("a2")
  A = 1
 Branch
  RaiseEvent Out("b1")
  B = 1
  Sleep 20
  RaiseEvent Out("b2")
 End Parallel
 RaiseEvent Out("A=" & A & " B=" & B & " Err=" & Err.Number)`, 'Dim A As Long\nDim B As Long');
    expect(r.values).toEqual(['a1', 'b1', 'a2', 'A=1 B=1 Err=0']);
    expect(r.errors).toEqual([]);
  });

  it('the first failing branch in source order is raised; the others are reported (unhandled) before it', () => {
    const r = run(`On Error GoTo Caught
 Parallel
 Branch
  Sleep 5
  Err.Raise 21000
 Branch
  Sleep 5
  Err.Raise 22000
 Branch
  Sleep 50
  RaiseEvent Out("never")
 End Parallel
 Exit Sub
Caught:
 RaiseEvent Out("caught " & Err.Number)`);
    expect(r.status).toBe('completed');
    expect(r.values).toEqual(['caught 21000']);
    // the discarded error of the second branch is reported first; the raised one once, where On Error catches it
    expect(r.raw.errors.map((e) => [e.number, e.handled])).toEqual([[22000, false], [21000, true]]);
  });

  it('aliased ByRef writes in two branches fail with 1032 before any branch runs', () => {
    const r = run('Split X, X', 'Dim X As Long', `
Sub Split(A As Long, B As Long)
  Parallel
  Branch
   RaiseEvent Out("a")
   A = 1
  Branch
   B = 2
  End Parallel
End Sub`);
    expect([r.status, r.error, r.values]).toEqual(['failed', 1032, []]);
  });

  it('one generator is shared in the interleaving order', () => {
    const body = `Parallel
 Branch
  A = CLng(Rnd * 1000)
  Sleep 1
  C = CLng(Rnd * 1000)
 Branch
  B = CLng(Rnd * 1000)
 End Parallel
 RaiseEvent Out(A & " " & B & " " & C)`;
    const sequential = run('A = CLng(Rnd * 1000)\n B = CLng(Rnd * 1000)\n C = CLng(Rnd * 1000)\n RaiseEvent Out(A & " " & B & " " & C)',
      'Dim A As Long\nDim B As Long\nDim C As Long', '', { seed: 77 });
    expect(run(body, 'Dim A As Long\nDim B As Long\nDim C As Long', '', { seed: 77 }).values).toEqual(sequential.values);
  });
});

describe('the script host (§9.3, §9.5, §10)', () => {
  const calc = () => {
    let count = ScriptValue.long(0);
    return new ScriptHostObject(iface(CALC_JSON)).property('Count', () => count, (v) => (count = v));
  };

  it('a queue of 64 events drops the rest with script-event-dropped, in delivery order', () => {
    const rig = new Rig();
    try {
      const target = calc().method('Add', (c) => c.complete(ScriptValue.long(0)));
      const instance = rig.create(`Dim WithEvents C As Calc
Event Got(ByVal N As Long)
Public Sub Main()
  Set C = HostObject("calc")
  Sleep 100
  Dim I As Long
  Dim N As Long
  For I = 1 To 70
    Wait For C.Rang(N)
    RaiseEvent Got(N)
    If I = 64 Then Exit For
  Next
End Sub`, new ScriptBindings().bindHostObject('calc', target));
      rig.run(instance);
      rig.advance(10);
      for (let i = 1; i <= 70; i++) target.raiseEvent('Rang', [ScriptValue.long(i)]);
      rig.advance(200);
      expect(rig.of('script-event-queued').length).toBe(64);
      expect(rig.of('script-event-dropped').map((e) => e.arguments![0]!.longValue)).toEqual([65, 66, 67, 68, 69, 70]);
      expect(rig.raised.map((s) => s.split(' ')[1])).toEqual(Array.from({ length: 64 }, (_, i) => String(i + 1)));
    } finally {
      rig.dispose();
    }
  });

  it('a debugger breakpoint freezes the logical clock and every agent', () => {
    const rig = new Rig();
    try {
      const agent = rig.agent('a');
      const instance = rig.create(`Dim A As Character
Event Mark(ByVal S As String)
Public Sub Main()
  Set A = HostCharacter("a")
  Sleep 100
  RaiseEvent Mark("before")
  A.Play "Greet"
  RaiseEvent Mark("after")
End Sub`, new ScriptBindings().bindCharacter('a', agent));
      instance.setBreakpoints([statementId(instance, 'RaiseEvent Mark("before")')]);
      rig.run(instance);
      const first = rig.advance(1000);
      expect([first.reachedTarget, first.processedTime, rig.host.isSuspended]).toEqual([false, 100, true]);
      const frozen = rig.advance(5000);
      expect([frozen.reachedTarget, frozen.processedTime, frozen.trace.length, rig.clock.nowMs]).toEqual([false, 100, 0, 100]);
      expect(rig.of('script-paused').map((e) => e.reason)).toEqual(['breakpoint']);
      instance.stepOver();
      const stepped = rig.advance(5000);
      expect([stepped.reachedTarget, stepped.processedTime]).toEqual([false, 100]);
      expect(rig.raised).toEqual(['Mark before @100']);
      instance.stepOver(); // over the request: suspends again after it completes (300 ms of Greet)
      rig.advance(5000);
      expect(rig.host.processedTime).toBe(400);
      instance.resume();
      const done = rig.advance(5000);
      expect(done.reachedTarget).toBe(true);
      expect(rig.raised).toEqual(['Mark before @100', 'Mark after @400']);
    } finally {
      rig.dispose();
    }
  });

  it('a host method that disposes its instance cancels the execution; disposing the script host ends the advance', () => {
    const rig = new Rig();
    try {
      let instanceRef: { dispose(): void } | null = null;
      const target = calc().method('Add', () => instanceRef!.dispose());
      const instance = rig.create(`Dim C As Calc
Event Mark(ByVal S As String)
Public Sub Main()
  Set C = HostObject("calc")
  RaiseEvent Mark("x" & C.Add(1, 2))
  RaiseEvent Mark("never")
End Sub`, new ScriptBindings().bindHostObject('calc', target));
      instanceRef = instance;
      const execution = rig.run(instance);
      rig.advance(10);
      expect(execution.state).toBe('cancelled');
      expect(instance.isDisposed).toBe(true);
      expect(rig.raised).toEqual([]);
      expect(rig.host.processedTime).toBe(10);
    } finally {
      rig.dispose();
    }

    const second = new Rig();
    try {
      const target = calc().method('Add', () => second.host.dispose());
      const instance = second.create(`Dim C As Calc
Public Sub Main()
  Set C = HostObject("calc")
  Sleep 5
  Dim N As Long
  N = C.Add(1, 2)
  Sleep 100
End Sub`, new ScriptBindings().bindHostObject('calc', target));
      second.run(instance);
      const result = second.host.advance(1000);
      expect([result.reachedTarget, result.processedTime, second.clock.nowMs]).toEqual([false, 5, 5]);
      expect(() => second.host.advance(2000)).toThrow(/disposed/);
    } finally {
      second.agents.dispose();
    }
  });

  it('stale completions of cancelled, completed or disposed host calls are ignored', () => {
    const rig = new Rig();
    try {
      const calls: ScriptHostCall[] = [];
      const target = calc().method('Add', (c) => calls.push(c));
      const instance = rig.create(`Dim C As Calc
Event Mark(ByVal N As Long)
Public Sub Main()
  Set C = HostObject("calc")
  RaiseEvent Mark(C.Add(1, 2))
  RaiseEvent Mark(C.Add(3, 4))
End Sub`, new ScriptBindings().bindHostObject('calc', target));
      const execution = rig.run(instance);
      rig.advance(10);
      calls[0]!.complete(ScriptValue.long(3));
      calls[0]!.complete(ScriptValue.long(99));
      rig.advance(20);
      expect(rig.raised).toEqual(['Mark 3 @10']); // input delivered between advances is stamped with T (10)
      expect(execution.cancel()).toBe(true);
      expect(calls[1]!.isCancelled).toBe(true);
      calls[1]!.complete(ScriptValue.long(7));
      rig.advance(30);
      instance.dispose();
      expect(() => calls[1]!.fail(20001)).not.toThrow();
      target.raiseEvent('Rang', [ScriptValue.long(1)]);
      rig.advance(40);
      expect(rig.raised).toEqual(['Mark 3 @10']);
      expect(rig.of('script-host-result').map((e) => e.call)).toEqual([1]);
      expect(execution.state).toBe('cancelled');
    } finally {
      rig.dispose();
    }
  });

  it('cancellation is not an error: On Error does not see it and Err is not set', () => {
    const rig = new Rig();
    try {
      const instance = rig.create(`Event Mark(ByVal S As String)
Public Sub Main()
  On Error GoTo H
  Sleep 1000
  Exit Sub
H:
  RaiseEvent Mark("handler")
End Sub`);
      const execution = rig.run(instance);
      rig.advance(10);
      expect(execution.cancel()).toBe(true);
      expect(execution.cancel()).toBe(false);
      rig.advance(2000);
      expect([execution.state, execution.error, rig.raised, rig.of('script-error').length]).toEqual(['cancelled', null, [], 0]);
    } finally {
      rig.dispose();
    }
  });
});
