// Release assets of CharacterRuntime.JS: the release workflow builds them with `build`, the npm publication workflow checks the assets
// of a GitHub Release with `verify` (the validator of the release's own tag) before it publishes the npm package. Node.js only, no
// dependencies, no repository build needed for `tag`, `assets` and `verify`; this directory is self-contained.
//
//   node tools/release/release-assets.mjs tag <tag>                     version=, prerelease=, dist-tag= lines (GITHUB_OUTPUT format)
//   node tools/release/release-assets.mjs assets <version>              the file names of the release, one per line, sorted
//   node tools/release/release-assets.mjs build <version> <directory>   npm pack, the zips, SHA256SUMS.txt, verify
//   node tools/release/release-assets.mjs verify <version> <directory>  the exact inventory, checksums and every archive
//
// Release assets of version V (sha256sum format for SHA256SUMS.txt: "<lowercase hex>  <name>", LF line ends, sorted by name), nothing else:
//   every version          lubomirklimes-character-runtime-V.tgz, CharacterPlayer.Web-V-web.zip, SHA256SUMS.txt
//   1.1.0 and later        also CharacterRuntime.Browser-V.zip (the standalone bundles) and CharacterPlayer.Simple-V.zip (the portable
//                          sample); a release before 1.1.0 (for example v1.0.0) never has them.
// `build` expects the package (npm run build), CharacterPlayer.Web (npm run player:build) and, from 1.1.0, the standalone bundles and the
// sample distribution (npm run sample:dist) to be built for the same version.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { deflateRawSync, gunzipSync, inflateRawSync } from 'node:zlib';

export const PACKAGE_NAME = '@lubomirklimes/character-runtime';
export const REPOSITORY_URL = 'git+https://github.com/lubomirklimes/CharacterRuntime.JS.git';
export const HOMEPAGE = 'https://github.com/lubomirklimes/CharacterRuntime.JS';
export const SUMS = 'SHA256SUMS.txt';
/** The first version whose release has the standalone browser bundles and the CharacterPlayer.Simple sample. */
export const STANDALONE_SINCE = '1.1.0';
export const BROWSER_NAME = 'CharacterRuntime.Browser';
export const SIMPLE_NAME = 'CharacterPlayer.Simple';
/** The standalone bundles: IIFE (global `CharacterRuntime`) and ES module, readable and minified. */
export const BROWSER_BUNDLES = ['character-runtime.js', 'character-runtime.min.js', 'character-runtime.esm.js', 'character-runtime.esm.min.js'];
/** The files of CharacterRuntime.Browser-V.zip below CharacterRuntime.Browser/, in archive order. */
export const BROWSER_FILES = ['LICENSE', 'README.md', ...BROWSER_BUNDLES];
/** The files of CharacterPlayer.Simple-V.zip below CharacterPlayer.Simple/, in archive order. */
export const SIMPLE_FILES = ['CHARACTER.md', 'LICENSE', 'PandaDemo.acs', 'README.md', 'character-runtime.min.js', 'index.html', 'main.js', 'styles.css'];
/** Names every standalone bundle exports; the complete list must be identical in all four bundles. */
const BROWSER_API = ['AgentHost', 'BrowserCharacterHost', 'CanvasRenderer', 'CharacterAgent', 'CharacterSource', 'ManualClock'];
const TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
/** Development paths that must not appear in published files, also as escaped string literals (C:\\Agent\\...). */
const LOCAL_PATH = /[A-Za-z]:[\\/]+(Agent|Users)[\\/]|\/home\/[a-z]|\/Users\/[A-Za-z]|file:\/\/\//;
/** Files that belong to character production, never to a release: artwork, frames, GIFs, editable projects and packages. */
const PRIVATE_ASSET = /\.(png|gif|jpe?g|webp|psd|kra|charpack|charscript|acd|json)$/i;

export class ReleaseError extends Error {}
const fail = (message) => { throw new ReleaseError(message); };

/** The release a tag describes: v<major>.<minor>.<patch>[-<prerelease>]; prereleases go to the npm dist-tag `preview`. */
export function parseTag(tag) {
  if (typeof tag !== 'string' || !TAG.test(tag)) fail(`'${tag}' is not a release tag (expected v<major>.<minor>.<patch>[-<prerelease>])`);
  const version = tag.slice(1);
  const prerelease = version.includes('-');
  return { tag, version, prerelease, distTag: prerelease ? 'preview' : 'latest' };
}

/** True when the release of `version` has the standalone assets: its major.minor.patch is 1.1.0 or later (prereleases included). */
export function hasStandaloneAssets(version) {
  const m = VERSION.exec(version);
  if (!m) fail(`'${version}' is not a release version`);
  const since = VERSION.exec(STANDALONE_SINCE);
  for (let i = 1; i <= 3; i++) if (Number(m[i]) !== Number(since[i])) return Number(m[i]) > Number(since[i]);
  return true;
}

/** The asset names of a release: `archives` are the checksummed files (sorted), `all` adds SHA256SUMS.txt. */
export function assetNames(version) {
  if (!VERSION.test(version)) fail(`'${version}' is not a release version`);
  const names = { npm: `lubomirklimes-character-runtime-${version}.tgz`, web: `CharacterPlayer.Web-${version}-web.zip`, sums: SUMS };
  if (hasStandaloneAssets(version)) Object.assign(names, { browser: `${BROWSER_NAME}-${version}.zip`, simple: `${SIMPLE_NAME}-${version}.zip` });
  names.archives = [names.npm, names.web, names.browser, names.simple].filter(Boolean).sort();
  names.all = [...names.archives, SUMS].sort();
  return names;
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const text = (bytes) => new TextDecoder('utf-8', { fatal: false }).decode(bytes);

// ---------------------------------------------------------------- tar (npm package archives)

/** The regular files of a gzip-compressed tar archive (ustar names with prefix, pax `path` records), as name -> bytes. */
export function readTarGz(bytes) {
  let tar;
  try { tar = gunzipSync(bytes); } catch { fail('not a gzip archive'); }
  const files = new Map();
  let paxPath = null;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, length) => text(header.subarray(start, start + length)).replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const stored = header.reduce((sum, b, i) => sum + (i >= 148 && i < 156 ? 32 : b), 0);
    if (Number.isNaN(size) || parseInt(field(148, 8).trim(), 8) !== stored) fail(`corrupt tar header at ${offset}`);
    const type = field(156, 1) || '0';
    const prefix = field(257, 6).startsWith('ustar') ? field(345, 155) : '';
    const body = tar.subarray(offset + 512, offset + 512 + size);
    if (body.length !== size) fail('truncated tar archive');
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(text(body))?.[1] ?? null; continue; }
    if (type === 'g') continue;
    const name = paxPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = null;
    if (type === '5') continue;
    if (type !== '0') fail(`${name}: tar entry type '${type}' is not a regular file`);
    if (files.has(name)) fail(`${name} appears twice`);
    files.set(name, body);
  }
  return files;
}

// ---------------------------------------------------------------- zip (the CharacterPlayer.Web static site)

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A deflated zip archive of name -> bytes, in the given order, with a fixed timestamp (identical inputs give identical bytes). */
export function writeZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12); // 1980-01-01 00:00
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10); central.writeUInt16LE(0, 12); central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, compressed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** The files of a zip archive (stored or deflated, CRC-checked), as name -> bytes; directory entries are skipped. */
export function readZip(bytes) {
  const buffer = Buffer.from(bytes);
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > buffer.length) fail('not a zip archive');
  const count = buffer.readUInt16LE(eocd + 10);
  let p = buffer.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let i = 0; i < count; i++) {
    if (p + 46 > buffer.length || buffer.readUInt32LE(p) !== 0x02014b50) fail('corrupt zip central directory');
    const flags = buffer.readUInt16LE(p + 8), method = buffer.readUInt16LE(p + 10), crc = buffer.readUInt32LE(p + 16);
    const compressedSize = buffer.readUInt32LE(p + 20), size = buffer.readUInt32LE(p + 24);
    const nameLength = buffer.readUInt16LE(p + 28), extraLength = buffer.readUInt16LE(p + 30), commentLength = buffer.readUInt16LE(p + 32);
    const local = buffer.readUInt32LE(p + 42);
    const name = buffer.subarray(p + 46, p + 46 + nameLength).toString('utf8');
    p += 46 + nameLength + extraLength + commentLength;
    if (flags & 1) fail(`${name} is encrypted`);
    if (name.endsWith('/')) continue;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) fail(`${name}: corrupt local header`);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const raw = buffer.subarray(start, start + compressedSize);
    let data;
    try { data = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : fail(`${name}: compression method ${method}`); } catch (e) {
      if (e instanceof ReleaseError) throw e;
      fail(`${name}: cannot be decompressed`);
    }
    if (data.length !== size || crc32(data) !== crc) fail(`${name}: CRC or size mismatch`);
    if (files.has(name)) fail(`${name} appears twice`);
    files.set(name, data);
  }
  return files;
}

// ---------------------------------------------------------------- checks

/** The npm package archive: identity, manifest, exactly the published files, every export with its declarations, no local paths. */
export function verifyNpmPackage(bytes, version) {
  const files = readTarGz(bytes);
  const problems = [];
  for (const name of files.keys()) {
    if (!name.startsWith('package/') || name.includes('..') || name.includes('\\')) problems.push(`unexpected archive path ${name}`);
    else if (!/^package\/(package\.json|README\.md|LICENSE|THIRD-PARTY-NOTICES\.md|dist\/[A-Za-z0-9_./-]+\.(js|d\.ts))$/.test(name))
      problems.push(`unexpected file ${name}`);
  }
  for (const required of ['package.json', 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md'])
    if (!files.has(`package/${required}`)) problems.push(`missing ${required}`);
  if (problems.length) fail(problems.join('; '));
  let pkg;
  try { pkg = JSON.parse(text(files.get('package/package.json'))); } catch { fail('package.json is not JSON'); }
  if (pkg.name !== PACKAGE_NAME || pkg.version !== version) fail(`the archive contains ${pkg.name}@${pkg.version}, expected ${PACKAGE_NAME}@${version}`);
  if (pkg.license !== 'MIT' || !/^MIT License/.test(text(files.get('package/LICENSE')))) problems.push('the license is not MIT');
  if (pkg.type !== 'module') problems.push('the package is not ES modules');
  if (pkg.repository?.url !== REPOSITORY_URL) problems.push(`repository.url is ${pkg.repository?.url}, expected ${REPOSITORY_URL}`);
  if (pkg.publishConfig?.access !== 'public') problems.push('publishConfig.access is not public');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies'])
    if (pkg[field] && Object.keys(pkg[field]).length) problems.push(`${field} is not empty`);
  for (const script of ['preinstall', 'install', 'postinstall', 'prepare'])
    if (pkg.scripts?.[script]) problems.push(`install script ${script}`);
  const exports = Object.entries(pkg.exports ?? {});
  if (!exports.some(([entry]) => entry === '.')) problems.push('no root export');
  for (const [entry, target] of exports) {
    if (entry === './package.json') continue;
    if (typeof target !== 'object' || !target.types || !target.default || Object.keys(target).some((k) => k !== 'types' && k !== 'default'))
      problems.push(`export ${entry} is not { types, default }`);
    for (const path of [target.types, target.default].filter(Boolean))
      if (!files.has(`package/${path.replace(/^\.\//, '')}`)) problems.push(`export ${entry} points to ${path}, which is not in the archive`);
  }
  for (const [name, data] of files) if (LOCAL_PATH.test(text(data))) problems.push(`local path in ${name}`);
  if (problems.length) fail(problems.join('; '));
  return { files: files.size, exports: exports.map(([entry]) => entry) };
}

/** The CharacterPlayer.Web static site: index.html, hashed assets and the license documents only, relative asset references. */
export function verifyWebPlayer(bytes) {
  const files = readZip(bytes);
  const problems = [];
  for (const name of files.keys())
    if (!/^(index\.html|LICENSE|THIRD-PARTY-NOTICES\.md|assets\/[A-Za-z0-9_-]+\.(js|css))$/.test(name)) problems.push(`unexpected file ${name}`);
  for (const required of ['index.html', 'LICENSE', 'THIRD-PARTY-NOTICES.md']) if (!files.has(required)) problems.push(`missing ${required}`);
  if (![...files.keys()].some((name) => name.endsWith('.js'))) problems.push('no script asset');
  const index = files.has('index.html') ? text(files.get('index.html')) : '';
  for (const [, reference] of index.matchAll(/\b(?:src|href)="([^"]*)"/g)) {
    if (/^(#|data:|https:)/.test(reference)) continue;
    if (!reference.startsWith('./') || !files.has(reference.slice(2))) problems.push(`index.html references ${reference}`);
  }
  for (const [name, data] of files) if (LOCAL_PATH.test(text(data))) problems.push(`local path in ${name}`);
  if (problems.length) fail(problems.join('; '));
  return { files: files.size };
}

/** The URLs a page, stylesheet or script refers to (src, href, url(), fetch-like string constants ending in a known extension). */
export function references(content) {
  const found = [];
  for (const m of content.matchAll(/\b(?:src|href)\s*=\s*["']([^"']+)["']/g)) found.push(m[1]);
  for (const m of content.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) found.push(m[1]);
  for (const m of content.matchAll(/["']([^"'\s]+\.(?:acs|js|css|html|json|png|wav|mp3))["']/g)) found.push(m[1]);
  return found;
}

/** True for a reference that stays inside the folder: relative, no parent segment, no scheme or host (data: URLs are inline). */
export const isLocal = (ref) => ref.startsWith('data:') || (!/^[a-z][a-z\d+.-]*:|^\/|^\\/i.test(ref) && !ref.split(/[\\/]/).includes('..'));

/** The names a standalone bundle exports: the `exports.x = y` assignments of the IIFE, or the final `export { ... }` of the ES module. */
export function bundleExports(code, format) {
  if (format === 'iife') {
    const head = /^\s*var CharacterRuntime\s*=\s*\(?function\s*\(([\w$]+)\)/.exec(code);
    if (!head) return null;
    const p = head[1].replace(/\$/g, '\\$');
    const tail = new RegExp(`((?:\\s*${p}\\.[\\w$]+\\s*=\\s*[\\w$]+\\s*[;,])+)\\s*Object\\.defineProperty\\(${p},\\s*Symbol\\.toStringTag`).exec(code);
    return tail ? [...tail[1].matchAll(new RegExp(`${p}\\.([\\w$]+)\\s*=`, 'g'))].map((m) => m[1]).sort() : null;
  }
  const clause = /\bexport\s*\{([^}]*)\}\s*;?\s*$/.exec(code);
  if (!clause) return null;
  return clause[1].split(',').map((s) => s.trim()).filter(Boolean).map((s) => s.split(/\s+as\s+/).pop()).sort();
}

/** The text after the leading license comment of a bundle, and the comment. */
function splitBanner(code) {
  const end = code.indexOf('*/');
  return end < 0 ? ['', code] : [code.slice(0, end + 2), code.slice(end + 2)];
}

/** One standalone bundle: version banner with the complete license text, the format, no imports or remote URLs, its exported names. */
function checkBundle(name, bytes, version, license, problems) {
  const code = text(bytes);
  const format = name.includes('.esm.') ? 'es' : 'iife';
  const [banner, body] = splitBanner(code);
  const kind = format === 'es' ? 'ES module' : 'global `CharacterRuntime`';
  if (!banner.startsWith(`/*! CharacterRuntime.JS ${version} — standalone browser bundle (${kind})`)) problems.push(`${name} does not start with the ${version} ${kind} banner`);
  for (const line of license.replace(/\r\n/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean))
    if (!banner.includes(line)) { problems.push(`${name}: the banner lacks the license line '${line}'`); break; }
  if (/\bimport\s*\(|\brequire\s*\(|(?:^|[;}\n])\s*import\s*[\w*{"']/.test(body)) problems.push(`${name} imports other modules`);
  for (const [url] of body.matchAll(/https?:\/\/[^\s"'`)\\]+/g)) if (!url.startsWith(HOMEPAGE)) problems.push(`${name} refers to ${url}`);
  if (LOCAL_PATH.test(code)) problems.push(`local path in ${name}`);
  const names = bundleExports(body, format);
  if (!names?.length) problems.push(`${name}: its exports cannot be read`);
  return names ?? [];
}

const fileList = (files, folder) => [...files.keys()].map((n) => (n.startsWith(`${folder}/`) ? n.slice(folder.length + 1) : n));

/** Exactly `expected` below `folder/`; unexpected files are named, character production files called out. */
function checkInventory(files, folder, expected, problems) {
  for (const name of files.keys()) {
    const inside = name.startsWith(`${folder}/`) ? name.slice(folder.length + 1) : null;
    if (inside === null || !expected.includes(inside))
      problems.push(PRIVATE_ASSET.test(name) ? `private or development asset ${name}` : `unexpected file ${name}`);
  }
  for (const name of expected) if (!files.has(`${folder}/${name}`)) problems.push(`missing ${name}`);
}

/** CharacterRuntime.Browser-V.zip: the four bundles, LICENSE (MIT) and README below CharacterRuntime.Browser/, one public API. */
export function verifyBrowserDistribution(bytes, version) {
  const files = readZip(bytes);
  const problems = [];
  checkInventory(files, BROWSER_NAME, BROWSER_FILES, problems);
  if (problems.length) fail(problems.join('; '));
  const get = (name) => files.get(`${BROWSER_NAME}/${name}`);
  const license = text(get('LICENSE'));
  if (!/^MIT License/.test(license)) problems.push('the license is not MIT');
  const readme = text(get('README.md'));
  if (!readme.includes(`CharacterRuntime.JS ${version}`)) problems.push(`README.md does not name CharacterRuntime.JS ${version}`);
  if (readme.includes('{{')) problems.push('README.md has an unfilled placeholder');
  if (!readme.includes('<script src="character-runtime.min.js"></script>')) problems.push('README.md has no classic-script example');
  if (!/import \{[^}]+\} from '\.\/character-runtime\.esm\.min\.js'/.test(readme)) problems.push('README.md has no ES module example');
  if (LOCAL_PATH.test(readme)) problems.push('local path in README.md');
  const exports = BROWSER_BUNDLES.map((name) => [name, checkBundle(name, get(name), version, license, problems)]);
  const [first, ...others] = exports;
  for (const [name, names] of others) if (names.join() !== first[1].join()) problems.push(`${name} exports differ from ${first[0]}`);
  for (const name of BROWSER_API) if (!first[1].includes(name)) problems.push(`the bundles do not export ${name}`);
  if (problems.length) fail(problems.join('; '));
  return { files: files.size, exports: first[1].length, bundles: Object.fromEntries(BROWSER_BUNDLES.map((n) => [n, get(n).length])) };
}

/** CharacterPlayer.Simple-V.zip: the sample page, the minified IIFE bundle, the compiled demo character and its notices, local only. */
export function verifySimpleSample(bytes, version) {
  const files = readZip(bytes);
  const problems = [];
  checkInventory(files, SIMPLE_NAME, SIMPLE_FILES, problems);
  if (problems.length) fail(problems.join('; '));
  const get = (name) => files.get(`${SIMPLE_NAME}/${name}`);
  const license = text(get('LICENSE'));
  if (!/^MIT License/.test(license)) problems.push('the license is not MIT');
  checkBundle('character-runtime.min.js', get('character-runtime.min.js'), version, license, problems);
  const character = get('PandaDemo.acs');
  if (character.length < 4 || Buffer.from(character).readUInt32LE(0) !== 0xabcdabc3) problems.push('PandaDemo.acs is not a compiled ACS 2.x character');
  const characterSha256 = sha256(character);
  const notice = text(get('CHARACTER.md'));
  if (!notice.includes('not** covered by the MIT License')) problems.push('CHARACTER.md does not keep the character apart from the MIT License');
  if (!notice.includes(characterSha256)) problems.push('CHARACTER.md does not name the SHA-256 of PandaDemo.acs');
  const readme = text(get('README.md'));
  if (!readme.includes(`CharacterRuntime.JS ${version}`)) problems.push(`README.md does not name CharacterRuntime.JS ${version}`);
  if (readme.includes('{{')) problems.push('README.md has an unfilled placeholder');
  const listed = fileList(files, SIMPLE_NAME);
  for (const name of ['index.html', 'main.js', 'styles.css']) {
    for (const ref of references(text(get(name)))) {
      if (!isLocal(ref)) problems.push(`${name} refers to ${ref}, which is not a local relative path`);
      else if (!ref.startsWith('data:') && !listed.includes(ref.replace(/^\.\//, ''))) problems.push(`${name} refers to ${ref}, which is not distributed`);
    }
  }
  for (const name of SIMPLE_FILES) if (name !== 'PandaDemo.acs' && LOCAL_PATH.test(text(get(name)))) problems.push(`local path in ${name}`);
  if (problems.length) fail(problems.join('; '));
  return { files: files.size, characterSha256 };
}

/** Parses SHA256SUMS.txt: one "<64 lowercase hex>  <name>" line per file, LF line ends, sorted, no duplicates. */
export function parseSums(content) {
  if (!content.endsWith('\n') || content.includes('\r')) fail(`${SUMS} must use LF line ends and end with a line break`);
  const sums = new Map();
  for (const line of content.slice(0, -1).split('\n')) {
    const m = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (!m) fail(`${SUMS}: malformed line '${line}'`);
    if (sums.has(m[2])) fail(`${SUMS}: ${m[2]} is listed twice`);
    sums.set(m[2], m[1]);
  }
  const names = [...sums.keys()];
  if (names.join('\n') !== [...names].sort().join('\n')) fail(`${SUMS} is not sorted by name`);
  return sums;
}

/** Every release asset of a version in a directory: the exact inventory of that version, every checksum and every archive. */
export function verifyRelease(directory, version) {
  const names = assetNames(version);
  const actual = readdirSync(directory).sort();
  if (actual.join('\n') !== names.all.join('\n'))
    fail(`release assets differ: expected ${names.all.join(', ')}; found ${actual.join(', ') || 'nothing'}`);
  for (const name of actual) if (!statSync(join(directory, name)).isFile()) fail(`${name} is not a file`);
  const sums = parseSums(readFileSync(join(directory, SUMS), 'utf8'));
  const listed = [...sums.keys()].sort();
  if (listed.join('\n') !== names.archives.join('\n')) fail(`${SUMS} lists ${listed.join(', ')}`);
  const report = { version, assets: {} };
  const bytes = {};
  for (const name of names.archives) {
    bytes[name] = readFileSync(join(directory, name));
    const hash = sha256(bytes[name]);
    if (hash !== sums.get(name)) fail(`checksum mismatch: ${name}`);
    report.assets[name] = { size: bytes[name].length, sha256: hash };
  }
  report.npm = verifyNpmPackage(bytes[names.npm], version);
  report.web = verifyWebPlayer(bytes[names.web]);
  if (names.browser) {
    report.browser = verifyBrowserDistribution(bytes[names.browser], version);
    report.simple = verifySimpleSample(bytes[names.simple], version);
    // The sample ships the very bundle of the browser distribution.
    const bundle = 'character-runtime.min.js';
    if (!Buffer.from(readZip(bytes[names.simple]).get(`${SIMPLE_NAME}/${bundle}`)).equals(Buffer.from(readZip(bytes[names.browser]).get(`${BROWSER_NAME}/${bundle}`))))
      fail(`${names.simple} and ${names.browser} contain different ${bundle} files`);
  }
  return report;
}

/** Writes SHA256SUMS.txt for every other file of the directory. */
export function writeSums(directory) {
  const lines = readdirSync(directory).filter((n) => n !== SUMS).sort().map((n) => `${sha256(readFileSync(join(directory, n)))}  ${n}\n`);
  writeFileSync(join(directory, SUMS), lines.join(''));
}

/** The README template of the browser distribution, filled in with {{version}} and {{homepage}}. */
export const BROWSER_README = 'tools/standalone/distribution/README.md';
/** Where `npm run bundle` and `npm run sample:dist` write their output. */
export const STANDALONE_DIRECTORY = 'artifacts/standalone';
export const SAMPLE_DIRECTORY = 'artifacts/sample';

/** CharacterRuntime.Browser-V.zip from the built bundles: LICENSE, the filled-in README and the four bundles, deterministic. */
export function browserArchive(repository, version, standaloneDirectory = join(repository, STANDALONE_DIRECTORY)) {
  const readme = readFileSync(join(repository, BROWSER_README), 'utf8').replaceAll('{{version}}', version).replaceAll('{{homepage}}', HOMEPAGE);
  const content = new Map([['LICENSE', readFileSync(join(repository, 'LICENSE'))], ['README.md', Buffer.from(readme, 'utf8')]]);
  for (const name of BROWSER_BUNDLES) {
    const path = join(standaloneDirectory, name);
    if (!existsSync(path)) fail(`${name} is not built (npm run bundle)`);
    content.set(name, readFileSync(path));
  }
  return writeZip(BROWSER_FILES.map((name) => [`${BROWSER_NAME}/${name}`, content.get(name)]));
}

/** Packs the built package (npm pack), the CharacterPlayer.Web site and, from 1.1.0, the browser bundles and the Simple sample into a
 *  new directory, writes the checksums and verifies the result. */
export function buildRelease(repository, version, directory, { standaloneDirectory, sampleDirectory } = {}) {
  const names = assetNames(version);
  const pkg = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8'));
  if (pkg.name !== PACKAGE_NAME || pkg.version !== version) fail(`package.json is ${pkg.name}@${pkg.version}, expected ${PACKAGE_NAME}@${version}`);
  if (existsSync(directory) && readdirSync(directory).length) fail(`${directory} is not empty`);
  const site = join(repository, 'samples', 'CharacterPlayer.Web', 'dist');
  if (!existsSync(join(site, 'index.html'))) fail('CharacterPlayer.Web is not built (npm run player:build)');
  if (!existsSync(join(repository, 'dist', 'index.js'))) fail('the package is not built (npm run build)');
  let standalone = null;
  if (names.browser) {
    const sample = join(sampleDirectory ?? join(repository, SAMPLE_DIRECTORY), names.simple);
    if (!existsSync(sample)) fail(`${names.simple} is not built (npm run sample:dist)`);
    standalone = { browser: browserArchive(repository, version, standaloneDirectory), simple: readFileSync(sample) };
  }
  mkdirSync(directory, { recursive: true });
  if (standalone) {
    writeFileSync(join(directory, names.browser), standalone.browser);
    writeFileSync(join(directory, names.simple), standalone.simple);
  }

  const npm = process.platform === 'win32' ? { command: 'npm.cmd', shell: true } : { command: 'npm', shell: false };
  const r = spawnSync(npm.command, ['pack', '--ignore-scripts', '--json', '--pack-destination', `"${directory}"`].map((a) => (npm.shell ? a : a.replace(/^"|"$/g, ''))),
    { cwd: repository, encoding: 'utf8', shell: npm.shell });
  if (r.status !== 0) fail(`npm pack failed: ${r.stderr}`);
  const packed = JSON.parse(r.stdout);
  if (packed.length !== 1 || packed[0].name !== PACKAGE_NAME || packed[0].version !== version || packed[0].filename !== names.npm)
    fail(`npm pack produced ${packed.map((p) => p.filename).join(', ')}`);

  const entries = [];
  const add = (root, relative) => {
    const path = join(root, relative);
    if (statSync(path).isDirectory()) for (const child of readdirSync(path).sort()) add(root, relative ? `${relative}/${child}` : child);
    else entries.push([relative, readFileSync(path)]);
  };
  add(site, '');
  entries.push(['LICENSE', readFileSync(join(repository, 'LICENSE'))], ['THIRD-PARTY-NOTICES.md', readFileSync(join(repository, 'THIRD-PARTY-NOTICES.md'))]);
  writeFileSync(join(directory, names.web), writeZip(entries));
  writeSums(directory);
  return verifyRelease(directory, version);
}

// ---------------------------------------------------------------- command line

function main([command, ...args]) {
  if (command === 'tag' && args.length === 1) {
    const t = parseTag(args[0]);
    console.log(`version=${t.version}\nprerelease=${t.prerelease}\ndist-tag=${t.distTag}`);
  } else if (command === 'assets' && args.length === 1) {
    console.log(assetNames(args[0]).all.join('\n'));
  } else if ((command === 'build' || command === 'verify') && args.length === 2) {
    const [version, directory] = args;
    const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const report = command === 'build' ? buildRelease(repository, version, resolve(directory)) : verifyRelease(resolve(directory), version);
    for (const [name, asset] of Object.entries(report.assets)) console.log(`${asset.sha256}  ${name} (${asset.size} bytes)`);
    console.log(`${PACKAGE_NAME}@${version}: ${report.npm.files} files, exports ${report.npm.exports.join(' ')}; CharacterPlayer.Web: ${report.web.files} files`);
    if (report.browser) console.log(`${BROWSER_NAME}: ${report.browser.files} files, ${report.browser.exports} exports in each bundle; ${SIMPLE_NAME}: ${report.simple.files} files, PandaDemo.acs ${report.simple.characterSha256}`);
    console.log(`${SUMS} verified`);
  } else {
    console.error('usage: release-assets.mjs tag <tag> | assets <version> | build <version> <directory> | verify <version> <directory>');
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)); } catch (e) {
    console.error(`error: ${e instanceof ReleaseError ? e.message : e?.stack ?? e}`);
    process.exit(1);
  }
}
