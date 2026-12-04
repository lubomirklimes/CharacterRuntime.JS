// Statements on strings near the 65,536-scalar limit, repeated until the per-time work limit (error 1050) ends the advance. Each such
// advance once took from seconds to minutes (lengths recounted on every write and comparison, scalar walks deoptimizing on every
// call); the bound is generous for slow CI machines, the expected time is well under a second.

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { evaluate, summary } from './support.js';

const BOUND_MS = 10_000;
const EMOJI = '\u{1F600}';

function timed(body: string): { result: ScriptEvalResult; ms: number } {
  const t = performance.now();
  const result = evaluate(body);
  return { result, ms: performance.now() - t };
}

/** `Main` runs `setup`, waits one tick, then repeats `statement` until the per-time limit ends the execution. */
function untilLimit(setup: string, statement: string, declarations = ''): void {
  const { result, ms } = timed(`Public Sub Main()\n${setup}\n    Sleep 1\n    Do\n        ${statement}\n    Loop\nEnd Sub\n${declarations}`);
  expect(result.status, summary(result)).toBe('failed');
  expect(result.error?.number).toBe(1050);
  expect(ms).toBeLessThan(BOUND_MS);
}

const VARIABLES = '    Dim S As String, T As String, B As Boolean, N As Long';
const LONG_EMOJI = `${VARIABLES}\n    S = String$(65536, "${EMOJI}")`;
const MIXED = `${VARIABLES}\n    S = String$(32768, "x") & String$(32768, "${EMOJI}")`;

describe('LongStringPerformanceTests', () => {
  it('byValStringCall_On65536Emoji', () => {
    untilLimit(LONG_EMOJI, 'F S', 'Sub F(ByVal X As String)\nEnd Sub\n');
  });

  it('concatenation_On65535Emoji', () => {
    untilLimit(`${VARIABLES}\n    S = String$(65535, "${EMOJI}")`, 'T = S & "y"');
  });

  it('comparison_OfEqual65536EmojiStrings', () => {
    untilLimit(`${LONG_EMOJI}\n    T = String$(65536, "${EMOJI}")`, 'B = S = T');
    untilLimit(`${LONG_EMOJI}\n    T = S`, 'B = S < T');
  });

  it('comparison_DifferingInTheLastScalar', () => {
    untilLimit(`${MIXED}\n    T = Left$(S, 65535) & "z"`, 'B = S < T');
  });

  it('positions_On65536Emoji_AndMixedStrings', () => {
    untilLimit(`${VARIABLES}\n    S = String$(65535, "${EMOJI}") & "y"`, 'N = InStr(S, "y")');
    untilLimit(LONG_EMOJI, 'T = Mid$(S, 65536, 1)');
    untilLimit(MIXED, 'T = Mid$(S, 32769, 1)');
    untilLimit(MIXED, 'N = InStrRev(S, "x", 40000)');
  });

  // Each call is a bulk operation of 131,072 scalars (128 work units), so about 770 calls run before error 1050; each call once built
  // an array of code points (UCase$/LCase$) or of 131,073 small strings (Replace).
  it('caseMapping_On65536Scalars', () => {
    untilLimit(`${VARIABLES}\n    S = String$(65536, "x")`, 'T = UCase$(S)');
    untilLimit(`${VARIABLES}\n    S = String$(65536, "x")`, 'T = LCase$(S)');
    untilLimit(`${VARIABLES}\n    S = String$(65536, "α")`, 'T = UCase$(S)');
    untilLimit(`${VARIABLES}\n    S = String$(65536, "Ж")`, 'T = LCase$(S)');
    untilLimit(LONG_EMOJI, 'T = UCase$(S)');
    untilLimit(MIXED, 'T = UCase$(S)');
    untilLimit(`${VARIABLES}\n    S = String$(65536, "\u{10400}")`, 'T = LCase$(S)');
  });

  it('replace_On65536Scalars', () => {
    untilLimit(`${VARIABLES}\n    S = String$(65536, "x")`, 'T = Replace(S, "x", "y")');
    untilLimit(`${VARIABLES}\n    S = String$(65536, "x")`, 'T = Replace(S, "q", "y")');
    untilLimit(`${VARIABLES}\n    S = String$(32768, "x")`, 'T = Replace(S, "x", "xy")');
    untilLimit(LONG_EMOJI, `T = Replace(S, "${EMOJI}", "x")`);
    untilLimit(MIXED, `T = Replace(S, "x", "${EMOJI}", 2)`);
    untilLimit(MIXED, 'T = Replace(S, "x", "y", 1, 30000)');
  });

  it('buildingA65536EmojiString_ByConcatenation', () => {
    const { result, ms } = timed(`Event Out(ByVal S As String)
Public Sub Main()
    Dim S As String, I As Long
    For I = 1 To 65536
        S = S & "${EMOJI}"
        If I Mod 256 = 0 Then Sleep 1
    Next
    RaiseEvent Out(CStr(Len(S)) & " " & CStr(InStr(S, "${EMOJI}${EMOJI}")))
End Sub
`);
    expect(result.status, summary(result)).toBe('completed');
    expect(result.raised.map((r) => r.arguments[0]!.stringValue)).toEqual(['65536 1']);
    expect(ms).toBeLessThan(BOUND_MS);
  });
});
