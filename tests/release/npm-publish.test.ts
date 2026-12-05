// The npm publication decisions of tools/release/npm-publish.mjs against an in-memory registry: every registry mutation is mocked.
import { describe, expect, it } from 'vitest';
import {
  compareSemver, describe as describeOutcome, fetchPackument, plan, publishRelease, readPackument, supportsOidcDistTag, type RegistryState,
} from '../../tools/release/npm-publish.mjs';

const OURS = 'sha512-ours';

/** A registry whose mutations become visible after `lag` reads (propagation); `npm` records every command it receives. */
class FakeRegistry {
  versions = new Map<string, string>([['0.0.0-stage', 'sha512-stage'], ['0.1.0-preview.1', 'sha512-preview']]);
  tags = new Map<string, string>([['latest', '0.1.0-preview.1'], ['preview', '0.1.0-preview.1']]);
  commands: string[][] = [];
  reads = 0;
  pending: Array<{ at: number; apply: () => void }> = [];
  lag = 0;
  /** Exit codes of npm publish / dist-tag. */
  exit = { publish: 0, distTag: 0 };
  /** A staged publish never appears; `tagWithPublish: false` publishes without setting the tag. */
  staged = false;
  tagWithPublish = true;
  sleeps = 0;

  read = async (): Promise<RegistryState> => {
    this.reads++;
    for (const p of this.pending.filter((q) => q.at <= this.reads)) p.apply();
    this.pending = this.pending.filter((q) => q.at > this.reads);
    return { versions: new Map(this.versions), tags: new Map(this.tags) };
  };
  npm = (args: string[]): number => {
    this.commands.push(args);
    const later = (apply: () => void) => this.pending.push({ at: this.reads + 1 + this.lag, apply });
    if (args[0] === 'publish') {
      if (this.exit.publish !== 0) return this.exit.publish;
      const tag = args[args.indexOf('--tag') + 1]!;
      if (!this.staged) later(() => { this.versions.set(this.version, OURS); if (this.tagWithPublish) this.tags.set(tag, this.version); });
      return 0;
    }
    if (args[0] === 'dist-tag' && args[1] === 'add') {
      if (this.exit.distTag !== 0) return this.exit.distTag;
      const [, , spec, tag] = args;
      later(() => this.tags.set(tag!, spec!.slice(spec!.lastIndexOf('@') + 1)));
      return 0;
    }
    throw new Error(`unexpected npm ${args.join(' ')}`);
  };
  sleep = async () => { this.sleeps++; };
  constructor(public version: string) {}
  run(distTag: string, options: { dryRun?: boolean; integrity?: string } = {}) {
    return publishRelease({ version: this.version, integrity: options.integrity ?? OURS, distTag, archive: 'package.tgz' },
      { read: this.read, npm: this.npm, sleep: this.sleep, dryRun: options.dryRun ?? false, waitAttempts: 5 });
  }
  get mutations() { return this.commands.map((c) => c.slice(0, 2).join(' ')); }
}

describe('SemVer precedence', () => {
  it('orders the SemVer 2.0.0 examples', () => {
    const ordered = ['0.0.0-stage', '0.1.0-preview.1', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2',
      '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.1.0-preview.1', '1.1.0', '2.0.0', '10.0.0'];
    for (let i = 0; i < ordered.length; i++)
      for (let j = 0; j < ordered.length; j++) expect(Math.sign(compareSemver(ordered[i]!, ordered[j]!)), `${ordered[i]} vs ${ordered[j]}`).toBe(Math.sign(i - j));
    expect(compareSemver('1.0.0+build.1', '1.0.0')).toBe(0);
    expect(() => compareSemver('1.0', '1.0.0')).toThrow(/not a SemVer version/);
  });
  it('knows which npm CLI manages dist-tags through Trusted Publishing', () => {
    expect(['11.21.0', '11.21.3', '11.30.0', '12.2.0', '12.2.3', '13.0.0'].map(supportsOidcDistTag)).toEqual([true, true, true, true, true, true]);
    expect(['10.9.4', '11.5.1', '11.19.1', '11.20.9', '12.0.0', '12.1.5'].map(supportsOidcDistTag)).toEqual([false, false, false, false, false, false]);
  });
});

describe('plan', () => {
  const state = (versions: Record<string, string>, tags: Record<string, string>): RegistryState =>
    ({ versions: new Map(Object.entries(versions)), tags: new Map(Object.entries(tags)) });
  it('publishes a new version and refuses one that would move the tag back', () => {
    expect(plan(state({}, { latest: '0.1.0' }), { version: '1.0.0', integrity: OURS, distTag: 'latest' })).toEqual({ publish: true, tag: 'add', current: '0.1.0' });
    expect(() => plan(state({ '1.1.0': 'x' }, { latest: '1.1.0' }), { version: '1.0.1', integrity: OURS, distTag: 'latest' }))
      .toThrow(/latest points to 1\.1\.0, newer than 1\.0\.1/);
  });
  it('checks the integrity of a published version', () => {
    expect(plan(state({ '1.0.0': OURS }, { latest: '1.0.0' }), { version: '1.0.0', integrity: OURS, distTag: 'latest' }).publish).toBe(false);
    expect(() => plan(state({ '1.0.0': 'sha512-other' }, { latest: '1.0.0' }), { version: '1.0.0', integrity: OURS, distTag: 'latest' }))
      .toThrow(/already on the registry with integrity sha512-other/);
  });
});

describe('publishing a release', () => {
  it('publishes a new stable version under latest and leaves preview alone', async () => {
    const r = new FakeRegistry('1.0.0');
    const o = await r.run('latest');
    expect(r.mutations).toEqual(['publish package.tgz']);
    expect(r.commands[0]).toEqual(['publish', 'package.tgz', '--access', 'public', '--tag', 'latest', '--ignore-scripts', '--registry', 'https://registry.npmjs.org/']);
    expect([o.published, o.tag, o.changed]).toEqual([true, 'set-by-publish', true]);
    expect(Object.fromEntries(r.tags)).toEqual({ latest: '1.0.0', preview: '0.1.0-preview.1' });
    expect(describeOutcome(o)).toBe('published @lubomirklimes/character-runtime@1.0.0; latest set to 1.0.0 by the publication; registry changed.');
  });
  it('is idempotent: a rerun changes nothing', async () => {
    const r = new FakeRegistry('1.0.0');
    await r.run('latest');
    r.commands = [];
    const o = await r.run('latest');
    expect(r.mutations).toEqual([]);
    expect([o.published, o.alreadyPublished, o.tag, o.changed]).toEqual([false, true, 'already-correct', false]);
    expect(describeOutcome(o)).toMatch(/was already published \(integrity verified\); latest already pointed to 1\.0\.0; no changes were necessary/);
  });
  it('waits for registry propagation', async () => {
    const r = new FakeRegistry('1.0.0');
    r.lag = 3;
    const o = await r.run('latest');
    expect([o.published, o.tag]).toEqual([true, 'set-by-publish']);
    expect(r.mutations).toEqual(['publish package.tgz']);
    expect(r.sleeps).toBeGreaterThanOrEqual(3);
  });
  it('publishes a prerelease under preview without touching latest', async () => {
    const r = new FakeRegistry('1.1.0-preview.1');
    r.versions.set('1.0.0', 'sha512-1'); r.tags.set('latest', '1.0.0');
    const o = await r.run('preview');
    expect(o.tag).toBe('set-by-publish');
    expect(Object.fromEntries(r.tags)).toEqual({ latest: '1.0.0', preview: '1.1.0-preview.1' });
  });
  it('adds a missing or older dist-tag to a published version, and only that tag', async () => {
    const missing = new FakeRegistry('1.0.0');
    missing.versions.set('1.0.0', OURS); missing.tags.delete('latest');
    const o = await missing.run('latest');
    expect(missing.commands).toEqual([['dist-tag', 'add', '@lubomirklimes/character-runtime@1.0.0', 'latest', '--registry', 'https://registry.npmjs.org/']]);
    expect([o.published, o.tag, o.changed]).toEqual([false, 'updated', true]);
    const older = new FakeRegistry('1.0.0');
    older.versions.set('1.0.0', OURS);
    older.lag = 2;
    const p = await older.run('latest');
    expect([p.tag, p.previousTag]).toEqual(['updated', '0.1.0-preview.1']);
    expect(Object.fromEntries(older.tags)).toEqual({ latest: '1.0.0', preview: '0.1.0-preview.1' });
    expect(describeOutcome(p)).toMatch(/latest updated from 0\.1\.0-preview\.1 to 1\.0\.0; registry changed/);
  });
  it('sets the tag when the publication did not', async () => {
    const r = new FakeRegistry('1.0.0');
    r.tagWithPublish = false;
    const o = await r.run('latest');
    expect(r.mutations).toEqual(['publish package.tgz', 'dist-tag add']);
    expect([o.published, o.tag]).toEqual([true, 'updated']);
  });
  it('never moves a dist-tag back', async () => {
    const kept = new FakeRegistry('1.0.0');
    kept.versions.set('1.0.0', OURS); kept.versions.set('1.1.0', 'sha512-new'); kept.tags.set('latest', '1.1.0');
    const o = await kept.run('latest');
    expect(kept.mutations).toEqual([]);
    expect([o.tag, o.changed]).toEqual(['kept-newer', false]);
    expect(describeOutcome(o)).toMatch(/latest kept at the newer 1\.1\.0; no changes were necessary/);
    const refused = new FakeRegistry('1.0.1');
    refused.versions.set('1.1.0', 'sha512-new'); refused.tags.set('latest', '1.1.0');
    await expect(refused.run('latest')).rejects.toThrow(/npm publish would move it back/);
    expect(refused.mutations).toEqual([]);
  });
  it('fails without changes when the published version has other contents', async () => {
    const r = new FakeRegistry('1.0.0');
    r.versions.set('1.0.0', 'sha512-other'); r.tags.delete('latest');
    await expect(r.run('latest')).rejects.toThrow(/already on the registry with integrity sha512-other/);
    expect(r.mutations).toEqual([]);
  });
  it('reports a publication that does not appear (a staged publish) and completes it on a rerun', async () => {
    const r = new FakeRegistry('1.0.0');
    r.staged = true;
    await expect(r.run('latest')).rejects.toThrow(/does not show @lubomirklimes\/character-runtime@1\.0\.0 yet.*approve it on npmjs\.com and run this workflow again/);
    r.versions.set('1.0.0', OURS); // approved: the version appears, the tag is still the old one
    r.commands = [];
    const o = await r.run('latest');
    expect(r.mutations).toEqual(['dist-tag add']);
    expect([o.alreadyPublished, o.tag]).toEqual([true, 'updated']);
  });
  it('fails when npm fails', async () => {
    const publish = new FakeRegistry('1.0.0');
    publish.exit.publish = 1;
    await expect(publish.run('latest')).rejects.toThrow(/npm publish exited with 1/);
    const tag = new FakeRegistry('1.0.0');
    tag.versions.set('1.0.0', OURS); tag.exit.distTag = 1;
    await expect(tag.run('latest')).rejects.toThrow(/npm dist-tag add exited with 1/);
  });
  it('makes no change in a dry run', async () => {
    const r = new FakeRegistry('1.0.0');
    const o = await r.run('latest', { dryRun: true });
    expect(r.mutations).toEqual([]);
    expect(describeOutcome(o)).toBe('[dry run] would publish @lubomirklimes/character-runtime@1.0.0; latest would be set to 1.0.0 by the publication; registry would change.');
    const t = new FakeRegistry('1.0.0');
    t.versions.set('1.0.0', OURS);
    expect((await t.run('latest', { dryRun: true })).tag).toBe('updated');
    expect(t.mutations).toEqual([]);
  });
});

describe('registry reads', () => {
  const doc = { 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { integrity: OURS } } } };
  const respond = (status: number, body: unknown = doc) => ({ ok: status === 200, status, json: async () => body });
  it('retries transient failures and fails on others', async () => {
    let calls = 0;
    const flaky = async () => { calls++; if (calls === 1) throw new Error('ECONNRESET'); return calls === 2 ? respond(503) : calls === 3 ? respond(429) : respond(200); };
    const state = await fetchPackument('@lubomirklimes/character-runtime', { fetchImpl: flaky, sleep: async () => {} });
    expect([calls, state.versions.get('1.0.0'), state.tags.get('latest')]).toEqual([4, OURS, '1.0.0']);
    await expect(fetchPackument('x', { fetchImpl: async () => respond(404), sleep: async () => {} })).rejects.toThrow(/not on the registry/);
    await expect(fetchPackument('x', { fetchImpl: async () => respond(403), sleep: async () => {} })).rejects.toThrow(/HTTP 403/);
    await expect(fetchPackument('x', { fetchImpl: async () => respond(502), sleep: async () => {}, attempts: 3 })).rejects.toThrow(/unavailable after 3 attempts \(HTTP 502\)/);
    await expect(fetchPackument('x', { fetchImpl: async () => respond(200, { error: 'x' }), sleep: async () => {} })).rejects.toThrow(/unexpected document/);
  });
  it('reads versions with their integrity and the dist-tags', () => {
    const s = readPackument({ 'dist-tags': { latest: '1.0.0', odd: 5 }, versions: { '1.0.0': { dist: { integrity: OURS } }, '0.1.0': {} } });
    expect([...s.versions]).toEqual([['1.0.0', OURS], ['0.1.0', null]]);
    expect([...s.tags]).toEqual([['latest', '1.0.0']]);
  });
});
