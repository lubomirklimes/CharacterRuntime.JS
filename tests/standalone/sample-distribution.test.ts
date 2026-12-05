import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CharacterAgent, CharacterSource, ManualClock } from '../../src/index.js';
import { readZip, verifySimpleSample } from '../../tools/release/release-assets.mjs';
import { buildSample, isLocal, references, SAMPLE_FILES, SAMPLE_NAME, zipName, type SampleReport } from '../../tools/standalone/build-sample.mjs';

// The portable CharacterPlayer.Simple distribution: a self-contained folder and its ZIP with only local relative references.
let directory: string;
let report: SampleReport;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'character-player-simple-'));
  report = await buildSample(join(directory, 'sample'), { bundleDirectory: join(directory, 'standalone') });
}, 120_000);

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const version = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
const distributed = (name: string) => readFileSync(join(report.folder, name));

describe('CharacterPlayer.Simple distribution', () => {
  it('writes exactly the sample files, the bundle, the character and the notices', () => {
    expect([...SAMPLE_FILES].sort()).toEqual(['CHARACTER.md', 'LICENSE', 'PandaDemo.acs', 'README.md', 'character-runtime.min.js', 'index.html', 'main.js', 'styles.css']);
    expect(readdirSync(report.folder).sort()).toEqual([...SAMPLE_FILES].sort());
    expect(distributed('character-runtime.min.js').equals(readFileSync(join(directory, 'standalone', 'character-runtime.min.js')))).toBe(true);
    expect(distributed('PandaDemo.acs').equals(readFileSync('samples/CharacterPlayer.Simple/PandaDemo.acs'))).toBe(true);
    expect(distributed('LICENSE').equals(readFileSync('LICENSE'))).toBe(true);
    for (const name of ['main.js', 'styles.css', 'CHARACTER.md']) expect(distributed(name).equals(readFileSync(join('samples/CharacterPlayer.Simple', name))), name).toBe(true);
  });

  it('loads the bundle from its own folder and refers only to distributed files by relative paths', () => {
    const html = distributed('index.html').toString('utf8');
    expect([...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]!.trim())).toEqual(['src="character-runtime.min.js"', 'src="main.js"']);
    for (const name of ['index.html', 'main.js', 'styles.css']) {
      for (const ref of references(distributed(name).toString('utf8'))) {
        expect(isLocal(ref), `${name}: ${ref}`).toBe(true);
        if (!ref.startsWith('data:')) expect(SAMPLE_FILES, `${name}: ${ref}`).toContain(ref);
      }
    }
    expect(references(distributed('main.js').toString('utf8'))).toEqual(['PandaDemo.acs']);
    for (const name of ['index.html', 'main.js', 'styles.css', 'character-runtime.min.js']) expect(distributed(name).toString('utf8'), name).not.toMatch(/\.\.\/|artifacts\/|[A-Za-z]:\\|file:\/\//);
    for (const name of ['README.md', 'CHARACTER.md']) expect(distributed(name).toString('utf8'), name).not.toMatch(/\.\.\/|artifacts\/|samples\//);
  });

  it('recognises non-local references', () => {
    for (const ref of ['../x.js', '/x.js', 'https://example.com/x.js', '//cdn/x.js', 'a/../../x.js', 'C:\\x.js']) expect(isLocal(ref), ref).toBe(false);
    for (const ref of ['x.js', './x.js', 'sub/x.acs', 'data:,']) expect(isLocal(ref), ref).toBe(true);
  });

  it('has a filled-in README that names every file and keeps the character apart from the MIT License', () => {
    const readme = distributed('README.md').toString('utf8');
    expect(readme).not.toContain('{{');
    expect(readme).toContain(`CharacterRuntime.JS ${version}`);
    for (const name of SAMPLE_FILES.filter((n) => n !== 'README.md')) expect(readme, name).toContain(`\`${name}\``);
    expect(distributed('CHARACTER.md').toString('utf8')).toContain('not** covered by the MIT License');
  });

  it('archives the folder below CharacterPlayer.Simple/, byte for byte and deterministically', async () => {
    expect(report.zip).toBe(join(directory, 'sample', zipName(version)));
    expect(zipName(version)).toBe(`CharacterPlayer.Simple-${version}.zip`);
    const zip = readFileSync(report.zip);
    expect(zip.length).toBe(report.zipBytes);
    const entries = readZip(zip);
    expect([...entries.keys()]).toEqual(SAMPLE_FILES.map((name) => `${SAMPLE_NAME}/${name}`));
    for (const name of SAMPLE_FILES) expect(Buffer.from(entries.get(`${SAMPLE_NAME}/${name}`)!).equals(distributed(name)), name).toBe(true);
    const again = await buildSample(join(directory, 'again'), { bundleDirectory: join(directory, 'standalone') });
    expect(readFileSync(again.zip).equals(zip)).toBe(true);
  }, 120_000);

  it('passes the release validator with the finalized six-animation Panda Demo and its documented checksum', () => {
    const zip = readFileSync(report.zip);
    const sha = createHash('sha256').update(distributed('PandaDemo.acs')).digest('hex');
    expect(verifySimpleSample(zip, version)).toEqual({ files: SAMPLE_FILES.length, characterSha256: sha });
    const agent = new CharacterAgent(CharacterSource.fromBytes(distributed('PandaDemo.acs')), { clock: new ManualClock(), idle: false });
    expect(agent.animations).toEqual(['Idle', 'Blink', 'Greet', 'Wave', 'Happy', 'Goodbye']);
    expect(Object.fromEntries([...agent.character.states.entries()].map(([state, names]) => [state, [...names]])))
      .toEqual({ Showing: ['Greet'], Hiding: ['Goodbye'], IdlingLevel1: ['Idle', 'Blink'] });
    expect([agent.character.width, agent.character.height]).toEqual([512, 512]);
    expect(agent.character.names.map((n) => [n.name, n.description])).toEqual([['Panda Demo', 'A small animated panda demonstrating CharacterRuntime.']]);
    agent.dispose();
    const notice = distributed('CHARACTER.md').toString('utf8');
    expect(notice).not.toMatch(/preview|unapproved|diagnostic/i);
    expect(notice).toMatch(/approved/i);
  });
});
