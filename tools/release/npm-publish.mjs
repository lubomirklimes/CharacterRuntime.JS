// Publishes a verified release archive to npm, idempotently: a rerun after any partial failure converges on the same registry state.
//
//   node tools/release/npm-publish.mjs <tag> <archive> [--dry-run]
//
// 1. The registry's versions and dist-tags are read (transient failures are retried).
// 2. A version that is not on the registry is published with `npm publish` under the release's dist-tag (stable `latest`, prerelease
//    `preview`). A version that is already there must have exactly the archive's SHA-512 integrity, otherwise the run fails; it is not
//    published again.
// 3. The dist-tag must point to the version: it is added with `npm dist-tag add` when it is missing or points to an older version. A
//    dist-tag that points to a newer version is never moved backwards (and a version that is not yet published is then refused, because
//    `npm publish` would move it). No other dist-tag is touched.
// 4. Every change is confirmed by reading the registry again until it shows the change (it may take minutes to propagate; a staged
//    publish appears only after a maintainer approves it, and a rerun then completes the remaining steps).
//
// --dry-run reads the registry and reports the decisions without running npm publish or npm dist-tag. Authentication of the npm
// commands is the job's Trusted Publishing (OIDC) identity; this script handles no credentials.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PACKAGE_NAME, parseTag, ReleaseError } from './release-assets.mjs';

export const REGISTRY = 'https://registry.npmjs.org/';
/** npm CLI releases that manage dist-tags through Trusted Publishing: 11.21.0 or later on 11.x, 12.2.0 or later from 12. */
export const OIDC_DIST_TAG_NPM = { 11: [11, 21, 0], 12: [12, 2, 0] };

export class PublishError extends Error {}
const fail = (message) => { throw new PublishError(message); };

// ---------------------------------------------------------------- SemVer 2.0.0 precedence

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function parseSemver(version) {
  const m = SEMVER.exec(version);
  if (!m) fail(`'${version}' is not a SemVer version`);
  return { core: [BigInt(m[1]), BigInt(m[2]), BigInt(m[3])], pre: m[4] ? m[4].split('.') : [] };
}

/** Negative, zero or positive as `a` has lower, equal or higher precedence than `b` (SemVer 2.0.0 §11; build metadata ignored). */
export function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return (y.pre.length ? 1 : 0) - (x.pre.length ? 1 : 0);
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === q) continue;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn) return BigInt(p) < BigInt(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return Math.sign(x.pre.length - y.pre.length);
}

/** True when this npm CLI version manages dist-tags with Trusted Publishing. */
export function supportsOidcDistTag(npmVersion) {
  const { core } = parseSemver(npmVersion);
  const major = Number(core[0]);
  const minimum = OIDC_DIST_TAG_NPM[Math.min(major, 12)];
  return !!minimum && compareSemver(npmVersion.replace(/-.*$/, ''), minimum.join('.')) >= 0;
}

// ---------------------------------------------------------------- registry

/** The package document's versions (with their integrity) and dist-tags, or a thrown error naming what was wrong. */
export function readPackument(json) {
  if (!json || typeof json !== 'object' || typeof json.versions !== 'object' || !json.versions || typeof json['dist-tags'] !== 'object' || !json['dist-tags'])
    fail('the registry answered with an unexpected document');
  const versions = new Map();
  for (const [version, manifest] of Object.entries(json.versions)) versions.set(version, manifest?.dist?.integrity ?? null);
  const tags = new Map(Object.entries(json['dist-tags']).filter(([, v]) => typeof v === 'string'));
  return { versions, tags };
}

/** Reads the package document; network errors, 408, 429 and 5xx are transient and retried with backoff, anything else fails. */
export async function fetchPackument(name, { fetchImpl = fetch, sleep, attempts = 6, registry = REGISTRY, log = () => {} } = {}) {
  const url = `${registry}${name.replace('/', '%2f')}`;
  for (let attempt = 1; ; attempt++) {
    let transient;
    try {
      const response = await fetchImpl(url, { headers: { accept: 'application/json', 'cache-control': 'no-cache' }, cache: 'no-store' });
      if (response.ok) return readPackument(await response.json());
      if (response.status === 404) fail(`${name} is not on the registry (HTTP 404); Trusted Publishing needs an existing package`);
      if (![408, 429].includes(response.status) && response.status < 500) fail(`the registry answered HTTP ${response.status} for ${url}`);
      transient = `HTTP ${response.status}`;
    } catch (e) {
      if (e instanceof PublishError) throw e;
      transient = e?.message ?? String(e);
    }
    if (attempt >= attempts) fail(`the registry is unavailable after ${attempts} attempts (${transient})`);
    log(`registry read failed (${transient}); retrying`);
    await sleep(Math.min(5_000 * 2 ** (attempt - 1), 60_000));
  }
}

// ---------------------------------------------------------------- decisions

/**
 * What a run has to do for `version` (with the archive's `integrity`) under `distTag`, given the registry state: publish or not, and
 * whether the dist-tag must be added. Throws when the registry has the version with other contents, or when publishing would move the
 * dist-tag back.
 */
export function plan(state, { version, integrity, distTag }) {
  const published = state.versions.has(version);
  if (published) {
    const actual = state.versions.get(version);
    if (actual !== integrity) fail(`${PACKAGE_NAME}@${version} is already on the registry with integrity ${actual}, not the release archive's ${integrity}`);
  }
  const current = state.tags.get(distTag) ?? null;
  const order = current === null ? -1 : compareSemver(current, version);
  if (!published && order > 0)
    fail(`${distTag} points to ${current}, newer than ${version}: npm publish would move it back, so ${version} is not published automatically`);
  const tag = current === version ? 'none' : order > 0 ? 'keep-newer' : 'add';
  return { publish: !published, tag, current };
}

/** Polls the registry until `accept(state)` holds: propagation can take minutes, and a staged publish waits for approval. */
async function waitFor(what, accept, read, { sleep, log, attempts = 20 }) {
  for (let attempt = 1; ; attempt++) {
    const state = await read();
    if (accept(state)) return state;
    if (attempt >= attempts) fail(`the registry does not show ${what} yet`);
    log(`waiting for the registry to show ${what}`);
    await sleep(Math.min(5_000 * 2 ** (attempt - 1), 60_000));
  }
}

/**
 * Brings the registry to the release state and returns what happened. `npm(args)` runs an npm command and returns its exit code;
 * `read()` returns the registry state.
 */
export async function publishRelease({ version, integrity, distTag, archive }, { read, npm, sleep, log = () => {}, dryRun = false, waitAttempts = 20 }) {
  const name = PACKAGE_NAME;
  const before = await read();
  const decided = plan(before, { version, integrity, distTag });
  const outcome = { version, distTag, integrity, published: false, alreadyPublished: !decided.publish, tag: 'already-correct', previousTag: decided.current };
  const wait = { sleep, log, attempts: waitAttempts };
  let state = before;

  if (decided.publish) {
    log(`publishing ${name}@${version} with the dist-tag ${distTag}`);
    if (!dryRun) {
      const code = npm(['publish', archive, '--access', 'public', '--tag', distTag, '--ignore-scripts', '--registry', REGISTRY]);
      if (code !== 0) fail(`npm publish exited with ${code}`);
      state = await waitFor(`${name}@${version}`, (s) => s.versions.has(version), read, wait).catch((e) => {
        throw new PublishError(`${e.message}. If the publish was staged, approve it on npmjs.com and run this workflow again: it then completes the remaining steps.`);
      });
      if (state.versions.get(version) !== integrity) fail(`the registry has ${name}@${version} with integrity ${state.versions.get(version)}, expected ${integrity}`);
      // npm publish sets the dist-tag too; the tag document can lag behind the version.
      const tagged = (s) => s.tags.get(distTag) === version || (s.tags.has(distTag) && compareSemver(s.tags.get(distTag), version) > 0);
      if (!tagged(state)) state = await waitFor(`${distTag} = ${version}`, tagged, read, { ...wait, attempts: Math.min(6, waitAttempts) }).catch(() => state);
    }
    outcome.published = true;
  } else {
    log(`${name}@${version} is already on the registry with the release archive's integrity; not publishing it again`);
  }

  // The dist-tag, decided again on the current state (npm publish normally sets it).
  if (!dryRun || !decided.publish) {
    const current = state.tags.get(distTag) ?? null;
    if (current === version) outcome.tag = decided.publish ? 'set-by-publish' : 'already-correct';
    else if (current !== null && compareSemver(current, version) > 0) {
      outcome.tag = 'kept-newer';
      log(`${distTag} points to the newer ${current}; it is not moved back to ${version}`);
    } else {
      log(`setting ${distTag} (now ${current ?? 'unset'}) to ${version}`);
      if (!dryRun) {
        const code = npm(['dist-tag', 'add', `${name}@${version}`, distTag, '--registry', REGISTRY]);
        if (code !== 0) fail(`npm dist-tag add exited with ${code}`);
        state = await waitFor(`${distTag} = ${version}`, (s) => s.tags.get(distTag) === version, read, wait);
      }
      outcome.tag = 'updated';
    }
  } else {
    outcome.tag = decided.tag === 'none' ? 'already-correct' : 'set-by-publish';
  }
  outcome.dryRun = dryRun;
  outcome.changed = outcome.published || outcome.tag === 'updated';
  return outcome;
}

export function describe(o) {
  const would = (done, planned) => (o.dryRun ? planned : done);
  const what = o.published ? `${would('published', 'would publish')} ${PACKAGE_NAME}@${o.version}`
    : `${PACKAGE_NAME}@${o.version} was already published (integrity verified)`;
  const tag = {
    'set-by-publish': `${o.distTag} ${would('set', 'would be set')} to ${o.version} by the publication`,
    updated: `${o.distTag} ${would('updated', 'would be updated')} from ${o.previousTag ?? 'unset'} to ${o.version}`,
    'already-correct': `${o.distTag} already pointed to ${o.version}`,
    'kept-newer': `${o.distTag} kept at the newer ${o.previousTag}`,
  }[o.tag];
  const result = o.changed ? would('registry changed', 'registry would change') : 'no changes were necessary';
  return `${o.dryRun ? '[dry run] ' : ''}${what}; ${tag}; ${result}.`;
}

// ---------------------------------------------------------------- command line

async function main([tag, archive, ...flags]) {
  if (!tag || !archive || flags.some((f) => f !== '--dry-run')) {
    console.error('usage: npm-publish.mjs <tag> <archive> [--dry-run]');
    process.exit(2);
  }
  const { version, distTag } = parseTag(tag);
  const integrity = `sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`;
  const log = (m) => console.log(m);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const npm = (args) => {
    log(`> npm ${args.join(' ')}`);
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { stdio: 'inherit', shell: process.platform === 'win32' });
    return r.status ?? 1;
  };
  const outcome = await publishRelease({ version, integrity, distTag, archive: resolve(archive) },
    { read: () => fetchPackument(PACKAGE_NAME, { sleep, log }), npm, sleep, log, dryRun: flags.includes('--dry-run') });
  const line = describe(outcome);
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`error: ${e instanceof PublishError || e instanceof ReleaseError ? e.message : e?.stack ?? e}`);
    process.exit(1);
  });
}
