import { describe, expect, it } from 'vitest';
import { CharacterScript } from '../../../src/basic/binding/index.js';
import { example, exampleNames } from '../syntax/support.js';
import { exampleEnvironment } from './support.js';

/** The approved examples bind without diagnostics in a suitable environment, and without errors when nothing is resolved. */
describe('approved examples (binding)', () => {
  for (const name of exampleNames()) {
    describe(name, () => {
      it('validates without diagnostics in its environment and is executable', () => {
        const tree = CharacterScript.parse(example(name)).tree!;
        expect(CharacterScript.validate(tree, exampleEnvironment()).map(String)).toEqual([]);
        expect(CharacterScript.bind(tree, exampleEnvironment()).program.isExecutable).toBe(true);
      });

      it('validates without errors without an environment (only unchecked-member warnings)', () => {
        const tree = CharacterScript.parse(example(name)).tree!;
        const diagnostics = CharacterScript.validate(tree);
        expect(diagnostics.filter((d) => d.isError).map(String)).toEqual([]);
        for (const d of diagnostics) expect(d.code).toBe('unchecked-member');
      });

      it('binds every executable statement once', () => {
        const tree = CharacterScript.parse(example(name)).tree!;
        const program = CharacterScript.bind(tree, exampleEnvironment()).program;
        const executable = tree.statements
          .filter((s) => s.kind !== 'DimStatement' && s.kind !== 'StaticStatement' && s.kind !== 'ConstStatement')
          .map((s) => s.statementId);
        expect([...program.statementsById.keys()].sort((a, b) => a - b)).toEqual(executable);
      });
    });
  }
});
