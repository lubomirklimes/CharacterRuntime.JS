// Packs the package (npm pack --dry-run) and checks its contents: built ES modules and declarations plus the documents only, every export
// target present, and for every export its import graph: no module outside the export's allowed folders, no Node.js or other
// non-relative import anywhere, no DOM global in a portable module (a heuristic scan of the code without comments and strings), and every
// side-effect-only import kept by the package's `sideEffects` list.
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const [info] = JSON.parse(execSync('npm pack --dry-run --json --ignore-scripts', { encoding: 'utf8' }));
const files = info.files.map((f) => f.path.replace(/\\/g, '/'));
const packed = new Set(files);
const problems = [];
for (const file of files) {
  if (!/^(dist\/.+\.(js|d\.ts)|README\.md|LICENSE|THIRD-PARTY-NOTICES\.md|package\.json)$/.test(file)) problems.push(`unexpected file in the package: ${file}`);
}
for (const required of ['README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md'])
  if (!packed.has(required)) problems.push(`missing from the package: ${required}`);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (pkg.license !== 'MIT') problems.push('package.json license is not MIT');
if (Object.keys(pkg.dependencies ?? {}).length > 0) problems.push(`unexpected runtime dependencies: ${Object.keys(pkg.dependencies).join(', ')}`);
// No local development paths in the published code.
for (const file of files.filter((f) => f.startsWith('dist/')))
  if (/[A-Za-z]:[\\/](Agent|Users)[\\/]|\/home\/|file:\/\/\//.test(readFileSync(file, 'utf8'))) problems.push(`local path in ${file}`);
for (const [entry, target] of Object.entries(pkg.exports)) {
  for (const path of typeof target === 'string' ? [target] : Object.values(target)) {
    if (!packed.has(path.replace(/^\.\//, ''))) problems.push(`export ${entry} points to ${path}, which is not packed`);
  }
}

// The folders (below dist/) each export may not reach; contracts: basic depends on nothing else, pack on acs/core only, script on basic
// and core, scriptpack on script and pack, browser on core only.
const forbidden = {
  '.': ['basic', 'script', 'pack', 'scriptpack', 'browser'],
  './browser': ['basic', 'script', 'pack', 'scriptpack'],
  './pack': ['basic', 'script', 'scriptpack', 'browser'],
  './script': ['pack', 'scriptpack', 'browser'],
  './scriptpack': ['browser'],
};
const portableExports = ['.', './pack', './script', './scriptpack'];

/** The code of a module without comments, string and template literals (a heuristic: regular expression literals are not parsed). */
function code(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 1; out += ' '; continue; }
    if (c === '\'' || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) { if (text[j] === '\\') j++; j++; }
      i = j;
      out += '""';
      continue;
    }
    out += c;
  }
  return out;
}

/** Every module specifier of an ES module: static imports and re-exports, side-effect imports, dynamic imports with a literal. */
function specifiers(text) {
  const result = [];
  for (const m of text.matchAll(/\b(?:import|export)\s+(?:type\s+)?[\w*${}\s,]*?\bfrom\s*(['"])([^'"]+)\1/g)) result.push({ spec: m[2], sideEffect: false });
  for (const m of text.matchAll(/(?:^|[;\n])\s*import\s*(['"])([^'"]+)\1/g)) result.push({ spec: m[2], sideEffect: true });
  for (const m of text.matchAll(/\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) result.push({ spec: m[2], sideEffect: false });
  return result;
}

const domGlobals = ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLCanvasElement',
  'CanvasRenderingContext2D', 'requestAnimationFrame', 'cancelAnimationFrame', 'AudioContext', 'webkitAudioContext', 'speechSynthesis',
  'SpeechSynthesisUtterance', 'XMLHttpRequest', 'Image', 'OffscreenCanvas', 'ImageData', 'process', 'require', 'Buffer', '__dirname'];
const domPattern = new RegExp(`(?<![\\w$.])(?:${domGlobals.join('|')})(?![\\w$])(?!\\s*:)`, 'g');

/** True when the module declares the name itself (a binding, parameter, class member or method), so it is not the global. */
function declares(text, name) {
  return new RegExp(String.raw`\b(?:const|let|var|function|class)\s+${name}\b|[(,]\s*${name}\s*[,)=]|^\s*(?:static\s+|async\s+|get\s+|set\s+)*${name}\s*[;(=]`
    + String.raw`|\{[^}]*\b${name}\b[^}]*\}\s*=`, 'm').test(text);
}

const sideEffectPatterns = (Array.isArray(pkg.sideEffects) ? pkg.sideEffects : []).map((p) =>
  new RegExp('^' + p.replace(/^\.\//, '').replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$'));
if (pkg.sideEffects !== false && !Array.isArray(pkg.sideEffects)) problems.push('package.json sideEffects is neither false nor a list');
for (const [i, p] of sideEffectPatterns.entries())
  if (!files.some((f) => p.test(f))) problems.push(`sideEffects entry ${pkg.sideEffects[i]} matches no packed file`);

const scanned = new Map();
function scan(file) {
  if (scanned.has(file)) return scanned.get(file);
  const text = readFileSync(file, 'utf8');
  const stripped = code(text);
  const entry = { imports: [], dom: [] };
  scanned.set(file, entry);
  for (const { spec, sideEffect } of specifiers(text)) {
    if (!spec.startsWith('.')) {
      problems.push(`${file} imports '${spec}' (only relative imports are allowed${spec.startsWith('node:') ? '; no Node.js modules' : ''})`);
      continue;
    }
    const target = normalize(join(dirname(file), spec)).replace(/\\/g, '/');
    if (!packed.has(target)) problems.push(`${file} imports ${spec}, which is not packed`);
    if (sideEffect && !sideEffectPatterns.some((p) => p.test(target)))
      problems.push(`${file} imports ${spec} for its side effects only, but sideEffects does not keep ${target}`);
    entry.imports.push(target);
  }
  for (const m of stripped.matchAll(domPattern)) if (!declares(stripped, m[0])) entry.dom.push(m[0]);
  return entry;
}

// Every packed module is scanned for non-relative imports.
for (const file of files.filter((f) => f.endsWith('.js'))) scan(file);

const summary = [];
for (const [entry, target] of Object.entries(pkg.exports)) {
  if (entry === './package.json') continue;
  const start = (typeof target === 'string' ? target : target.default).replace(/^\.\//, '');
  if (!existsSync(start)) continue; // reported above
  const seen = new Set();
  const stack = [start];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const folder = file.split('/')[1];
    if ((forbidden[entry] ?? []).includes(folder)) problems.push(`export ${entry} reaches ${file}`);
    const scannedFile = scan(file);
    if (portableExports.includes(entry) && scannedFile.dom.length > 0)
      problems.push(`export ${entry} is portable but ${file} uses ${[...new Set(scannedFile.dom)].join(', ')}`);
    stack.push(...scannedFile.imports);
  }
  summary.push(`${entry} ${seen.size}`);
}

console.log(`${info.name}@${info.version}: ${files.length} files, ${info.size} bytes packed, ${info.unpackedSize} bytes unpacked; modules per export: ${summary.join(', ')}`);
if (problems.length > 0) {
  for (const p of [...new Set(problems)]) console.error(p);
  process.exit(1);
}
