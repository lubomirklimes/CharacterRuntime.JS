// The CharacterPack conformance suite (Conformance.md §12, §14) through the public API, synchronously and asynchronously. Fixtures that
// need the CharacterScript checker (the pack bridge) run with a stand-in that fails them if the pack asks it to check a script.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPackSuite } from '../../tools/conformance/pack.js';
import { conformancePath } from '../helpers/inputs.js';

const readFile = (path: string) => new Uint8Array(readFileSync(join(conformancePath(''), path)));

/** The fixtures that need a CharacterScript checker: every other fixture passes without one. */
const CHECKER_DEPENDENT = [
  'P05-basic-content', 'P05-basic-content-newer-checker', 'P05-basic-deep', 'P05-checks-content', 'P05-checks-deep', 'P05-host-interfaces-not-supplied',
  'P05-host-interfaces-supplied', 'P05-host-requirements-content-level', 'P05-host-requirements-extra', 'P05-host-requirements-incomplete',
];

describe('the CharacterPack conformance suite', () => {
  for (const mode of ['sync', 'async'] as const)
    it(`passes every fixture that needs no script checker (${mode})`, async () => {
      const result = await runPackSuite(readFile, { mode });
      expect(result.fixtures).toHaveLength(259);
      expect(result.expectedSuiteSha256).toBe('dd720b4b6e38f531e5e5e5098d75d337c0d7c3d2d91fe4c00488d70c8f30cfd9');
      expect(result.expectedSuiteSha256).toBe(result.manifestSuiteSha256);
      const failed = result.fixtures.filter((f) => !f.pass).map((f) => `${f.id}: ${f.difference} ${f.exception ?? ''}`);
      expect(failed.filter((f) => !CHECKER_DEPENDENT.some((id) => f.startsWith(id + ':')))).toEqual([]);
      expect([...result.checkerDependent]).toEqual(CHECKER_DEPENDENT);
      for (const f of result.fixtures.filter((x) => x.needsScriptChecker)) expect(f.actual).toEqual({ runnerError: 'script-checker' });
      expect(result.passed).toBe(259 - CHECKER_DEPENDENT.length);
    }, 120_000);
});
