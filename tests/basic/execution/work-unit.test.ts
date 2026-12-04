// Decision N.1–N.3: statement limits count work units; the per-time limit fails one execution; the advance budget only stops the
// advance, which the next one continues exactly.

import { describe, expect, it } from 'vitest';
import { ScriptStatementBudget, type ScriptEvalResult, type ScriptExecutionStatus } from '../../../src/basic/execution/index.js';
import { evalMain, evaluate, instance, outEvent, summary, TestHost, text } from './support.js';

// Unbounded work would take hours; 30 s keeps the check robust under parallel test load.
function prompt(watch: number): void {
  expect(performance.now() - watch).toBeLessThan(30_000);
}

function isCompleted(r: ScriptEvalResult): boolean {
  return r.refused === undefined && r.status === 'completed';
}

const sleepLoop = outEvent + `
Public Sub Main()
    Dim i As Long, k As Long
    For i = 1 To 600000
        Sleep 1
        k = k + 1
        If i Mod 100000 = 0 Then RaiseEvent Out(CStr(i) & " " & CStr(k))
    Next
End Sub
`;

function runSleepLoop(step: number): { out: string[]; status: ScriptExecutionStatus; calls: number } {
  const host = new TestHost();
  const times: string[] = [];
  host.onRaise = (_event, args) => { times.push(String(Math.trunc(host.now)) + ': ' + text(args[0])); };
  const inst = instance(sleepLoop, host);
  const e = inst.run('Main').execution!;
  let calls = 0;
  let t = step;
  for (;;) {
    calls += host.advanceFully(inst, t);
    if (t >= 600000) break;
    t = Math.min(t + step, 600000);
  }
  return { out: times, status: e.status, calls };
}

function trace(budget: number | undefined): string[] {
  const source = outEvent + `
Sub Work(ByVal tag As String, ByVal count As Long)
    Dim i As Long
    For i = 1 To count
        RaiseEvent Out(tag & CStr(i))
        If i Mod 3 = 0 Then Sleep 1
    Next
End Sub
Public Sub Main()
    Parallel
    Branch
        Work "a", 7
        Parallel
        Branch
            Work "c", 5
        Branch
            Work "d", 4
        End Parallel
    Branch
        Work "b", 9
    End Parallel
    RaiseEvent Out("main")
End Sub
Public Sub Second()
    Work "s", 8
End Sub
`;
  const host = new TestHost();
  const result: string[] = [];
  host.onRaise = (_event, args) => { result.push(String(Math.trunc(host.now)) + ' ' + text(args[0])); };
  const first = instance(source, host);
  const second = instance(source, host);
  if (budget !== undefined) first.budget = new ScriptStatementBudget(budget);
  second.budget = first.budget;
  first.run('Main');
  second.run('Second');
  // a minimal two-instance host: settle passes over the instances until nothing progresses; when the budget stops an instance, the
  // advance returns and the next one continues the same pass at that instance (N.3)
  const order = [first, second];
  let next = 0;
  let passProgressed = false;
  for (let n = 0; n < 1_000_000; n++) {
    first.budget.reset();
    let stopped = false;
    while (!stopped) {
      while (next < order.length) {
        if (order[next].settle()) passProgressed = true;
        if (order[next].isStoppedByBudget) { stopped = true; break; }
        next++;
      }
      if (stopped) break;
      next = 0;
      if (!passProgressed) break;
      passProgressed = false;
    }
    if (stopped) continue;
    const dues = [first.nextSleepDeadline(host.now), second.nextSleepDeadline(host.now)].filter((d): d is number => d !== undefined);
    if (dues.length === 0) break;
    host.now = Math.min(...dues);
  }
  return result;
}

describe('ExecWorkUnitTests', () => {
  it('reDimInLoop_Fails1050Promptly_Uncatchable', () => {
    const watch = performance.now();
    const r = evalMain(`On Error Resume Next
Dim a() As Long, i As Long
For i = 1 To 50000
    ReDim a(999000)
Next
RaiseEvent Out("done")`);
    prompt(watch);
    expect(r.status).toBe('failed');
    expect(r.error!.number).toBe(1050);
    expect(r.raised).toEqual([]);
  });

  it('reDimCount_IsBulkUnits', () => {
    // each ReDim of 999,001 elements scans the old storage (975 units after the first) and allocates the new one (975 units): about
    // 1,953 units per iteration, so 50 iterations fit in 100,000 and 52 do not
    expect(evalMain('Dim a() As Long, i As Long\nFor i = 1 To 50\n    ReDim a(999000)\nNext').status).toBe('completed');
    expect(evalMain('Dim a() As Long, i As Long\nFor i = 1 To 52\n    ReDim a(999000)\nNext').error!.number).toBe(1050);
  });

  it('arrayCopyAndErase_CountUnits', () => {
    const watch = performance.now();
    const r = evalMain(`Dim a() As Long, b() As Long, i As Long
ReDim a(499000)
For i = 1 To 100000
    b = a
    Erase b
Next`);
    prompt(watch);
    expect(r.error!.number).toBe(1050);
  });

  it('longStringOperations_CountUnits', () => {
    const watch = performance.now();
    const r = evalMain(`Dim s As String, t As String, i As Long, n As Long
s = String$(60000, "x")
For i = 1 To 1000000
    t = s & "y"
    n = n + InStr(s, "y")
Next`);
    prompt(watch);
    expect(r.error!.number).toBe(1050);
    // short strings cost nothing extra: 25,000 iterations of 4 units stay below the limit
    const r2 = evalMain(`Dim s As String, t As String, i As Long
s = String$(1000, "x")
For i = 1 To 24000
    t = s & "y"
    t = Left$(t, 1000)
Next`);
    expect(isCompleted(r2), summary(r2)).toBe(true);
  });

  it('recordCopiesAndFrames_CountUnits', () => {
    const watch = performance.now();
    const r = evaluate(outEvent + `Type Big
    A(1 To 200000) As Long
End Type
Dim G As Big
Sub Touch(ByVal x As Long)
    Dim scratch As Big
End Sub
Public Sub Main()
    Dim b As Big, i As Long
    For i = 1 To 100000
        b = G
        Touch i
    Next
End Sub
`);
    prompt(watch);
    expect(r.error!.number).toBe(1050);
  });

  it('perTimeLimit_FailsOnlyThatExecution', () => {
    const host = new TestHost();
    const inst = instance(outEvent + `
Public Sub Spin()
    Do
    Loop
End Sub
Public Sub Tick()
    Dim i As Long
    For i = 1 To 3
        Sleep 1
        RaiseEvent Out("tick " & CStr(i))
    Next
End Sub
`, host);
    const tick = inst.run('Tick').execution!;
    host.advance(inst, 0);
    const spin = inst.run('Spin').execution;
    expect(spin).toBeUndefined(); // one active execution per instance (§3.3): run Spin in a second instance instead
    const other = instance(outEvent + 'Public Sub Spin()\n    Do\n    Loop\nEnd Sub\n', host);
    const spinning = other.run('Spin').execution!;
    other.budget = inst.budget; // shared, as the script host shares it
    host.advanceFully(other, 0);
    expect(spinning.error!.number).toBe(1050);
    host.advanceFully(inst, 10);
    expect(tick.status).toBe('completed');
    expect(host.out).toEqual(['Out tick 1', 'Out tick 2', 'Out tick 3']);
  });

  it('sleepLoopOver600000ms_OneAdvanceOrSplit_SameOutcome', () => {
    const big = runSleepLoop(600000);
    expect(big.status).toBe('completed');
    // about 4 units per iteration: 2.4 million units need three advances of 1,000,000
    expect(big.calls).toBe(3);
    expect(big.out.length).toBe(6);
    expect(big.out[big.out.length - 1]).toBe('600000: 600000 600000');
    const split = runSleepLoop(997);
    expect(split.status).toBe('completed');
    expect(split.out).toEqual(big.out);
  }, 120_000);

  // Two executions, nested Parallel branches and a handler interleave at every logical time; the trace is the same with any advance
  // budget, however small.
  it.each([1, 2, 7, 13])('tinyAdvanceBudget_SameTrace(%i)', (budget) => {
    const reference = trace(undefined);
    expect(reference.some((s) => s.endsWith(' main'))).toBe(true);
    expect(trace(budget)).toEqual(reference);
  });
});
