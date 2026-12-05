// The portable distribution of the CharacterPlayer.Simple sample: one self-contained folder (and a ZIP of it, for a future GitHub
// Release) that runs from any static HTTP server without npm or build tools. Every reference in it is a local relative path.
//
//   node tools/standalone/build-sample.mjs [directory]   (default artifacts/sample)
//
// Builds the standalone bundles first (artifacts/standalone), then writes
//   <directory>/CharacterPlayer.Simple/          index.html, styles.css, main.js, character-runtime.min.js, PandaDemo.acs, README.md,
//                                                LICENSE, CHARACTER.md
//   <directory>/CharacterPlayer.Simple-<version>.zip   the same files below CharacterPlayer.Simple/, deterministic (fixed dates, sorted)
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isLocal, readZip, references, SAMPLE_DIRECTORY, SIMPLE_FILES, SIMPLE_NAME, writeZip } from '../release/release-assets.mjs';
import { buildStandalone } from './build-standalone.mjs';

// The release tooling (tools/release/release-assets.mjs) defines the distribution and checks it; this script builds it.
export { isLocal, references };
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const SAMPLE_NAME = SIMPLE_NAME;
export const DEFAULT_SAMPLE_DIRECTORY = SAMPLE_DIRECTORY;
const SAMPLE = join(ROOT, 'samples', SAMPLE_NAME);
const BUNDLE = 'character-runtime.min.js';
/** The repository page loads the bundle from the build output; the distributed page loads it from its own folder. */
const REPOSITORY_BUNDLE_SRC = `../../artifacts/standalone/${BUNDLE}`;
/** The distributed files, in archive order. */
export const SAMPLE_FILES = SIMPLE_FILES;

export const zipName = (version) => `${SAMPLE_NAME}-${version}.zip`;

function files(version, homepage, bundle) {
  const read = (path) => readFileSync(join(SAMPLE, path));
  const html = read('index.html').toString('utf8');
  if (!html.includes(`src="${REPOSITORY_BUNDLE_SRC}"`)) throw new Error(`index.html no longer loads ${REPOSITORY_BUNDLE_SRC}.`);
  const fill = (text) => text.replaceAll('{{version}}', version).replaceAll('{{homepage}}', homepage);
  const out = new Map([
    ['CHARACTER.md', read('CHARACTER.md')],
    ['LICENSE', readFileSync(join(ROOT, 'LICENSE'))],
    ['PandaDemo.acs', read('PandaDemo.acs')],
    ['README.md', Buffer.from(fill(read('distribution/README.md').toString('utf8')), 'utf8')],
    [BUNDLE, bundle],
    ['index.html', Buffer.from(html.replace(`src="${REPOSITORY_BUNDLE_SRC}"`, `src="${BUNDLE}"`), 'utf8')],
    ['main.js', read('main.js')],
    ['styles.css', read('styles.css')],
  ]);
  // Every page, style and script reference must name a file of the distribution.
  for (const name of ['index.html', 'main.js', 'styles.css']) {
    for (const ref of references(out.get(name).toString('utf8'))) {
      if (!isLocal(ref)) throw new Error(`${name} refers to ${ref}, which is not a local relative path.`);
      if (!ref.startsWith('data:') && !out.has(ref.replace(/^\.\//, ''))) throw new Error(`${name} refers to ${ref}, which is not distributed.`);
    }
  }
  return out;
}

/** Builds the bundles, the sample folder and its ZIP; returns their paths, the files and the ZIP size. */
export async function buildSample(directory = join(ROOT, DEFAULT_SAMPLE_DIRECTORY), { bundleDirectory } = {}) {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const standalone = await buildStandalone(bundleDirectory);
  const content = files(pkg.version, pkg.homepage, readFileSync(join(standalone.directory, BUNDLE)));
  const folder = join(directory, SAMPLE_NAME);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  for (const [name, bytes] of content) writeFileSync(join(folder, name), bytes);
  const zip = Buffer.from(writeZip(SAMPLE_FILES.map((name) => [`${SAMPLE_NAME}/${name}`, content.get(name)])));
  const zipPath = join(directory, zipName(pkg.version));
  writeFileSync(zipPath, zip);
  // Read back: the archive holds exactly the folder's files, byte for byte.
  const entries = readZip(zip);
  if ([...entries.keys()].join() !== SAMPLE_FILES.map((n) => `${SAMPLE_NAME}/${n}`).join()) throw new Error('The ZIP inventory is wrong.');
  for (const name of SAMPLE_FILES) if (!entries.get(`${SAMPLE_NAME}/${name}`).equals(content.get(name))) throw new Error(`${name} differs in the ZIP.`);
  return {
    folder, zip: zipPath, zipBytes: zip.length, version: pkg.version,
    files: Object.fromEntries(SAMPLE_FILES.map((name) => [name, content.get(name).length])), bundles: standalone.files,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await buildSample(process.argv[2] ? resolve(process.argv[2]) : undefined);
  console.log(`${SAMPLE_NAME} ${report.version} in ${relative(ROOT, report.folder)}:`);
  for (const [name, bytes] of Object.entries(report.files)) console.log(`  ${name.padEnd(26)} ${String(bytes).padStart(9)} B`);
  console.log(`${relative(ROOT, report.zip)}: ${report.zipBytes} B (${(report.zipBytes / 1024 / 1024).toFixed(2)} MiB)`);
}
