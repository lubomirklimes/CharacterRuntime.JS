// Packs the package (npm pack --dry-run) and checks its contents: built ES modules and declarations only, every export target present,
// and a portable entry point that loads no browser adapter.
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const [info] = JSON.parse(execSync('npm pack --dry-run --json --ignore-scripts', { encoding: 'utf8' }));
const files = info.files.map((f) => f.path.replace(/\\/g, '/'));
const problems = [];
for (const file of files) {
  if (!/^(dist\/.+\.(js|d\.ts)|README\.md|LICENSE|package\.json)$/.test(file)) problems.push(`unexpected file in the package: ${file}`);
}
for (const required of ['README.md', 'LICENSE', 'dist/index.js', 'dist/index.d.ts', 'dist/browser/index.js', 'dist/browser/index.d.ts'])
  if (!files.includes(required)) problems.push(`missing from the package: ${required}`);
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (pkg.license !== 'MIT') problems.push('package.json license is not MIT');
if (Object.keys(pkg.dependencies ?? {}).length > 0) problems.push(`unexpected runtime dependencies: ${Object.keys(pkg.dependencies).join(', ')}`);
// No local development paths in the published code.
for (const file of files.filter((f) => f.startsWith('dist/')))
  if (/[A-Za-z]:[\\/](Agent|Users)[\\/]|\/home\/|file:\/\/\//.test(readFileSync(file, 'utf8'))) problems.push(`local path in ${file}`);
for (const [entry, target] of Object.entries(pkg.exports)) {
  for (const path of typeof target === 'string' ? [target] : Object.values(target)) {
    if (!files.includes(path.replace(/^\.\//, ''))) problems.push(`export ${entry} points to ${path}, which is not packed`);
  }
}

// The portable entry point must not reach the browser adapters.
const seen = new Set();
const visit = (file) => {
  if (seen.has(file)) return;
  seen.add(file);
  if (file.replace(/\\/g, '/').includes('/browser/')) problems.push(`the portable entry point imports ${file}`);
  for (const m of readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) visit(normalize(join(dirname(file), m[1])));
};
if (existsSync('dist/index.js')) visit(normalize('dist/index.js'));
else problems.push('dist/index.js is missing (run the build first)');

console.log(`${info.name}@${info.version}: ${files.length} files, ${info.size} bytes packed, ${info.unpackedSize} bytes unpacked; the portable entry point loads ${seen.size} modules`);
if (problems.length > 0) {
  for (const p of problems) console.error(p);
  process.exit(1);
}
