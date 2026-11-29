import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runSuite } from '../tools/conformance/runner.js';
import { hash, serialize } from '../tools/conformance/canonical.js';
import { conformancePath } from './helpers/inputs.js';

const PUBLISHED_DIGEST = 'a4a3d5af393b5b75080afd2358dee28be5d812adb16122c7ada3376acd0e7510';

describe('shared conformance suite', () => {
  it('serializes canonical values as Conformance.md §3.2 specifies', () => {
    expect(hash({})).toBe('44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
    expect(hash(null)).toBe('74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b');
    expect(hash([])).toBe('4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945');
    const value = { b: [1, -2, null, true, false], a: 'x"y\\z\n\u0001é−😀', A: {}, aa: 0 };
    expect(serialize(value)).toBe(String.raw`{"A":{},"a":"x\"y\\z\u000a\u0001é−😀","aa":0,"b":[1,-2,null,true,false]}`);
    expect(hash(value)).toBe('50a61e5aa2cb3571489c8cd8cb0423626044929fe4925d001c5e708569ab0679');
  });

  it('passes every fixture and reproduces the published suite digest', async () => {
    const result = await runSuite((path) => new Uint8Array(readFileSync(conformancePath(path))));
    const failed = result.fixtures.filter((f) => !f.pass).map((f) => `${f.id}: ${f.difference}`);
    expect(failed).toEqual([]);
    expect(result.fixtures).toHaveLength(371);
    expect(new Set(result.fixtures.map((f) => f.group)).size).toBe(14);
    expect(result.suiteSha256).toBe(result.expectedSuiteSha256);
    expect(result.suiteSha256).toBe(PUBLISHED_DIGEST);
  });
});
