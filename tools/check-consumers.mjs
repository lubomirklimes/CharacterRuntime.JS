// Verifies the published package as consumers see it: packs the built package (`npm pack`, run `npm run build` first), installs the
// tarball offline into a fresh project in the system temporary directory and runs independent consumers that import it only by its
// name: one Node.js consumer per entry (each with a record of the modules it resolved, checked against the entry's allowed folders), a
// TypeScript consumer compiled under NodeNext and Bundler resolution, and a Vite bundle of the browser-facing entries run in Chrome
// (PLAYWRIGHT_CHANNEL selects another channel, for example msedge). `--keep` keeps the temporary project for inspection.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const consumers = join(repo, 'tools', 'consumers');
const keep = process.argv.includes('--keep');
const channel = process.env.PLAYWRIGHT_CHANNEL ?? 'chrome';
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const isWindows = process.platform === 'win32';
const started = performance.now();
const results = [];

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const indent = (text) => text.trim().split(/\r?\n/).map((l) => '      ' + l).join('\n');
/** A comparable form of a file URL or path (Windows paths are case-insensitive). */
const norm = (s) => (isWindows ? s.toLowerCase() : s);

async function step(name, action) {
  const t = performance.now();
  try {
    const note = await action();
    results.push({ name, ok: true });
    console.log(`PASS  ${name} (${seconds(performance.now() - t)})${note ? ' - ' + note : ''}`);
    return true;
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`FAIL  ${name} (${seconds(performance.now() - t)})\n${indent(e instanceof Error ? e.message : String(e))}`);
    return false;
  }
}

/** Runs a program without a shell; throws with its output when it fails. */
function run(command, args, cwd, env = {}) {
  const r = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 180_000, env: { ...process.env, ...env }, windowsHide: true });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.error) throw new Error(`${command} ${args.join(' ')}: ${r.error.message}\n${output}`);
  if (r.status !== 0) throw new Error(`${basename(command)} ${args.join(' ')} exited with ${r.status}\n${output}`);
  return r.stdout;
}

/** Runs npm: through its CLI script when known (no shell), otherwise through the shell with quoted arguments. */
function npm(args, cwd) {
  const env = { npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' };
  const cli = [process.env.npm_execpath, join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((p) => p && p.endsWith('.js') && existsSync(p));
  if (cli) return run(process.execPath, [cli, ...args], cwd, env);
  const quote = (a) => (/^[\w@./:=-]+$/.test(a) ? a : isWindows ? `"${a}"` : `'${a}'`);
  const r = spawnSync(['npm', ...args.map(quote)].join(' '), { cwd, encoding: 'utf8', shell: true, timeout: 180_000, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`npm ${args.join(' ')} exited with ${r.status}\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

// ---------------------------------------------------------------- preflight

const entries = { '.': 'index', './browser': 'browser/index', './script': 'script/index', './pack': 'pack/index', './scriptpack': 'scriptpack/index' };
const missing = Object.values(entries).flatMap((e) => [`dist/${e}.js`, `dist/${e}.d.ts`]).filter((f) => !existsSync(join(repo, f)));
if (missing.length > 0) {
  console.log(`FAIL  preflight: the package is not built (missing ${missing.join(', ')}); run \`npm run build\` first`);
  process.exit(1);
}
const newestSource = (dir) => readdirSync(dir, { recursive: true }).map((f) => statSync(join(dir, f)).mtimeMs).reduce((a, b) => Math.max(a, b), 0);
if (newestSource(join(repo, 'src')) > statSync(join(repo, 'dist', 'index.js')).mtimeMs)
  console.log('note  src/ has changes newer than dist/: the check verifies the last build');

const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'character-runtime-consumers-')));
if (norm(root + sep).startsWith(norm(repo + sep))) throw new Error('the temporary directory is inside the repository');
const project = join(root, 'consumer');
const installed = join(project, 'node_modules', '@lubomirklimes', 'character-runtime');
const nodeEvalOutputs = {};

try {
  console.log(`consumer project: ${project}`);
  let tarball = null;
  const ready = await step('npm pack + offline install', () => {
    const [info] = JSON.parse(npm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], repo));
    tarball = join(root, info.filename);
    if (!existsSync(tarball)) throw new Error(`npm pack did not write ${tarball}`);
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'character-runtime-consumer', version: '1.0.0', private: true, type: 'module' }, null, 2));
    npm(['install', tarball, '--ignore-scripts', '--no-audit', '--no-fund', '--offline', '--no-save'], project);
    if (lstatSync(installed).isSymbolicLink()) throw new Error('the package was linked, not installed from the tarball');
    const installedPkg = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
    if (installedPkg.version !== pkg.version) throw new Error(`installed version ${installedPkg.version}, expected ${pkg.version}`);
    if (existsSync(join(installed, 'node_modules')) || existsSync(join(project, 'node_modules', '.bin')))
      throw new Error('the install brought dependencies or binaries');
    if (existsSync(join(installed, 'src')) || existsSync(join(installed, 'tests'))) throw new Error('sources or tests were installed');

    // the consumers and their inputs
    for (const f of readdirSync(consumers)) if (f.endsWith('.mjs')) cpSync(join(consumers, f), join(project, f));
    cpSync(join(consumers, 'browser'), join(project, 'browser'), { recursive: true });
    cpSync(join(consumers, 'types-consumer.ts.txt'), join(project, 'consumer.ts'));
    mkdirSync(join(project, 'inputs'));
    mkdirSync(join(project, 'logs'));
    const decode = (from, to) => writeFileSync(join(project, 'inputs', to), Buffer.from(readFileSync(join(repo, 'conformance', from), 'utf8'), 'base64'));
    decode('inputs/runtime.b64', 'runtime.acs');
    decode('pack/inputs/pack-basic.b64', 'pack-basic.charpack');
    return `${info.filename}, ${info.entryCount} files, ${(info.size / 1024).toFixed(0)} KiB packed`;
  });

  if (ready) {
    // ------------------------------------------------------------ Node.js consumers
    const packageUrl = norm(pathToFileURL(installed).href + '/');
    const repoUrl = norm(pathToFileURL(repo).href + '/');
    const nodeConsumers = [
      { name: 'runtime', entry: 'index.js', allowed: ['index.js', 'acs', 'core'] },
      { name: 'script', entry: 'script/index.js', allowed: ['index.js', 'acs', 'core', 'basic', 'script'] },
      { name: 'pack', entry: 'pack/index.js', allowed: ['index.js', 'acs', 'core', 'pack'] },
      { name: 'scriptpack', entry: 'scriptpack/index.js', allowed: ['index.js', 'acs', 'core', 'basic', 'script', 'pack', 'scriptpack'] },
    ];
    for (const c of nodeConsumers) {
      await step(`node consumer: ${c.name}`, () => {
        const log = join(project, 'logs', `${c.name}.log`);
        const stdout = run(process.execPath, ['--import', './register-import-log.mjs', `${c.name}.mjs`], project, { IMPORT_LOG: log });
        const evalLine = stdout.split(/\r?\n/).find((l) => l.startsWith('EVAL '));
        if (evalLine) nodeEvalOutputs[c.name] = evalLine.slice(5);
        const urls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(norm);
        const fromRepo = urls.filter((u) => u.startsWith(repoUrl));
        if (fromRepo.length > 0) throw new Error(`modules resolved from the repository instead of the package:\n${fromRepo.join('\n')}`);
        const modules = [...new Set(urls.filter((u) => u.startsWith(packageUrl)).map((u) => u.slice(packageUrl.length)))];
        const dist = modules.filter((m) => m.startsWith('dist/')).map((m) => m.slice(5));
        if (!dist.includes(c.entry)) throw new Error(`dist/${c.entry} was not loaded; loaded: ${modules.join(', ')}`);
        const outside = dist.filter((m) => !c.allowed.includes(m.split('/')[0]));
        if (outside.length > 0) throw new Error(`loaded modules outside ${c.allowed.join(', ')}:\n${outside.join('\n')}`);
        const last = stdout.trim().split(/\r?\n/).at(-1);
        return `${dist.length} package modules loaded (${[...new Set(dist.map((m) => m.split('/')[0]))].sort().join(', ')}); ${last}`;
      });
    }

    // ------------------------------------------------------------ TypeScript consumer
    const tsc = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');
    for (const [name, module, moduleResolution] of [['NodeNext', 'NodeNext', 'NodeNext'], ['Bundler', 'ESNext', 'Bundler']]) {
      await step(`typescript consumer: ${name}`, () => {
        const config = `tsconfig.${name.toLowerCase()}.json`;
        writeFileSync(join(project, config), JSON.stringify({
          compilerOptions: {
            target: 'ES2022', module, moduleResolution, lib: ['ES2022', 'DOM', 'DOM.Iterable'], strict: true, noEmit: true, skipLibCheck: false,
            types: [], verbatimModuleSyntax: true, isolatedModules: true, noUnusedLocals: true, exactOptionalPropertyTypes: true,
          },
          files: ['consumer.ts'],
        }, null, 2));
        run(process.execPath, [tsc, '-p', config], project);
        return `tsc ${JSON.parse(readFileSync(join(dirname(tsc), '..', 'package.json'), 'utf8')).version}, declarations checked (skipLibCheck off)`;
      });
    }

    // ------------------------------------------------------------ browser consumer
    await step(`browser consumer: Vite bundle in ${channel || 'bundled Chromium'}`, async () => {
      const vite = await import('vite');
      const browserDir = join(project, 'browser');
      const built = await vite.build({
        root: browserDir, configFile: false, logLevel: 'warn', base: '/',
        build: { outDir: 'out', emptyOutDir: true, target: 'es2022', reportCompressedSize: false, chunkSizeWarningLimit: 8192 },
      });
      const chunks = (Array.isArray(built) ? built : [built]).flatMap((b) => b.output).filter((o) => o.type === 'chunk');
      const ids = chunks.flatMap((c) => c.moduleIds).map((id) => norm(id.replace(/\\/g, '/')));
      const packageDir = norm(installed.replace(/\\/g, '/') + '/');
      const fromRepo = ids.filter((id) => id.startsWith(norm(repo.replace(/\\/g, '/') + '/')));
      if (fromRepo.length > 0) throw new Error(`bundled modules from the repository:\n${fromRepo.join('\n')}`);
      const bundled = new Set(ids.filter((id) => id.startsWith(packageDir)).map((id) => id.slice(packageDir.length)));
      // The binder is one class whose methods its part modules install: a bundler that drops a part (for example because of
      // `sideEffects: false` and constant-folded imports) breaks every bind at run time.
      const parts = readdirSync(join(installed, 'dist', 'basic', 'binding')).filter((f) => /^binder-.+\.js$/.test(f)).map((f) => `dist/basic/binding/${f}`);
      const dropped = parts.filter((p) => !bundled.has(p));
      const issues = dropped.length > 0 ? [`the bundle dropped the binder parts ${dropped.join(', ')}`] : [];
      const size = chunks.reduce((n, c) => n + c.code.length, 0);

      const files = { '/': join(browserDir, 'out', 'index.html') };
      const server = createServer((request, response) => {
        const path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
        const file = files[path] ?? (path.startsWith('/inputs/') ? join(project, path) : join(browserDir, 'out', path));
        const inside = norm(resolve(file)).startsWith(norm(project + sep));
        if (!inside || !existsSync(file) || !statSync(file).isFile()) {
          response.writeHead(404).end();
          return;
        }
        const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css' };
        response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
      });
      await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
      const { chromium } = await import('@playwright/test');
      const browser = await chromium.launch({ channel: channel || undefined, headless: true });
      try {
        const page = await browser.newPage();
        const problems = [];
        page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`console ${m.type()}: ${m.text()}`); });
        page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
        page.on('response', (r) => { if (r.status() >= 400) problems.push(`HTTP ${r.status()} ${r.url()}`); });
        await page.goto(`http://127.0.0.1:${server.address().port}/`);
        await page.waitForFunction(() => window.consumerResult !== undefined, null, { timeout: 60_000 });
        const result = await page.evaluate(() => window.consumerResult);
        const failures = [...issues, ...result.failures, ...problems];
        if (result.eval !== undefined && nodeEvalOutputs.script !== undefined && JSON.stringify(result.eval) !== nodeEvalOutputs.script)
          failures.push(`the evaluation differs from Node.js: ${JSON.stringify(result.eval)} vs ${nodeEvalOutputs.script}`);
        if (!result.ok || failures.length > 0) throw new Error(failures.join('\n'));
        return `${browser.version()}; ${result.checks.length} checks, evaluation identical to Node.js; bundle ${(size / 1024).toFixed(0)} KiB`
          + ` from ${bundled.size} package modules`;
      } finally {
        await browser.close();
        server.close();
      }
    });
  }
} finally {
  if (keep) console.log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'}  consumers: ${results.length - failed} passed, ${failed} failed in ${seconds(performance.now() - started)}`);
process.exitCode = failed === 0 ? 0 : 1;
