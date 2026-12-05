// The standalone browser distribution of CharacterRuntime.JS: the public `./browser` entry point (src/browser/index.ts, which re-exports
// the portable runtime) bundled by Vite into single files a web page can use without npm or a bundler:
//
//   character-runtime.js / .min.js           IIFE for a classic <script> tag; defines the global `CharacterRuntime`
//   character-runtime.esm.js / .esm.min.js   ES module for <script type="module">: import * as CharacterRuntime from '...'
//
// Nothing is reimplemented: the bundles are the same modules the npm package ships, each with the license notice in front.
//
//   node tools/standalone/build-standalone.mjs [directory]   (default artifacts/standalone)
//
// Prints the sizes (bytes, gzip). The files are build output, outside the samples and outside the npm package.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const GLOBAL_NAME = 'CharacterRuntime';
export const DEFAULT_DIRECTORY = 'artifacts/standalone';
export const ENTRY = 'src/browser/index.ts';
/** Every bundle: its file name, Rollup format and whether it is minified. */
export const BUNDLES = [
  { file: 'character-runtime.js', format: 'iife', minify: false },
  { file: 'character-runtime.min.js', format: 'iife', minify: true },
  { file: 'character-runtime.esm.js', format: 'es', minify: false },
  { file: 'character-runtime.esm.min.js', format: 'es', minify: true },
];
/** Sources reproduced under third-party terms (THIRD-PARTY-NOTICES.md); the browser entry point must not reach them. */
const THIRD_PARTY = ['src/basic/values/fdlibm.ts', 'src/basic/values/unicode-case-mapping.ts'];

/** The notice in front of every bundle: the package, its version and the complete MIT license text. */
export function banner(format = 'iife') {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const license = readFileSync(join(ROOT, 'LICENSE'), 'utf8').replace(/\r\n/g, '\n').trim();
  const kind = format === 'es' ? 'ES module' : `global \`${GLOBAL_NAME}\``;
  return `/*! CharacterRuntime.JS ${pkg.version} — standalone browser bundle (${kind})\n`
    + ` * ${pkg.homepage}\n *\n`
    + license.split('\n').map((line) => (line ? ` * ${line}` : ' *')).join('\n')
    + '\n */\n';
}

async function bundle({ file, format, minify }) {
  const { build, transformWithEsbuild } = await import('vite');
  // Vite keeps the whitespace of minified ES-format libraries; that variant is built readable and minified by esbuild afterwards.
  const minifyAfter = minify && format === 'es';
  const result = await build({
    configFile: false,
    root: ROOT,
    logLevel: 'silent',
    build: {
      write: false,
      target: 'es2022',
      minify: minify && !minifyAfter ? 'esbuild' : false,
      sourcemap: false,
      reportCompressedSize: false,
      lib: { entry: join(ROOT, ENTRY), name: GLOBAL_NAME, formats: [format], fileName: () => file },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
  if (outputs.length !== 1 || outputs[0].type !== 'chunk') throw new Error(`Expected one bundle, got ${outputs.map((o) => o.fileName).join(', ')}.`);
  const chunk = outputs[0];
  const modules = chunk.moduleIds.map((id) => relative(ROOT, id).replace(/\\/g, '/')).filter((id) => !id.startsWith('\0'));
  const outside = modules.filter((id) => !id.startsWith('src/'));
  if (outside.length > 0) throw new Error(`The bundle contains modules outside src/: ${outside.join(', ')}.`);
  const noticed = modules.filter((id) => THIRD_PARTY.includes(id));
  if (noticed.length > 0) throw new Error(`The bundle contains third-party material that needs its notice: ${noticed.join(', ')}.`);
  if (chunk.imports.length > 0 || chunk.dynamicImports.length > 0) throw new Error(`The bundle imports ${[...chunk.imports, ...chunk.dynamicImports].join(', ')}.`);
  let code = chunk.code;
  if (minifyAfter) code = (await transformWithEsbuild(code, file, { minify: true, format: 'esm', target: 'es2022', legalComments: 'none' })).code;
  return { code: banner(format) + code.replace(/^\s+/, ''), modules };
}

/** Builds every bundle into `directory`; returns their sizes and the bundled modules. */
export async function buildStandalone(directory = join(ROOT, DEFAULT_DIRECTORY)) {
  mkdirSync(directory, { recursive: true });
  const report = { directory, files: {}, modules: [] };
  for (const spec of BUNDLES) {
    const { code, modules } = await bundle(spec);
    const bytes = Buffer.from(code, 'utf8');
    writeFileSync(join(directory, spec.file), bytes);
    report.files[spec.file] = { bytes: bytes.length, gzip: gzipSync(bytes, { level: 9 }).length };
    report.modules = modules;
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = await buildStandalone(process.argv[2] ? resolve(process.argv[2]) : undefined);
  const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;
  console.log(`Standalone browser bundles (${report.modules.length} modules) in ${relative(ROOT, report.directory) || '.'}:`);
  for (const [name, size] of Object.entries(report.files))
    console.log(`  ${name.padEnd(30)} ${String(size.bytes).padStart(8)} B (${kib(size.bytes).padStart(9)}), gzip ${String(size.gzip).padStart(6)} B (${kib(size.gzip)})`);
}
