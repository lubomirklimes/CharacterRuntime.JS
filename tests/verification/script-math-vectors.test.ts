// The math vectors of Conformance.md §12.5 end to end through the language: every vector of vectors/MathVectors.json is evaluated by a
// CharacterScript program on the headless evaluator (an entry with Double parameters, the built-in or `^`, the result raised to the
// host), so parsing, binding, argument conversion, the interpreter and the value system all take part. A vector whose argument the
// language refuses must fail with error 5 or 6 (CharacterScript.md §6.4, §11.4).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ScriptEvalRunner, ScriptValue } from '../../src/basic/index.js';
import { doubleFromBits, toTyped } from '../../tools/conformance/typed-values.js';
import { conformancePath } from '../helpers/inputs.js';

const file = JSON.parse(readFileSync(conformancePath('vectors/MathVectors.json'), 'utf8')) as { format: string; functions: Record<string, string[]> };
const expression: Record<string, string> = { sin: 'Sin(X)', cos: 'Cos(X)', tan: 'Tan(X)', atan: 'Atn(X)', log: 'Log(X)', exp: 'Exp(X)', pow: 'X ^ Y' };
const script = (expr: string) =>
  `Version 1.0\nEvent Out(ByVal V As Double)\nPublic Sub Main(ByVal X As Double, ByVal Y As Double)\n    RaiseEvent Out(${expr})\nEnd Sub\n`;

describe('MathVectors.json through CharacterScript (CF §12.5)', () => {
  let total = 0;

  it.each(Object.keys(expression))('%s', (name) => {
    expect(file.format).toBe('characterscript-math-vectors/1');
    const vectors = file.functions[name]!;
    const source = script(expression[name]!);
    let matched = 0, refused = 0;
    const mismatches: string[] = [];
    for (const line of vectors) {
      const parts = line.split(' ');
      const x = doubleFromBits(parts[0]!), y = name === 'pow' ? doubleFromBits(parts[1]!) : 0;
      const expected = parts[parts.length - 1]!;
      const dx = ScriptValue.double(x), dy = ScriptValue.double(y);
      if (!dx || !dy) {
        refused++; // a non-finite input is not a script value
        continue;
      }
      const r = ScriptEvalRunner.run(source, { positional: [dx, dy] });
      if (r.status === 'completed') {
        const got = toTyped(r.raised[0]!.arguments[0]!) as [string, string];
        if (got[1] === expected) matched++;
        else mismatches.push(`${line} got ${got[1]}`);
      } else {
        // the language raises 5 or 6 where fdlibm would return a non-finite value or the argument is outside the domain
        expect([r.status, [5, 6].includes(r.error?.number ?? 0)], line).toEqual(['failed', true]);
        if (r.error!.number === 6) expect(Number.isFinite(doubleFromBits(expected)), line).toBe(false);
        refused++;
      }
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
    expect(matched + refused).toBe(vectors.length);
    expect(matched).toBeGreaterThan(vectors.length / 2);
    total += vectors.length;
    console.log(`MathVectors ${name}: ${vectors.length} vectors, ${matched} bit-exact through the language, ${refused} refused (error 5/6 or non-finite input)`);
  });

  it('covers all 5,533 vectors', () => {
    expect(total).toBe(5533);
  });
});
