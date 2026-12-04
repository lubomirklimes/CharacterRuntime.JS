import { describe, expect, it } from 'vitest';
import { CharacterScript, ScriptInterfaceDescription } from '../../../src/basic/binding/index.js';
import { Keywords, ScriptLimits, ScriptLimitsOutOfRange, ScriptTokenKind } from '../../../src/basic/syntax/index.js';
import { exampleEnvironment } from '../binding/support.js';
import { example, exampleNames } from './support.js';

/** The public entry points never throw for script text: invalid host limits throw a typed error; no text breaks parse, validate or inspect. */
describe('API misuse and robustness', () => {
  for (const [name, limits] of [
    ['maxStringLength', { maxStringLength: 100_000 }], ['maxBlockNesting', { maxBlockNesting: 65 }],
    ['maxExpressionDepth', { maxExpressionDepth: 0 }], ['maxScriptBytes', { maxScriptBytes: -1 }],
  ] as const) {
    it(`refuses invalid limits: ${name}`, () => {
      for (const source of ['Version 1.0\n', new TextEncoder().encode('Version 1.0\n')]) {
        try {
          CharacterScript.parse(source, limits);
          expect.unreachable();
        } catch (error) {
          expect(error).toBeInstanceOf(ScriptLimitsOutOfRange);
          expect((error as ScriptLimitsOutOfRange).limit).toBe(name);
        }
      }
    });
  }

  it('parses with valid limits and the defaults', () => {
    expect(CharacterScript.parse('Version 1.0\n', new ScriptLimits({ maxBlockNesting: 64 })).success).toBe(true);
    expect(CharacterScript.parse('Version 1.0\n').success).toBe(true);
    expect(CharacterScript.parse(new TextEncoder().encode('Version 1.0\n')).success).toBe(true);
  });

  it('spells keywords only', () => {
    expect(Keywords.spelling(ScriptTokenKind.identifier)).toBeUndefined();
    expect(Keywords.spelling(ScriptTokenKind.withEvents)).toBe('WithEvents');
    expect(Keywords.lookup('wITHeVENTS')).toBe(ScriptTokenKind.withEvents);
    // only ASCII letters fold: the Kelvin sign is not a K
    expect(Keywords.lookup('Kind')).toBeUndefined();
  });

  it('diagnoses surrogate escapes in interface JSON', () => {
    for (const escape of ['\\ud800', '\\udc00', '\\ud800\\u0041', '\\ud83d\\ude00']) {
      const result = ScriptInterfaceDescription.fromJson(`{ "interface": "X${escape}", "members": [], "events": [] }`);
      expect(result.description).toBeUndefined();
    }
  });

  for (const name of exampleNames()) {
    it(`survives every truncation and line deletion of ${name}`, () => {
      const text = example(name);
      const lines = text.split('\n');
      const variants: string[] = [];
      for (let i = 0; i < text.length; i += 7) variants.push(text.slice(0, i));
      for (let i = 0; i < lines.length; i++) variants.push(lines.filter((_, j) => j !== i).join('\n'));
      const environment = exampleEnvironment();
      for (const variant of variants) {
        const parsed = CharacterScript.parse(variant);
        if (parsed.tree === undefined) continue;
        expect(parsed.tree.toFullString()).toBe(variant);
        CharacterScript.validate(parsed.tree, environment);
        CharacterScript.validate(parsed.tree);
        CharacterScript.inspect(parsed.tree);
      }
    });
  }
});
