// Runs the conformance suites (Conformance.md §2, §8, §11, §12) and decides whether each run conforms: every fixture passes, the digest
// of the actual results equals the digest of the expectations, the manifest's `suiteSha256` and the authoritative constant below, and
// the fixture count is the authoritative one. Portable: the caller supplies the file reader (Node.js or a browser).
import { runSuite, type FileReader } from './runner.js';
import { runPackSuite, type PackSuiteOptions } from './pack.js';
import { runScriptSuite, scriptPackCheckerFactory } from './script-suite.js';
import { packScriptResources } from './pack-script-resources.js';
import type { Value } from './canonical.js';

/** The suites a run can select; `runtime-1.0` is the frozen baseline C1–C14 of the runtime suite (Conformance.md §2.1). */
export type SuiteName = 'runtime' | 'runtime-1.0' | 'script' | 'pack';
export const SUITE_NAMES: readonly SuiteName[] = ['runtime', 'runtime-1.0', 'script', 'pack'];

/**
 * The published fixture counts and digests (Conformance.md §2.1, §12.1, and the pack manifest at the pinned submodule revision). A run
 * conforms only when the manifest and the results agree with these, so a manifest edited together with an implementation cannot pass.
 */
export const AUTHORITATIVE: Readonly<Record<SuiteName, { readonly fixtures: number; readonly suiteSha256: string }>> = {
  runtime: { fixtures: 430, suiteSha256: '1ad305cb5a4676cfa3b58072afb8309862804fb7e0681cfb0e23b1b3816e8680' },
  'runtime-1.0': { fixtures: 371, suiteSha256: '9c0f5d4dda9b8fb821fe5c079517816471fc1d15201810abf4230e733b6cb320' },
  script: { fixtures: 354, suiteSha256: 'a19f5c23ab5c0b37e5a44a42d84011953084d51ef01ea2a76202eab50c9b32c8' },
  pack: { fixtures: 272, suiteSha256: 'fbe20260e3599d9030d6d2d4cd5ae4da1ad0ea688b562350cafe4be90dfe4079' },
};

/** One fixture of any suite, as the result files list it (Conformance.md §8). */
export interface SuiteFixture {
  readonly id: string;
  readonly group: string;
  readonly pass: boolean;
  readonly sha256: string;
  readonly expectedSha256: string;
  readonly difference: string | null;
  readonly actual: Value;
}

/** The result of one suite runner (the runtime, pack and script runners all produce this shape). */
export interface RawSuiteResult {
  readonly fixtures: readonly SuiteFixture[];
  readonly suiteSha256: string;
  readonly expectedSuiteSha256: string;
  readonly manifestSuiteSha256: string;
}

/**
 * Runs the CharacterScript suite (`script/manifest.json`, Conformance.md §12, §13) including the four-granularity rule (§13.6): the
 * `runScriptSuite` of script-suite.ts. Tests and browsers may inject another runner through {@link SuiteRunOptions.scriptRunner}.
 */
export type ScriptSuiteRunner = (readFile: FileReader, filter?: (id: string) => boolean) => Promise<RawSuiteResult>;
export const scriptSuiteRunner: ScriptSuiteRunner | null = (readFile, filter) => runScriptSuite(readFile, { filter });

/**
 * The CharacterScript checker of the pack suite (CP §12.2, the pack bridge `ScriptPackChecker` of the scriptpack module), built for the
 * `supportedVersion` a `pack-validate` fixture declares.
 */
export const packScriptChecker: PackSuiteOptions['scriptChecker'] = scriptPackCheckerFactory;

/**
 * The pack bridge runner of the pack suite's `pack-script-resources` fixtures (CF §14.5): `PackScripts.loadScript` in the synchronous
 * mode, `loadScriptAsync` in the asynchronous one.
 */
export const packScriptResourcesRunner: PackSuiteOptions['scriptResources'] = packScriptResources;

export type PackMode = 'sync' | 'async';

export interface SuiteRunOptions {
  /** Runs only the fixtures whose id starts with this prefix (a partial run: digests are compared among themselves only). */
  readonly filter?: string | null;
  /** Pack modes to run (default both). */
  readonly packModes?: readonly PackMode[];
  /** Overrides {@link scriptSuiteRunner} (tests and browsers inject their own). */
  readonly scriptRunner?: ScriptSuiteRunner | null;
  /** Overrides {@link packScriptChecker}. */
  readonly packChecker?: PackSuiteOptions['scriptChecker'];
  /** Overrides {@link packScriptResourcesRunner}. */
  readonly packScriptResources?: PackSuiteOptions['scriptResources'];
}

/** The verdict of one suite run. */
export interface SuiteOutcome {
  /** `runtime`, `runtime-1.0`, `script`, `pack (sync)` or `pack (async)`. */
  readonly label: string;
  readonly suite: SuiteName;
  readonly ran: boolean;
  readonly complete: boolean;
  readonly total: number;
  readonly passed: number;
  readonly groups: readonly { readonly group: string; readonly passed: number; readonly total: number }[];
  readonly suiteSha256: string | null;
  readonly expectedSuiteSha256: string | null;
  readonly manifestSuiteSha256: string | null;
  readonly authoritative: { readonly fixtures: number; readonly suiteSha256: string };
  readonly failures: readonly { readonly id: string; readonly difference: string | null }[];
  /** Why the run does not conform (empty when it conforms). */
  readonly problems: readonly string[];
  /** Additional facts (for example the checker-dependent pack fixtures). */
  readonly notes: readonly string[];
  readonly conforms: boolean;
  readonly fixtures: readonly SuiteFixture[];
}

function groupCounts(fixtures: readonly SuiteFixture[]): SuiteOutcome['groups'] {
  const groups = new Map<string, { passed: number; total: number }>();
  for (const f of fixtures) {
    const g = groups.get(f.group) ?? { passed: 0, total: 0 };
    g.total++;
    if (f.pass) g.passed++;
    groups.set(f.group, g);
  }
  const order = (name: string) => [name.charAt(0), Number(name.substring(1))] as const;
  return [...groups].map(([group, g]) => ({ group, ...g })).sort((a, b) => {
    const [pa, na] = order(a.group), [pb, nb] = order(b.group);
    return pa !== pb ? (pa < pb ? -1 : 1) : na - nb;
  });
}

/** Decides a run: per-fixture results, the digest of the actual results against the expectations, the manifest and the constants. */
function judge(label: string, suite: SuiteName, raw: RawSuiteResult, complete: boolean, manifestCount: number | null, notes: string[] = [],
  baseline?: { suiteSha256: string; expectedSuiteSha256: string; manifestSuiteSha256: string; manifestFixtures: number }): SuiteOutcome {
  const authoritative = AUTHORITATIVE[suite];
  const fixtures = raw.fixtures;
  const passed = fixtures.filter((f) => f.pass).length;
  const actualDigest = baseline?.suiteSha256 ?? raw.suiteSha256;
  const expectedDigest = baseline?.expectedSuiteSha256 ?? raw.expectedSuiteSha256;
  const manifestDigest = baseline?.manifestSuiteSha256 ?? raw.manifestSuiteSha256;
  const problems: string[] = [];
  if (passed !== fixtures.length) problems.push(`${fixtures.length - passed} fixture(s) failed`);
  if (fixtures.length === 0) problems.push('no fixture ran');
  // The actual digest is computed from the hashes of the actual results; the expected one from the fixtures' expectedSha256.
  if (actualDigest !== expectedDigest) problems.push(`suiteSha256 ${actualDigest} differs from expectedSuiteSha256 ${expectedDigest}`);
  if (complete) {
    if (fixtures.length !== authoritative.fixtures) problems.push(`${fixtures.length} fixtures ran, ${authoritative.fixtures} are published`);
    if (manifestCount !== null && manifestCount !== authoritative.fixtures) problems.push(`the manifest lists ${manifestCount} fixtures, ${authoritative.fixtures} are published`);
    if (actualDigest !== manifestDigest) problems.push(`suiteSha256 ${actualDigest} differs from the manifest's ${manifestDigest}`);
    if (manifestDigest !== authoritative.suiteSha256) problems.push(`the manifest's suiteSha256 ${manifestDigest} is not the published ${authoritative.suiteSha256}`);
    if (actualDigest !== authoritative.suiteSha256) problems.push(`suiteSha256 ${actualDigest} is not the published ${authoritative.suiteSha256}`);
  }
  return {
    label, suite, ran: true, complete, total: fixtures.length, passed, groups: groupCounts(fixtures),
    suiteSha256: actualDigest, expectedSuiteSha256: expectedDigest, manifestSuiteSha256: manifestDigest, authoritative,
    failures: fixtures.filter((f) => !f.pass).map((f) => ({ id: f.id, difference: f.difference })),
    problems, notes, conforms: problems.length === 0, fixtures,
  };
}

function notRun(label: string, suite: SuiteName, reason: string): SuiteOutcome {
  return {
    label, suite, ran: false, complete: false, total: 0, passed: 0, groups: [], suiteSha256: null, expectedSuiteSha256: null,
    manifestSuiteSha256: null, authoritative: AUTHORITATIVE[suite], failures: [], problems: [reason], notes: [], conforms: false, fixtures: [],
  };
}

function manifestCount(readFile: FileReader, path: string): number {
  const manifest = JSON.parse(new TextDecoder().decode(readFile(path))) as { fixtures?: unknown };
  return Array.isArray(manifest.fixtures) ? manifest.fixtures.length : -1;
}

const runtime10Group = (id: string) => /^C(0[1-9]|1[0-4])-/.test(id);

/**
 * Runs the selected suites; `readFile` reads a file of the conformance repository by its path relative to the repository root
 * (`manifest.json`, `pack/manifest.json`, …).
 */
export async function runSuites(readFile: FileReader, suites: readonly SuiteName[], options: SuiteRunOptions = {}): Promise<SuiteOutcome[]> {
  const prefix = options.filter ?? null;
  const select = prefix ? (id: string) => id.startsWith(prefix) : undefined;
  const complete = prefix === null;
  const outcomes: SuiteOutcome[] = [];
  const wantRuntime = suites.includes('runtime'), wantBaseline = suites.includes('runtime-1.0');
  if (wantRuntime || wantBaseline) {
    // runtime-1.0 alone runs only its groups; with runtime it is judged from the same run.
    const filter = wantRuntime ? select : (id: string) => runtime10Group(id) && (!select || select(id));
    const result = await runSuite(readFile, filter);
    const count = manifestCount(readFile, 'manifest.json');
    if (wantRuntime) outcomes.push(judge('runtime', 'runtime', result, complete, count));
    if (wantBaseline) {
      const b = result.baselines.find((x) => x.name === 'runtime-1.0');
      if (!b) outcomes.push(notRun('runtime-1.0', 'runtime-1.0', 'the manifest lists no runtime-1.0 baseline'));
      else {
        const members = result.fixtures.filter((f) => b.groups.includes(f.group));
        if (b.groups.join(',') !== 'C1,C2,C3,C4,C5,C6,C7,C8,C9,C10,C11,C12,C13,C14') throw new Error('runtime-1.0 is not C1–C14 in the manifest');
        outcomes.push(judge('runtime-1.0', 'runtime-1.0', { ...result, fixtures: members }, complete, b.manifestFixtures, [], b));
      }
    }
  }
  if (suites.includes('script')) {
    const runner = options.scriptRunner === undefined ? scriptSuiteRunner : options.scriptRunner;
    if (!runner) outcomes.push(notRun('script', 'script', 'the script suite runner is not available (scriptSuiteRunner hook not set)'));
    else outcomes.push(judge('script', 'script', await runner(readFile, select), complete, manifestCount(readFile, 'script/manifest.json')));
  }
  if (suites.includes('pack')) {
    const checker = options.packChecker === undefined ? packScriptChecker : options.packChecker;
    const bridge = options.packScriptResources === undefined ? packScriptResourcesRunner : options.packScriptResources;
    for (const mode of options.packModes ?? ['sync', 'async']) {
      const opts: PackSuiteOptions = {
        mode, ...(select ? { filter: select } : {}), ...(checker ? { scriptChecker: checker } : {}), ...(bridge ? { scriptResources: bridge } : {}),
      };
      const result = await runPackSuite(readFile, opts);
      const notes = result.checkerDependent.length > 0
        ? [`${result.checkerDependent.length} fixture(s) need the pack bridge (packScriptChecker / packScriptResourcesRunner hook not set): ${result.checkerDependent.join(', ')}`]
        : [];
      outcomes.push(judge(`pack (${mode})`, 'pack', result, complete, manifestCount(readFile, 'pack/manifest.json'), notes));
    }
  }
  return outcomes;
}

/** Parses a `--suite` value: `all` or a comma-separated list of suite names. */
export function parseSuites(value: string): SuiteName[] | null {
  if (value === 'all') return [...SUITE_NAMES];
  const names = value.split(',').map((s) => s.trim());
  return names.every((n) => (SUITE_NAMES as readonly string[]).includes(n)) ? [...new Set(names as SuiteName[])] : null;
}
