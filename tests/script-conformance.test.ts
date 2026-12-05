// The CharacterScript conformance suite (Conformance.md §12, §13) through the production script host, and the CharacterPack suite with
// the pack bridge (its CharacterScript checker, CF §14.4, and its script loading, CF §14.5): every fixture, the published counts and digests, the four-granularity rule
// (§13.6), and digests computed from the actual results.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hash, sha256Text, type Value } from '../tools/conformance/canonical.js';
import { runPackSuite } from '../tools/conformance/pack.js';
import { packScriptResources } from '../tools/conformance/pack-script-resources.js';
import { base64 } from '../tools/conformance/script-kinds.js';
import { runScriptFixture, runScriptSuite, scriptPackCheckerFactory, scriptResultDocument } from '../tools/conformance/script-suite.js';
import { AUTHORITATIVE } from '../tools/conformance/suites.js';
import { conformancePath } from './helpers/inputs.js';

const read = (path: string) => new Uint8Array(readFileSync(join(conformancePath(''), path)));

const SCRIPT_GROUPS: Record<string, number> = {
  S01: 26, S02: 14, S03: 33, S04: 33, S05: 31, S06: 24, S07: 26, S08: 18, S09: 15, S10: 31, S11: 12, S12: 11, S13: 9, S14: 23, S15: 28, S16: 7, S17: 13,
};

describe('CharacterScript conformance suite', () => {
  it('passes all 354 fixtures with the published digest, script-run fixtures in all four granularities', async () => {
    const result = await runScriptSuite(read);
    const failures = result.fixtures.filter((f) => !f.pass).map((f) => `${f.id}: ${f.difference} ${f.exception ?? ''}`);
    expect(failures).toEqual([]);
    const groups: Record<string, number> = {};
    for (const f of result.fixtures) groups[f.group] = (groups[f.group] ?? 0) + 1;
    expect(groups).toEqual(SCRIPT_GROUPS);
    expect([result.passed, result.failed]).toEqual([354, 0]);
    expect(result.suiteSha256).toBe('a19f5c23ab5c0b37e5a44a42d84011953084d51ef01ea2a76202eab50c9b32c8');
    expect(result.expectedSuiteSha256).toBe(result.suiteSha256);
    expect(result.manifestSuiteSha256).toBe(result.suiteSha256);
    expect(AUTHORITATIVE.script).toEqual({ fixtures: 354, suiteSha256: result.suiteSha256 });

    const kinds: Record<string, number> = {};
    for (const f of result.fixtures) kinds[f.kind] = (kinds[f.kind] ?? 0) + 1;
    expect(kinds).toEqual({ 'script-parse': 36, 'script-validate': 35, 'script-eval': 198, 'script-run': 80, 'script-semantic': 5 });
    const run = result.fixtures.filter((f) => f.kind === 'script-run');
    // fixtures with host input run as written only (§13.6)
    expect(run.filter((f) => f.variants.length === 4).length).toBe(64);
    expect(run.filter((f) => f.variants.length === 1).length).toBe(16);
    for (const f of run.filter((x) => x.variants.length === 4)) expect(f.variants).toEqual(['as-written', 'step10', 'step70', 'oracle']);

    const document = scriptResultDocument(result, 'test', 'node') as { format: string; total: number; groups: Record<string, { passed: number }> };
    expect([document.format, document.total, document.groups['S10']!.passed]).toEqual(['characterscript-conformance-result/1', 354, 31]);
  });

  it('computes the digest from the actual results: a changed expectation fails its fixture but not the actual digest', async () => {
    const target = 'script/fixtures/S04/S04-basic-cbool-ascii-case.json';
    const tampered = (path: string) => {
      const bytes = read(path);
      if (path !== target) return bytes;
      const fixture = JSON.parse(new TextDecoder().decode(bytes)) as { expected: { errors: { number: number }[] } };
      fixture.expected.errors[0]!.number = 14;
      return new TextEncoder().encode(JSON.stringify(fixture));
    };
    const result = await runScriptSuite(tampered, { filter: (id) => id.startsWith('S04-b') });
    const fixture = result.fixtures.find((f) => f.id === 'S04-basic-cbool-ascii-case')!;
    expect(fixture.pass).toBe(false);
    expect(fixture.difference).toBe('$.errors[0].number: expected 14, actual 13');
    expect(fixture.sha256).toBe(fixture.expectedSha256); // the actual result is still the published one
    expect(result.suiteSha256).toBe(result.expectedSuiteSha256);
  });

  it('reports a four-granularity failure as "<variant>:<path>" with the as-written result', () => {
    // An effect cue no script waits for is selected per runtime advance (RT §9): as written, the script host jumps to the target and the
    // cue is too late to be sent; in 10 ms steps it is sent. Such a fixture is outside the rule, so the runner must flag it.
    const runtime = base64(new TextDecoder().decode(read('script/inputs/runtime.b64')).replace(/\s+/g, ''));
    const input = {
      source: 'Version 1.0\nPublic Sub Main()\n    Sleep 900\nEnd Sub\n',
      agents: [{ id: 'a', character: 'runtime' }],
      steps: [{ op: 'play', animation: 'Chime' }, { op: 'scriptCreate' }, { op: 'scriptRun' }, { op: 'advance', target: 1000 }],
    };
    const expected: Value = { placeholder: true };
    const fixture = {
      format: 'characterscript-conformance/1', id: 'S99-granularity', group: 'S99', kind: 'script-run', title: 't', rules: [],
      label: 'characterscript', input, expected, expectedSha256: hash(expected),
    };
    const result = runScriptFixture(new TextEncoder().encode(JSON.stringify(fixture)), () => runtime.slice());
    expect(result.pass).toBe(false);
    expect(result.difference).toMatch(/^step10:\$\.audio\.a/);
    expect(result.variants).toEqual(['as-written', 'step10']);
    expect((result.actual as { audio: Value[] }).audio).toEqual([]);
  });

  it('refuses malformed fixture inputs as runner errors, never as results', () => {
    const run = (input: object) => {
      const expected: Value = { diagnostics: [] };
      const fixture = { format: 'characterscript-conformance/1', id: 'S99-x', group: 'S99', kind: 'script-validate', input, expected, expectedSha256: hash(expected) };
      return runScriptFixture(new TextEncoder().encode(JSON.stringify(fixture)), () => new Uint8Array()).actual;
    };
    expect(run({ source: 'Version 1.0\n', sourceBase64: 'AA==' })).toEqual({ runnerError: 'fixture' });
    expect(run({ source: 'Version 1.0\n', limits: { statements: 20001 } })).toEqual({ runnerError: 'fixture' });
    expect(run({ source: 'Version 1.0\n', limits: { lineBytes: 10 } })).toEqual({ runnerError: 'fixture' });
    expect(run({ source: 'Version 1.0\n', extra: 1 })).toEqual({ runnerError: 'fixture' });
    expect(run({ source: 'Version 1.0\n', environment: { unknown: [] } })).toEqual({ runnerError: 'fixture' });
    expect(run({ source: 'Version 1.0\n' })).toEqual({ diagnostics: [] });
    expect(sha256Text('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

describe('CharacterPack conformance suite with the pack bridge', () => {
  // async: pack-script-resources loads with PackScripts.loadScriptAsync, sync with loadScript
  it.each(['sync', 'async'] as const)('passes all 272 fixtures (%s)', async (mode) => {
    const result = await runPackSuite(read, { mode, scriptChecker: scriptPackCheckerFactory, scriptResources: packScriptResources });
    expect(result.fixtures.filter((f) => !f.pass).map((f) => `${f.id}: ${f.difference}`)).toEqual([]);
    expect(result.checkerDependent).toEqual([]);
    expect([result.fixtures.length, result.passed]).toEqual([272, 272]);
    expect(result.fixtures.filter((f) => f.group === 'P07')).toHaveLength(13);
    expect(result.suiteSha256).toBe('fbe20260e3599d9030d6d2d4cd5ae4da1ad0ea688b562350cafe4be90dfe4079');
    expect(result.expectedSuiteSha256).toBe(result.suiteSha256);
    expect(result.manifestSuiteSha256).toBe(result.suiteSha256);
  });
});
