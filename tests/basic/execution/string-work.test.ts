// §17 work units: a call of a string built-in is one bulk operation whose n is the result's length plus the length of every string
// argument (in scalar values), so strings shorter than 1,024 count too. The per-time limit (100,000 units) shows the cost per call.

import { describe, expect, it } from 'vitest';
import type { ScriptEvalResult } from '../../../src/basic/execution/index.js';
import { evalMain, summary } from './support.js';

function loop(setup: string, body: string, count: number): ScriptEvalResult {
  return evalMain(`Dim s As String, t As String, i As Long\n${setup}\nFor i = 1 To ${count}\n    ${body}\nNext`);
}

function isCompleted(r: ScriptEvalResult): boolean {
  return r.refused === undefined && r.status === 'completed';
}

describe('ExecStringWorkTests', () => {
  it('left_1500CharsTo1000_CostsTwoUnits', () => {
    // n = 1,500 + 1,000 = 2,500: 2 units; with the For header and the assignment 4 units per iteration
    const fits = loop('s = String$(1500, "x")', 't = Left$(s, 1000)', 24_000);
    expect(isCompleted(fits), summary(fits)).toBe(true);
    const fails = loop('s = String$(1500, "x")', 't = Left$(s, 1000)', 26_000);
    expect(fails.status).toBe('failed');
    expect(fails.error?.number).toBe(1050);
  });

  it('replace_1000Chars_CostsOneUnit', () => {
    // n = 1,000 + 1 + 1 + 1,000 = 2,002: 1 unit; 3 units per iteration
    const fits = loop('s = String$(1000, "a")', 't = Replace(s, "a", "b")', 32_000);
    expect(isCompleted(fits), summary(fits)).toBe(true);
    const fails = loop('s = String$(1000, "a")', 't = Replace(s, "a", "b")', 34_000);
    expect(fails.status).toBe('failed');
    expect(fails.error?.number).toBe(1050);
  });

  it('shortStrings_Totalling_Under1024_CostNothing', () => {
    // n = 500 + 500 = 1,000: 0 units; 2 units per iteration (For header, assignment), so 45,000 iterations fit
    const fits = loop('s = String$(500, "x")', 't = Left$(s, 500)', 45_000);
    expect(isCompleted(fits), summary(fits)).toBe(true);
  });

  it('caseMappingAndReplace_On65536Scalars_Cost128UnitsPerCall', () => {
    // n = 65,536 + 65,536 = 131,072: 128 units; 130 units per iteration, whether the result is a new string, the argument itself
    // (nothing to map) or built by the one-scalar Replace pass
    const E = '\u{1F600}';
    for (const [setup, body] of [
      ['s = String$(65536, "x")', 't = UCase$(s)'],
      ['s = String$(65536, "X")', 't = UCase$(s)'],
      [`s = String$(65536, "${E}")`, 't = LCase$(s)'],
      ['s = String$(65536, "\u{10400}")', 't = LCase$(s)'],
      ['s = String$(65536, "x")', 't = Replace(s, "x", "y")'],
      [`s = String$(65536, "${E}")`, `t = Replace(s, "${E}", "${E}")`],
    ]) {
      const fits = loop(setup, body, 768);
      expect(isCompleted(fits), `${body} ${summary(fits)}`).toBe(true);
      const fails = loop(setup, body, 769);
      expect(fails.error?.number, body).toBe(1050);
    }
  });
});
