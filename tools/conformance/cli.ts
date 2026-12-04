// Runs the shared conformance suites in Node.js.
//   node build/tools/conformance/cli.js [--suite runtime|runtime-1.0|script|pack|all|<a,b,…>] [--root <conformance directory>]
//                                       [--filter <id prefix>] [--pack-mode sync|async|both] [--out <directory>] [--full] [--verbose]
//                                       [--granularity due|step10|step70|oracle|all]
// A suite conforms when every fixture passes and the digest of the actual results equals the expectations' digest, the manifest's
// suiteSha256 and the published constant, with the published fixture count (Conformance.md §2.1, §8, §12). The pack suite runs in both
// the synchronous and the asynchronous API unless --pack-mode selects one. --granularity additionally runs the runtime suite's script
// fixtures in other advancement granularities (checkGranularity in runner.ts). --out writes one result file per suite run
// (<suite>.json, pack-sync.json, pack-async.json). The exit code is 0 only when every selected suite conforms; 2 for a usage error.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { platform, arch, version } from 'node:process';
import { checkSuiteGranularity, GRANULARITY_VARIANTS, IMPLEMENTATION, RESULT_PROTOCOL } from './runner.js';
import { PACK_RESULT_PROTOCOL } from './pack.js';
import { serialize, type Value } from './canonical.js';
import { parseSuites, runSuites, type PackMode, type SuiteOutcome } from './suites.js';
import type { Granularity } from './script.js';

function option(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

function usage(message: string): never {
  console.error(message);
  process.exit(2);
}

const root = resolve(option('--root') ?? 'conformance');
const suites = parseSuites(option('--suite') ?? 'all') ?? usage(`Unknown suite '${option('--suite')}' (runtime, runtime-1.0, script, pack, all, or a comma-separated list).`);
const filter = option('--filter');
const out = option('--out');
const full = process.argv.includes('--full');
const verbose = process.argv.includes('--verbose');
const packModeOption = option('--pack-mode') ?? 'both';
const packModes: PackMode[] = packModeOption === 'both' ? ['sync', 'async'] : packModeOption === 'sync' || packModeOption === 'async'
  ? [packModeOption] : usage(`Unknown pack mode '${packModeOption}' (sync, async or both).`);
const granularityOption = option('--granularity');
let variants: readonly Granularity[] = [];
if (granularityOption !== null) {
  if (granularityOption === 'all') variants = GRANULARITY_VARIANTS;
  else if ((GRANULARITY_VARIANTS as readonly string[]).includes(granularityOption)) variants = [granularityOption as Granularity];
  else usage(`Unknown granularity '${granularityOption}' (due, step10, step70, oracle or all).`);
}
const read = (path: string) => new Uint8Array(readFileSync(join(root, path)));
const platformText = `Node.js ${version} ${platform} ${arch}`;

const started = performance.now();
const outcomes = await runSuites(read, suites, { filter, packModes });
const seconds = ((performance.now() - started) / 1000).toFixed(1);
let conforms = true;

for (const o of outcomes) {
  console.log(`== ${o.label}`);
  if (!o.ran) {
    console.log(`NOT RUN: ${o.problems.join('; ')}`);
    conforms = false;
    continue;
  }
  for (const g of o.groups) console.log(`${g.group.padEnd(4)} ${g.passed}/${g.total}`);
  for (const f of o.failures) {
    console.log(`FAIL ${f.id}: ${f.difference}`);
    if (verbose) console.log('  actual: ' + serialize(o.fixtures.find((x) => x.id === f.id)!.actual).substring(0, 4000));
  }
  console.log(`passed ${o.passed}/${o.total}${o.complete ? ` (published: ${o.authoritative.fixtures})` : ' (partial run)'}`);
  console.log(`suiteSha256         ${o.suiteSha256}`);
  console.log(`expectedSuiteSha256 ${o.expectedSuiteSha256}`);
  console.log(`manifest            ${o.manifestSuiteSha256}`);
  if (o.complete) console.log(`published           ${o.authoritative.suiteSha256}`);
  for (const n of o.notes) console.log(`note: ${n}`);
  for (const p of o.problems) console.log(`problem: ${p}`);
  console.log(o.conforms ? (o.complete ? 'CONFORMS' : 'every selected fixture passed (partial run)') : (o.complete ? 'DOES NOT CONFORM' : 'FAILED'));
  conforms &&= o.conforms;
}
console.log(`suites run in ${seconds} s`);

if (variants.length > 0 && (suites.includes('runtime') || suites.includes('runtime-1.0'))) {
  const gStarted = performance.now();
  const select = filter ? (id: string) => id.startsWith(filter) : undefined;
  const checks = await checkSuiteGranularity(read, select, variants);
  for (const v of variants) {
    const failures = checks.filter((c) => c.differences[v] !== null);
    const reference = v === 'due' ? 'oracle (with audio, required)' : 'as-written (without audio, informative)';
    console.log(`granularity ${v.padEnd(6)} vs ${reference}: ${checks.length - failures.length}/${checks.length} identical`);
    for (const f of failures) console.log(`  DIFF ${f.id}: ${f.differences[v]}`);
    // Stepping to the due times must reproduce 1 ms stepping exactly (Runtime.md §4.7).
    if (v === 'due' && failures.length > 0) conforms = false;
  }
  console.log(`granularity check in ${((performance.now() - gStarted) / 1000).toFixed(1)} s`);
}

/** The result file of one suite run (Conformance.md §8, §12.4). */
function resultDocument(o: SuiteOutcome, baseline: SuiteOutcome | undefined): Value {
  const format = o.suite === 'pack' ? PACK_RESULT_PROTOCOL : o.suite === 'script' ? 'characterscript-conformance-result/1' : RESULT_PROTOCOL;
  const doc: { [key: string]: Value } = {
    format, implementation: IMPLEMENTATION, platform: platformText + (o.suite === 'pack' ? ` (${o.label})` : ''),
    total: o.total, passed: o.passed, failed: o.total - o.passed, suiteSha256: o.suiteSha256, expectedSuiteSha256: o.expectedSuiteSha256,
  };
  if (o.suite === 'runtime' && baseline?.ran) {
    doc['baselines'] = { 'runtime-1.0': { suiteSha256: baseline.suiteSha256, expectedSuiteSha256: baseline.expectedSuiteSha256, passed: baseline.passed, total: baseline.total } };
  }
  doc['groups'] = Object.fromEntries(o.groups.map((g) => [g.group, { passed: g.passed, total: g.total }]));
  doc['fixtures'] = [...o.fixtures].sort((a, b) => (a.id < b.id ? -1 : 1)).map((f) => {
    const x: { [key: string]: Value } = { id: f.id, pass: f.pass, sha256: f.sha256 };
    if (!f.pass) {
      x['expectedSha256'] = f.expectedSha256;
      x['difference'] = f.difference;
    }
    if (full || !f.pass) x['actual'] = f.actual;
    return x;
  });
  return doc;
}

if (out) {
  mkdirSync(out, { recursive: true });
  const baseline = outcomes.find((o) => o.suite === 'runtime-1.0');
  for (const o of outcomes.filter((x) => x.ran)) {
    const name = o.suite === 'pack' ? `pack-${o.label.includes('async') ? 'async' : 'sync'}` : o.suite;
    writeFileSync(join(out, `${name}.json`), JSON.stringify(resultDocument(o, baseline), null, 1) + '\n');
  }
}
console.log(conforms ? 'ALL SELECTED SUITES CONFORM.' : 'NOT ALL SELECTED SUITES CONFORM.');
process.exitCode = conforms ? 0 : 1;
