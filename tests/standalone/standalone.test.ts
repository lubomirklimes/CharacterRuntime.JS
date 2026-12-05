import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as browserEntry from '../../src/browser/index.js';
import { BROWSER_FILES, BROWSER_NAME, browserArchive, bundleExports, readZip, verifyBrowserDistribution } from '../../tools/release/release-assets.mjs';
import { BUNDLES, buildStandalone, DEFAULT_DIRECTORY, GLOBAL_NAME, type StandaloneReport } from '../../tools/standalone/build-standalone.mjs';
import { simpleCharacter } from '../helpers/simple-character.js';

// The standalone browser distribution: per format (IIFE for a classic script tag, ES module) a readable and a minified file with exactly
// the public `./browser` entry point, built from the repository sources without Node.js or other external modules, with the license
// notice; and the CharacterPlayer.Simple sample that uses it.
let directory: string;
let report: StandaloneReport;
const text: Record<string, string> = {};
const iife = BUNDLES.filter((b) => b.format === 'iife').map((b) => b.file);
const esm = BUNDLES.filter((b) => b.format === 'es').map((b) => b.file);

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'character-runtime-standalone-'));
  report = await buildStandalone(directory);
  for (const { file } of BUNDLES) text[file] = readFileSync(join(directory, file), 'utf8');
}, 120_000);

afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** Runs an IIFE bundle as a classic script in a fresh context without DOM or Node.js globals and returns its global. */
function evaluateScript(code: string): Record<string, any> {
  const context: Record<string, any> = {};
  runInNewContext(code, context, { filename: 'bundle.js' });
  return context[GLOBAL_NAME];
}

const importModule = (file: string): Promise<Record<string, any>> => import(/* @vite-ignore */ pathToFileURL(join(directory, file)).href);
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
const namespaces = async () => [
  ...iife.map((file) => [file, evaluateScript(text[file]!)] as const),
  ...(await Promise.all(esm.map(async (file) => [file, await importModule(file)] as const))),
];

describe('standalone browser bundles', () => {
  it('writes readable and minified IIFE and ES module bundles with their sizes', () => {
    expect(BUNDLES.map((b) => b.file)).toEqual(['character-runtime.js', 'character-runtime.min.js', 'character-runtime.esm.js', 'character-runtime.esm.min.js']);
    expect(Object.keys(report.files)).toEqual(BUNDLES.map((b) => b.file));
    for (const [plain, minified] of [iife, esm]) {
      expect(report.files[minified!]!.bytes).toBeLessThan(report.files[plain!]!.bytes * 0.7);
      expect(report.files[minified!]!.gzip).toBeLessThan(report.files[minified!]!.bytes);
    }
    for (const { file } of BUNDLES) expect(Buffer.byteLength(text[file]!)).toBe(report.files[file]!.bytes);
  });

  it('starts each bundle with the version and the complete MIT license', () => {
    const version = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
    for (const { file } of BUNDLES) {
      expect(text[file]!.startsWith(`/*! CharacterRuntime.JS ${version} `), file).toBe(true);
      const header = text[file]!.slice(0, text[file]!.indexOf('*/'));
      expect(header, file).toContain('MIT License');
      expect(header, file).toContain('Copyright (c) 2026 Lubomir Klimes');
      expect(header, file).toContain('The above copyright notice and this permission notice shall be included');
    }
  });

  it('bundles only the browser entry point and the portable runtime from the repository sources', () => {
    expect(report.modules.length).toBeGreaterThan(10);
    expect(report.modules).toContain('src/browser/index.ts');
    for (const id of report.modules) expect(id, id).toMatch(/^src\/(index|acs\/|core\/|browser\/)/);
  });

  it('needs no module loader, Node.js module or import', () => {
    for (const { file, format } of BUNDLES) {
      const body = code(text[file]!);
      expect(body, file).not.toMatch(/\bimport\s*[\s{*'"(]|import\.meta|\brequire\s*\(|\bprocess\.|node:|__dirname/);
      if (format === 'iife') {
        expect(body, file).not.toMatch(/\bexport\s*\{|\bexport\s+[*\w]/);
        expect(body.trimStart(), file).toMatch(new RegExp(`^var ${GLOBAL_NAME}\\s*=`));
      } else {
        expect(body.trimEnd(), file).toMatch(/\bexport\s*\{[^}]*\};?$/);
      }
    }
  });

  it('exposes exactly the exports of the ./browser entry point (IIFE as the global CharacterRuntime)', async () => {
    const expected = Object.keys(browserEntry).sort();
    for (const [file, namespace] of await namespaces()) {
      expect(namespace, file).toBeTypeOf('object');
      expect(Object.keys(namespace).sort(), file).toEqual(expected);
      for (const key of expected) expect(typeof namespace[key], `${file} ${key}`).toBe(typeof (browserEntry as Record<string, unknown>)[key]);
    }
  });

  it('runs the runtime from every bundle: decodes a character and plays an animation', async () => {
    const bytes = simpleCharacter();
    for (const [file, R] of await namespaces()) {
      const clock = new R.ManualClock();
      const agent = new R.CharacterAgent(R.CharacterSource.fromBytes(bytes, 'simple.acs'), { clock, idle: false });
      expect(agent.animations, file).toEqual(['Show', 'Greet', 'Happy', 'Wave', 'Idle']);
      const events: string[] = [];
      agent.on((e: { type: string; animationName?: string }) => e.type === 'animation-started' && events.push(e.animationName!));
      agent.show();
      const greet = agent.play('Greet');
      for (let t = 0; t <= 4000; t += 50) {
        clock.advance(50);
        agent.advance();
      }
      expect(greet.status, file).toBe('completed');
      expect(events, file).toEqual(['Show', 'Greet']);
      expect(agent.composeFrame().width, file).toBe(64);
      agent.dispose();
    }
  });

  it('packs the browser distribution of the release deterministically, and its validator reads the complete public API', () => {
    const version = JSON.parse(readFileSync('package.json', 'utf8')).version as string;
    const archive = browserArchive(process.cwd(), version, directory);
    expect(Buffer.from(browserArchive(process.cwd(), version, directory)).equals(Buffer.from(archive))).toBe(true);
    const files = readZip(archive);
    expect([...files.keys()]).toEqual(BROWSER_FILES.map((name) => `${BROWSER_NAME}/${name}`));
    for (const { file } of BUNDLES) expect(Buffer.from(files.get(`${BROWSER_NAME}/${file}`)!).toString('utf8'), file).toBe(text[file]);
    expect(Buffer.from(files.get(`${BROWSER_NAME}/LICENSE`)!).equals(readFileSync('LICENSE'))).toBe(true);
    expect(verifyBrowserDistribution(archive, version).exports).toBe(Object.keys(browserEntry).length);
    for (const { file, format } of BUNDLES) expect(bundleExports(text[file]!.slice(text[file]!.indexOf('*/') + 2), format), file).toEqual(Object.keys(browserEntry).sort());
  });
});

describe('CharacterPlayer.Simple sample', () => {
  const dir = 'samples/CharacterPlayer.Simple';
  const html = readFileSync(join(dir, 'index.html'), 'utf8');
  const main = readFileSync(join(dir, 'main.js'), 'utf8');

  it('loads the built minified bundle from the build output, then its own script, with plain script tags', () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map((m) => m[1]!.trim());
    expect(scripts).toEqual([`src="../../${DEFAULT_DIRECTORY}/character-runtime.min.js"`, 'src="main.js"']);
    expect(html).not.toMatch(/type="module"|importmap|<script>[^<]/);
  });

  it('uses only the global namespace and public members of the browser entry point', () => {
    expect(code(main)).not.toMatch(/\bimport\b|\brequire\s*\(|\bexport\b/);
    const used = [...main.matchAll(new RegExp(`\\b${GLOBAL_NAME}\\.(\\w+)`, 'g'))].map((m) => m[1]!);
    expect(used).toEqual(['BrowserCharacterHost']);
    const host = browserEntry.BrowserCharacterHost.prototype as unknown as Record<string, unknown>;
    for (const member of ['load', 'onPointer']) expect(typeof host[member], member).toBe('function');
  });

  it('includes the compiled Panda Demo character, documented apart from the SDK license', () => {
    expect(main).toContain("const CHARACTER_URL = 'PandaDemo.acs';");
    const bytes = readFileSync(join(dir, 'PandaDemo.acs'));
    const sha = createHash('sha256').update(bytes).digest('hex');
    const doc = readFileSync(join(dir, 'CHARACTER.md'), 'utf8');
    expect(doc).toContain(sha);
    expect(doc).toContain('not** covered by the MIT License');
    const agent = new browserEntry.CharacterAgent(browserEntry.CharacterSource.fromBytes(bytes), { clock: new browserEntry.ManualClock(), idle: false });
    expect(agent.animations).toEqual(['Idle', 'Blink', 'Greet', 'Wave', 'Happy', 'Goodbye']);
    agent.dispose();
  });

  it('keeps other character files and the build output out of the sample folder in version control', () => {
    expect(readFileSync(join(dir, '.gitignore'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'))).toEqual(['*.acs', '!PandaDemo.acs']);
    expect(readFileSync('.gitignore', 'utf8').split(/\r?\n/)).toContain('artifacts/');
  });
});
