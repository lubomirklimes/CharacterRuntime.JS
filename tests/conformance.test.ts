import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkSuiteGranularity, runSuite } from '../tools/conformance/runner.js';
import { hash, serialize } from '../tools/conformance/canonical.js';
import {
  AUTHORITATIVE, runSuites, scriptSuiteRunner, packScriptChecker, packScriptResourcesRunner, type SuiteOutcome,
} from '../tools/conformance/suites.js';
import { conformancePath } from './helpers/inputs.js';

const read = (path: string) => new Uint8Array(readFileSync(conformancePath(path)));

/** The pack bridge hooks (its CharacterScript checker and its script loading) are both set. */
const packBridge = packScriptChecker !== undefined && packScriptResourcesRunner !== undefined;

/** The fixtures whose failure is not explained by a missing hook of the pack bridge. */
function unexplainedFailures(o: SuiteOutcome): string[] {
  const dependent = new Set(o.fixtures.filter((f) => !f.pass && serialize(f.actual) === '{"runnerError":"script-checker"}').map((f) => f.id));
  return o.failures.filter((f) => !(!packBridge && dependent.has(f.id))).map((f) => `${f.id}: ${f.difference}`);
}

describe('shared conformance suite', () => {
  it('serializes canonical values as Conformance.md §3.2 specifies', () => {
    expect(hash({})).toBe('44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
    expect(hash(null)).toBe('74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b');
    expect(hash([])).toBe('4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
    const value = { b: [1, -2, null, true, false], a: 'x"y\\z\n\u0001é−😀', A: {}, aa: 0 };
    expect(serialize(value)).toBe(String.raw`{"A":{},"a":"x\"y\\z\u000a\u0001é−😀","aa":0,"b":[1,-2,null,true,false]}`);
    expect(hash(value)).toBe('50a61e5aa2cb3571489c8cd8cb0423626044929fe4925d001c5e708569ab0679');
  });

  it('passes every runtime fixture and reproduces the suite and baseline digests of the manifest and the published constants', async () => {
    const result = await runSuite(read);
    const failed = result.fixtures.filter((f) => !f.pass).map((f) => `${f.id}: ${f.difference}`);
    expect(failed).toEqual([]);
    expect(result.fixtures).toHaveLength(AUTHORITATIVE.runtime.fixtures);
    expect(new Set(result.fixtures.map((f) => f.group)).size).toBe(17);
    expect(result.suiteSha256).toBe(result.expectedSuiteSha256);
    expect(result.suiteSha256).toBe(result.manifestSuiteSha256);
    expect(result.suiteSha256).toBe(AUTHORITATIVE.runtime.suiteSha256);
    // The frozen runtime-1.0 baseline (groups C1–C14, Conformance.md §2.1) keeps its own digest.
    const baseline = result.baselines.find((b) => b.name === 'runtime-1.0')!;
    expect(baseline.total).toBe(AUTHORITATIVE['runtime-1.0'].fixtures);
    expect(baseline.passed).toBe(baseline.total);
    expect(baseline.suiteSha256).toBe(baseline.manifestSuiteSha256);
    expect(baseline.suiteSha256).toBe(baseline.expectedSuiteSha256);
    expect(baseline.suiteSha256).toBe(AUTHORITATIVE['runtime-1.0'].suiteSha256);
  });

  it('judges runtime-1.0 alone from its own groups', async () => {
    const [o] = await runSuites(read, ['runtime-1.0']);
    expect(o!.total).toBe(371);
    expect(o!.problems).toEqual([]);
    expect(o!.suiteSha256).toBe(AUTHORITATIVE['runtime-1.0'].suiteSha256);
  });

  it('computes the suite digest from the actual results, never from the expectations', async () => {
    // A partial run over one fixture: its digest is the digest of the single actual hash line.
    const [o] = await runSuites(read, ['runtime'], { filter: 'C09-backward-branch' });
    expect(o!.total).toBe(1);
    const f = o!.fixtures[0]!;
    expect(f.sha256).toBe(hash(f.actual));
    const { sha256Text } = await import('../tools/conformance/canonical.js');
    expect(o!.suiteSha256).toBe(sha256Text(`${f.id} ${f.sha256}\n`));
  });

  it('steps to the reported due times exactly as in 1 ms steps (Runtime.md §4.7)', async () => {
    const checks = await checkSuiteGranularity(read, undefined, ['due']);
    expect(checks.length).toBeGreaterThan(200);
    expect(checks.filter((c) => c.differences['due'] !== null).map((c) => `${c.id}: ${c.differences['due']}`)).toEqual([]);
  });
});

describe('CharacterPack conformance suite', () => {
  for (const mode of ['sync', 'async'] as const) {
    it(`passes every pack fixture through the ${mode === 'sync' ? 'synchronous' : 'asynchronous'} API`, async () => {
      const [o] = await runSuites(read, ['pack'], { packModes: [mode] });
      expect(o!.total).toBe(AUTHORITATIVE.pack.fixtures);
      expect(o!.manifestSuiteSha256).toBe(AUTHORITATIVE.pack.suiteSha256);
      expect(o!.expectedSuiteSha256).toBe(AUTHORITATIVE.pack.suiteSha256);
      expect(unexplainedFailures(o!)).toEqual([]);
      if (packBridge) {
        // With the pack bridge every fixture passes and the digest is the published one.
        expect(o!.problems).toEqual([]);
        expect(o!.suiteSha256).toBe(AUTHORITATIVE.pack.suiteSha256);
      } else {
        // Without it only the P05 and P07 fixtures that need the bridge fail; the rest pass (tests/pack/conformance.test.ts).
        expect(o!.failures.every((f) => f.id.startsWith('P05-') || f.id.startsWith('P07-'))).toBe(true);
        expect(o!.passed).toBe(249);
      }
    });
  }
});

describe('CharacterScript conformance suite', () => {
  // Runs once the script suite runner is plugged into tools/conformance/suites.ts (scriptSuiteRunner).
  it.skipIf(scriptSuiteRunner === null)('passes every script fixture and reproduces the published digest', async () => {
    const [o] = await runSuites(read, ['script']);
    expect(o!.failures).toEqual([]);
    expect(o!.total).toBe(AUTHORITATIVE.script.fixtures);
    expect(o!.problems).toEqual([]);
    expect(o!.suiteSha256).toBe(AUTHORITATIVE.script.suiteSha256);
  });
});
