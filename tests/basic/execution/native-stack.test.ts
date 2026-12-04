// The interpreter's native stack use must not depend on the script (CharacterScript.md §9.8): the worst legal script — 64 frames, each
// with blocks nested to the limit, a deep expression around the recursive call, string operations, ByRef arguments, `With` and
// `Parallel` — runs to the same result as anywhere else, and error 28 comes only from the frame limit. (Swift runs these on a 512 KiB
// thread; here they run on the normal JavaScript stack and must never throw a RangeError.)

import { describe, expect, it } from 'vitest';
import { CharacterScript } from '../../../src/basic/binding/index.js';
import { ScriptEvalRunner, ScriptInstance, type ScriptEvalResult } from '../../../src/basic/execution/index.js';
import type { ScriptLimits } from '../../../src/basic/syntax/index.js';
import { limits, out, program, summary, TestHost } from './support.js';

function isCompleted(r: ScriptEvalResult): boolean {
  return r.refused === undefined && r.status === 'completed';
}

/** Runs the script; any JavaScript exception (a RangeError of the native stack in particular) fails the test. */
function run(source: string, l?: ScriptLimits): ScriptEvalResult {
  let r: ScriptEvalResult | undefined;
  expect(() => { r = ScriptEvalRunner.run(source, { limits: l }); }).not.toThrow();
  return r!;
}

/**
 * `Function F(n, acc)`: `blocks` nested blocks (If, For, Do, While, With, Select alternating; optionally a Parallel whose first branch
 * holds them), and at the innermost level an expression of nesting depth `depth` around the recursive call `F(n - 1, acc)`; the bottom
 * frame sleeps, so the whole chain suspends and resumes.
 */
function worst(blocks: number, depth: number, parallel: boolean): string {
  let sb = 'Version 1.0\nEvent Out(ByVal S As String)\nType Cell\n    V As Long\nEnd Type\nDim Box As Cell\nDim Cells(1 To 4) As Cell\n';
  sb += 'Function F(ByVal n As Long, acc As String) As Long\n';
  for (let v = 0; v < 32; v++) sb += `    Dim v${v} As Long\n`;
  sb += '    If n = 0 Then\n        Sleep 1\n        acc = acc & "!"\n        F = 0\n        Exit Function\n    End If\n';
  const closers: string[] = [];
  let open = 0;
  if (parallel) {
    sb += '    Parallel\n    Branch\n';
    closers.push('    Branch\n        Sleep 1\n    End Parallel\n');
    open += 2;
  }
  const kinds = ['If', 'For', 'Do', 'While', 'With', 'Select'];
  let b = 0;
  while (open < blocks) {
    switch (kinds[b % kinds.length]) {
      case 'If': sb += 'If n > 0 Then\n'; closers.push('End If\n'); break;
      case 'For': sb += `For v${b} = 1 To 1\n`; closers.push('Next\n'); break;
      case 'Do': sb += `Do While v${b} = 0\nv${b} = 1\n`; closers.push('Loop\n'); break;
      case 'While': sb += `While v${b} = 0\nv${b} = 1\n`; closers.push('Wend\n'); break;
      case 'With': sb += 'With Cells(2)\n.V = .V + 1\n'; closers.push('End With\n'); break;
      default: sb += 'Select Case n Mod 2\nCase 0, 1\n'; closers.push('End Select\n'); break;
    }
    b++;
    open++;
  }
  let expr = 'F(n - 1, acc)';
  // each "(1 + x)" adds a parenthesized and a binary level
  let d = 2;
  while (d + 2 <= depth) { expr = '(1 + ' + expr + ')'; d += 2; }
  sb += 'acc = acc & Left$("xy", 1)\n';
  sb += 'F = Len(acc) * 0 + ' + expr + '\n';
  while (closers.length > 0) sb += closers.pop()!;
  sb += 'End Function\n';
  sb += 'Public Sub Main()\n    Dim s As String\n    Dim r As Long\n    r = F(63 - 1, s)\n    RaiseEvent Out(CStr(r) & " " & CStr(Len(s)))\nEnd Sub\n';
  return sb;
}

/** Parses and statically validates `source` with `l`: true when accepted. */
function accepted(source: string, l?: ScriptLimits): boolean {
  const parsed = CharacterScript.parse(source, l);
  if (!parsed.success || parsed.tree === undefined) return false;
  return !CharacterScript.validate(parsed.tree).some((d) => d.isError);
}

/** The deepest nesting and expression depth that the parser and binder accept (the static limits of §17). */
function worstAccepted(parallel: boolean): string {
  for (let blocks = 31; blocks > 0; blocks--) {
    for (let depth = 32; depth > 2; depth -= 2) {
      const source = worst(blocks, depth, parallel);
      if (accepted(source)) return source;
    }
  }
  throw new Error('No variant is accepted.');
}

function expected(source: string): number {
  // every frame adds (depth/2 - 1) ones; F(0) = 0
  const line = source.split('\n').find((l) => l.startsWith('F = Len(acc)'))!;
  return 62 * (line.split('(1 + ').length - 1);
}

/** The largest k in 1 … max for which `make(k)` is accepted with `l` (acceptance is monotonic in k); 0 when none is. */
function deepestAccepted(make: (k: number) => string, l: ScriptLimits | undefined, max: number): number {
  for (let k = max; k > 0; k--) if (accepted(make(k), l)) return k;
  return 0;
}

describe('ExecNativeStackTests', () => {
  it.each([false, true])('worstLegalRecursion_CompletesOn512KiBStack(parallel: %s)', (parallel) => {
    const source = worstAccepted(parallel);
    const r = run(source);
    expect(isCompleted(r), summary(r)).toBe(true);
    // 62 recursive frames each append "x", the bottom appends "!"
    expect(out(r)).toEqual([`${expected(source)} 63`]);
    expect(r.errors).toEqual([]);
  });

  it('frameLimit_StillError28_OnSmallStack', () => {
    const source = worst(8, 16, false).replace('r = F(63 - 1, s)', 'r = F(63, s)');
    const r = run(source);
    expect(r.status).toBe('failed');
    expect(r.error?.number).toBe(28);
  });

  it('raisedCallDepthLimit_UsesHeapNotNativeStack', () => {
    // a host may raise the call depth to 128 frames (twice the default)
    const source = worst(12, 20, false).replace('r = F(63 - 1, s)', 'r = F(126, s)');
    const r = run(source, limits({ maxCallDepth: 128 }));
    expect(isCompleted(r), summary(r)).toBe(true);
  });

  it('maxCallDepth_ErrorUnwindingAndCancellation_OnSmallStack', () => {
    // the deepest call chain a host may allow (128 frames, deep blocks around each), each with an error handler; the bottom raises, every
    // frame handles and re-raises, so the error unwinds through every frame on the heap
    const source = `Version 1.0
Event Out(ByVal S As String)
Dim Count As Long
Function F(ByVal n As Long) As Long
    On Error GoTo H
    If n = 0 Then Err.Raise 20001
    F = F(n - 1) + 1
    Exit Function
H:
    Count = Count + 1
    Err.Raise Err.Number
End Function
Public Sub Main()
    On Error Resume Next
    Dim r As Long
    r = F(126)
    RaiseEvent Out(CStr(Err.Number) & " " & CStr(Count))
End Sub`;
    const r = run(source, limits({ maxCallDepth: 128 }));
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['20001 127']);

    // cancellation of an execution suspended 128 frames deep releases every frame without native recursion
    const host = new TestHost();
    const bound = program(`Function G(ByVal n As Long) As Long
    Dim Pad(1 To 4) As String
    Pad(1) = "abc"
    If n = 0 Then
        Sleep 1000
    Else
        G = G(n - 1)
    End If
End Function
Public Sub Main()
    Dim r As Long
    r = G(126)
End Sub`);
    const instance = ScriptInstance.create(bound, host, 0, limits({ maxCallDepth: 128 })).instance!;
    const execution = instance.run('Main').execution!;
    host.advance(instance, 0);
    expect(execution.status).toBe('running');
    expect(instance.account.cells).toBeGreaterThan(127 * 4);
    expect(execution.cancel()).toBe(true);
    expect(execution.status).toBe('cancelled');
    expect(instance.account.cells).toBe(0);
    expect(instance.account.stringData).toBe(0);
  });

  it('throughput_StatementsAndCallsPerSecond', () => {
    const source = `Version 1.0
Function Twice(ByVal x As Long) As Long
    Twice = x * 2
End Function
Public Sub Main()
    Dim i As Long, s As Double, k As Long
    For i = 1 To 200000
        s = s + Sqr(i) * 0.5
        k = (k + Twice(i)) Mod 1000
        If i Mod 10000 = 0 Then Sleep 1
    Next i
End Sub`;
    ScriptEvalRunner.run(source); // warm-up
    const t0 = performance.now();
    const r = ScriptEvalRunner.run(source);
    const seconds = (performance.now() - t0) / 1000;
    expect(r.status).toBe('completed');
    // per iteration: For, 2 assignments, If, and the function's assignment
    console.log(`[throughput] ${(200_000 * 5) / seconds / 1e6} M statements/s, ${200_000 / seconds / 1e6} M calls/s`);
  }, 60_000);

  // Simple statements and procedure calls separately: a loop of assignments, and a loop calling a one-statement function.
  it('throughput_SimpleStatementsAndCalls', () => {
    const statements = `Version 1.0
Public Sub Main()
    Dim i As Long, k As Long, s As Double
    For i = 1 To 300000
        k = k + 1
        s = s + 0.5
        If i Mod 10000 = 0 Then Sleep 1
    Next i
End Sub`;
    const calls = `Version 1.0
Function Inc(ByVal x As Long) As Long
    Inc = x + 1
End Function
Public Sub Main()
    Dim i As Long, k As Long
    For i = 1 To 300000
        k = Inc(k)
        If i Mod 10000 = 0 Then Sleep 1
    Next i
End Sub`;
    const seconds = (source: string): number => {
      ScriptEvalRunner.run(source);
      const t0 = performance.now();
      const r = ScriptEvalRunner.run(source);
      const s = (performance.now() - t0) / 1000;
      expect(r.status).toBe('completed');
      return s;
    };
    const a = seconds(statements);
    const b = seconds(calls);
    // per iteration: For, 2 assignments, If (4 statements); with calls: For, assignment, If, the function's assignment
    console.log(`[throughput] simple: ${(300_000 * 4) / a / 1e6} M statements/s; calls: ${300_000 / b / 1e6} M calls/s (${(300_000 * 4) / b / 1e6} M statements/s)`);
  }, 60_000);
});

// JavaScript-specific: the deepest legal scripts at the highest limits a host may set run without any JavaScript exception.
describe('NativeStack (JavaScript)', () => {
  const maxLimits = limits({ maxCallDepth: 128, maxExpressionDepth: 64, maxExpressionNodes: 512 });

  it.each([
    [128, 'completed'],
    [129, 'error 28'],
  ])('recursion to call depth %i at maxCallDepth 128: %s', (depth) => {
    // Main is frame 1; R(n) adds n + 1 frames: R(depth - 2) reaches `depth` frames
    const source = `Version 1.0
Event Out(ByVal S As String)
Dim Deepest As Long
Function R(ByVal n As Long, ByVal level As Long) As Long
    Dim Pad(1 To 3) As String
    Pad(2) = "p"
    If level > Deepest Then Deepest = level
    If n = 0 Then
        Sleep 1
        R = 0
    Else
        R = 1 + R(n - 1, level + 1)
    End If
End Function
Public Sub Main()
    On Error Resume Next
    Dim x As Long
    x = R(${depth - 2}, 2)
    RaiseEvent Out(CStr(Err.Number) & " " & CStr(x) & " " & CStr(Deepest))
End Sub`;
    const r = run(source, limits({ maxCallDepth: 128 }));
    expect(isCompleted(r), summary(r)).toBe(true);
    if (depth <= 128) expect(out(r)).toEqual([`0 ${depth - 2} 128`]);
    else expect(out(r)).toEqual(['28 0 128']);
  });

  it('unhandled error 28 at depth 129 fails the execution without a JavaScript exception', () => {
    const source = 'Version 1.0\nSub R(ByVal n As Long)\n    R n + 1\nEnd Sub\nPublic Sub Main()\n    R 1\nEnd Sub\n';
    const r = run(source, limits({ maxCallDepth: 128 }));
    expect(r.status).toBe('failed');
    expect(r.error?.number).toBe(28);
  });

  /** `X = <expression>` in Main, with a blocking function `B` (it sleeps) and a plain function `P`. */
  function exprScript(expression: string): string {
    return `Version 1.0
Event Out(ByVal S As String)
Function B(ByVal n As Long) As Long
    Sleep 1
    B = n + 1
End Function
Function P(ByVal n As Long) As Long
    P = n + 1
End Function
Public Sub Main()
    Dim X As Long
    X = ${expression}
    RaiseEvent Out(CStr(X))
End Sub
`;
  }

  const shapes: [string, (k: number) => string, (k: number) => number][] = [
    ['parentheses', (k) => '('.repeat(k) + '1' + ')'.repeat(k), () => 1],
    ['unary minus', (k) => '-('.repeat(k) + '1' + ')'.repeat(k), (k) => (k % 2 === 0 ? 1 : -1)],
    ['right-nested binary', (k) => '(1 + '.repeat(k) + '0' + ')'.repeat(k), (k) => k],
    ['left-nested binary', (k) => '('.repeat(k) + '0' + ' + 1)'.repeat(k), (k) => k],
    ['nested plain calls', (k) => 'P('.repeat(k) + '0' + ')'.repeat(k), (k) => k],
    ['nested blocking calls', (k) => 'B('.repeat(k) + '0' + ')'.repeat(k), (k) => k],
    ['blocking calls in binary', (k) => '(1 + B('.repeat(k) + '0' + '))'.repeat(k), (k) => 2 * k],
  ];

  for (const [name, make, value] of shapes) {
    for (const [label, l, minimum] of [['default limits', undefined, 8], ['maximum limits', maxLimits, 16]] as const) {
      it(`deepest accepted expression (${name}, ${label}) evaluates`, () => {
        const k = deepestAccepted((n) => exprScript(make(n)), l, 600);
        expect(k).toBeGreaterThanOrEqual(minimum);
        // the next level is rejected by the parser: k is the static maximum
        expect(accepted(exprScript(make(k + 1)), l)).toBe(false);
        const r = run(exprScript(make(k)), l);
        expect(isCompleted(r), summary(r)).toBe(true);
        expect(out(r)).toEqual([String(value(k))]);
      });
    }
  }

  it('widest accepted balanced expression (node limit) of blocking calls evaluates at maximum limits', () => {
    const balanced = (n: number): string => {
      if (n === 1) return 'B(0)';
      const h = Math.floor(n / 2);
      return '(' + balanced(h) + ' + ' + balanced(n - h) + ')';
    };
    const n = deepestAccepted((k) => exprScript(balanced(k)), maxLimits, 600);
    expect(n).toBeGreaterThanOrEqual(64);
    expect(accepted(exprScript(balanced(n + 1)), maxLimits)).toBe(false);
    const r = run(exprScript(balanced(n)), maxLimits);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual([String(n)]);
  });

  it('deepest blocking expression in each of 127 recursive frames at maximum limits', () => {
    // every frame evaluates a maximal expression around its recursive (blocking) call
    const make = (k: number): string => `Version 1.0
Event Out(ByVal S As String)
Function F(ByVal n As Long) As Long
    If n = 0 Then
        Sleep 1
        F = 0
        Exit Function
    End If
    F = ${'(1 + '.repeat(k)}F(n - 1)${')'.repeat(k)}
End Function
Public Sub Main()
    RaiseEvent Out(CStr(F(126)))
End Sub
`;
    const k = deepestAccepted(make, maxLimits, 300);
    expect(k).toBeGreaterThanOrEqual(16);
    const r = run(make(k), maxLimits);
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual([String(126 * k)]);
  });

  it('ByRef chain through 120 procedure levels', () => {
    // each level increments the ByRef variable, array element, record field and string it was passed and passes them on; the bottom
    // sleeps, so the chain suspends and resumes with every reference intact
    const source = `Version 1.0
Event Out(ByVal S As String)
Type Cell
    V As Long
End Type
Dim Box As Cell
Dim Arr(1 To 3) As Long
Sub P(x As Long, e As Long, f As Long, s As String, ByVal n As Long)
    x = x + 1
    e = e + 2
    f = f + 3
    s = s & "."
    If n > 1 Then
        P x, e, f, s, n - 1
    Else
        Sleep 1
    End If
    x = x + 1
End Sub
Public Sub Main()
    Dim v As Long, s As String
    P v, Arr(2), Box.V, s, 120
    RaiseEvent Out(CStr(v) & " " & CStr(Arr(2)) & " " & CStr(Box.V) & " " & CStr(Len(s)))
End Sub
`;
    const r = run(source, limits({ maxCallDepth: 128 }));
    expect(isCompleted(r), summary(r)).toBe(true);
    expect(out(r)).toEqual(['240 240 360 120']);
    expect(r.errors).toEqual([]);
  });

  it('ByRef chain of 120 levels with the instance API: cancellation while suspended releases everything', () => {
    const host = new TestHost();
    const bound = program(`Dim Total As Long
Sub P(x As Long, ByVal n As Long)
    Dim Pad(1 To 2) As String
    Pad(1) = "ab"
    x = x + 1
    If n > 1 Then P x, n - 1 Else Sleep 1000
End Sub
Public Sub Main()
    P Total, 120
End Sub`);
    const instance = ScriptInstance.create(bound, host, 0, limits({ maxCallDepth: 128 })).instance!;
    const execution = instance.run('Main').execution!;
    expect(() => host.advance(instance, 0)).not.toThrow();
    expect(execution.status).toBe('running');
    expect(instance.account.cells).toBeGreaterThan(120 * 3);
    expect(instance.account.stringData).toBe(120 * 2);
    expect(execution.cancel()).toBe(true);
    expect(execution.status).toBe('cancelled');
    expect(instance.account.cells).toBe(1);
    expect(instance.account.stringData).toBe(0);
  });
});
