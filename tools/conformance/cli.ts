// Runs the shared conformance suite in Node.js.
//   node build/tools/conformance/cli.js [--suite <dir>] [--filter <prefix>] [--out <result.json>] [--full] [--verbose]
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { platform, arch, version } from 'node:process';
import { resultDocument, runSuite } from './runner.js';
import { serialize } from './canonical.js';

const EXPECTED_DIGEST = 'a4a3d5af393b5b75080afd2358dee28be5d812adb16122c7ada3376acd0e7510';

function option(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const suite = resolve(option('--suite') ?? 'conformance');
const filter = option('--filter');
const out = option('--out');
const verbose = process.argv.includes('--verbose');

const started = performance.now();
const result = await runSuite((path) => new Uint8Array(readFileSync(join(suite, path))), filter ? (id) => id.startsWith(filter) : undefined);
const seconds = ((performance.now() - started) / 1000).toFixed(1);

const groups = new Map<string, { passed: number; total: number }>();
for (const f of result.fixtures) {
  const g = groups.get(f.group) ?? { passed: 0, total: 0 };
  g.total++;
  if (f.pass) g.passed++;
  groups.set(f.group, g);
}
for (const [group, g] of [...groups].sort()) console.log(`${group.padEnd(4)} ${g.passed}/${g.total}`);
for (const f of result.fixtures.filter((x) => !x.pass)) {
  console.log(`FAIL ${f.id}: ${f.difference}`);
  if (verbose) console.log('  actual: ' + serialize(f.actual).substring(0, 4000));
}
console.log(`passed ${result.passed}/${result.fixtures.length} in ${seconds} s`);
console.log(`suiteSha256         ${result.suiteSha256}`);
console.log(`expectedSuiteSha256 ${result.expectedSuiteSha256}`);
if (out) {
  writeFileSync(out, JSON.stringify(resultDocument(result, `Node.js ${version} ${platform} ${arch}`, process.argv.includes('--full')), null, 1) + '\n');
}
const complete = !filter;
const conforms = result.failed === 0 && result.suiteSha256 === result.expectedSuiteSha256 && (!complete || (result.suiteSha256 === result.manifestSuiteSha256 && result.suiteSha256 === EXPECTED_DIGEST));
if (complete) console.log(conforms ? 'CONFORMS: the suite digest equals the published baseline.' : 'DOES NOT CONFORM.');
process.exitCode = conforms ? 0 : 1;
