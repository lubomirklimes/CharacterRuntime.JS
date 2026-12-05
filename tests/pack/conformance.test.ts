// The CharacterPack conformance suite (Conformance.md §12, §14) through the public API, synchronously and asynchronously, without the
// pack bridge: fixtures that need the CharacterScript checker run with a stand-in that fails them if the pack asks it to check a script,
// and the `pack-script-resources` fixtures (§14.5), which run through the bridge, fail with the same runner error. The complete run with the
// bridge is in tests/script-conformance.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runPackSuite } from '../../tools/conformance/pack.js';
import { conformancePath } from '../helpers/inputs.js';

const readFile = (path: string) => new Uint8Array(readFileSync(join(conformancePath(''), path)));

/** The fixtures that need the pack bridge (a CharacterScript checker, or §14.5 script loading): every other fixture passes without it. */
const CHECKER_DEPENDENT = [
  'P05-basic-content', 'P05-basic-content-newer-checker', 'P05-basic-deep', 'P05-checks-content', 'P05-checks-deep', 'P05-host-interfaces-not-supplied',
  'P05-host-interfaces-supplied', 'P05-host-requirements-content-level', 'P05-host-requirements-extra', 'P05-host-requirements-incomplete',
  // P07: pack-script-resources (§14.5) and two pack-validate fixtures at the deep level
  'P07-localized-default-preferences', 'P07-localized-host-cs', 'P07-localized-host-cs-en', 'P07-localized-host-de', 'P07-localized-host-en',
  'P07-localized-regional', 'P07-neutral-default-preferences', 'P07-neutral-host-cs', 'P07-neutral-host-de-cs-cz', 'P07-no-neutral-default-preferences',
  'P07-no-neutral-host-en', 'P07-validate-deep', 'P07-validate-deep-no-neutral',
];

describe('the CharacterPack conformance suite', () => {
  for (const mode of ['sync', 'async'] as const)
    it(`passes every fixture that needs no pack bridge (${mode})`, async () => {
      const result = await runPackSuite(readFile, { mode });
      expect(result.fixtures).toHaveLength(272);
      expect(result.expectedSuiteSha256).toBe('fbe20260e3599d9030d6d2d4cd5ae4da1ad0ea688b562350cafe4be90dfe4079');
      expect(result.expectedSuiteSha256).toBe(result.manifestSuiteSha256);
      const failed = result.fixtures.filter((f) => !f.pass).map((f) => `${f.id}: ${f.difference} ${f.exception ?? ''}`);
      expect(failed.filter((f) => !CHECKER_DEPENDENT.some((id) => f.startsWith(id + ':')))).toEqual([]);
      expect([...result.checkerDependent]).toEqual(CHECKER_DEPENDENT);
      for (const f of result.fixtures.filter((x) => x.needsScriptChecker)) expect(f.actual).toEqual({ runnerError: 'script-checker' });
      expect(result.passed).toBe(272 - CHECKER_DEPENDENT.length);
    }, 120_000);
});
