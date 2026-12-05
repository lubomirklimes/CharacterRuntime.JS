import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assetNames, BROWSER_FILES, bundleExports, hasStandaloneAssets, parseTag, readTarGz, readZip, SIMPLE_FILES, verifyBrowserDistribution,
  verifyNpmPackage, verifyRelease, verifySimpleSample, verifyWebPlayer, writeSums, writeZip,
} from '../../tools/release/release-assets.mjs';

const enc = (s: string) => new TextEncoder().encode(s);

/** A gzip-compressed ustar archive of regular files. */
function tarGz(files: Record<string, string>): Uint8Array {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'utf8');
    header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136); header.write('0', 156); header.write('ustar\x0000', 257);
    header.fill(32, 148, 156);
    header.write(header.reduce((s, b) => s + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

const manifest = (over: Record<string, unknown> = {}) => JSON.stringify({
  name: '@lubomirklimes/character-runtime', version: '1.0.0', license: 'MIT', type: 'module',
  repository: { type: 'git', url: 'git+https://github.com/lubomirklimes/CharacterRuntime.JS.git' }, publishConfig: { access: 'public' },
  exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' }, './package.json': './package.json' },
  scripts: { build: 'tsc' }, ...over,
});
const npmFiles = (over: Record<string, string> = {}) => ({
  'package/package.json': manifest(), 'package/README.md': '# CharacterRuntime.JS', 'package/LICENSE': 'MIT License\n',
  'package/THIRD-PARTY-NOTICES.md': '# Third-party notices', 'package/dist/index.js': 'export const a = 1;',
  'package/dist/index.d.ts': 'export declare const a = 1;', ...over,
});
const webEntries = (over: Array<[string, string]> = []): Array<[string, Uint8Array]> =>
  ([['index.html', '<script type="module" src="./assets/index-A1.js"></script><link rel="stylesheet" href="./assets/index-B2.css">'],
    ['assets/index-A1.js', 'console.log(1)'], ['assets/index-B2.css', 'body{}'], ['LICENSE', 'MIT License'],
    ['THIRD-PARTY-NOTICES.md', 'notices'], ...over] as Array<[string, string]>).map(([n, c]) => [n, enc(c)]);

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });
function release(version = '1.0.0', npm = tarGz(npmFiles()), web = writeZip(webEntries())): string {
  const dir = mkdtempSync(join(tmpdir(), 'release-assets-'));
  dirs.push(dir);
  writeFileSync(join(dir, `lubomirklimes-character-runtime-${version}.tgz`), npm);
  writeFileSync(join(dir, `CharacterPlayer.Web-${version}-web.zip`), web);
  writeSums(dir);
  return dir;
}

describe('release tags', () => {
  it('select the npm dist-tag from the version', () => {
    expect(parseTag('v1.0.0')).toEqual({ tag: 'v1.0.0', version: '1.0.0', prerelease: false, distTag: 'latest' });
    expect(parseTag('v0.1.0-preview.1')).toEqual({ tag: 'v0.1.0-preview.1', version: '0.1.0-preview.1', prerelease: true, distTag: 'preview' });
    expect(parseTag('v2.3.4-rc-1.2').distTag).toBe('preview');
  });
  it.each(['1.0.0', 'v1.0', 'v01.0.0', 'v1.0.0-', 'v1.0.0+build', 'v1.0.0-pre..1', 'refs/tags/v1.0.0', ''])('reject %j', (tag) => {
    expect(() => parseTag(tag)).toThrow(/not a release tag/);
  });
});

describe('release assets', () => {
  it('verify a complete release', () => {
    const report = verifyRelease(release(), '1.0.0');
    expect(Object.keys(report.assets).sort()).toEqual(['CharacterPlayer.Web-1.0.0-web.zip', 'lubomirklimes-character-runtime-1.0.0.tgz']);
    expect(report.npm.exports).toEqual(['.', './package.json']);
    expect(report.web.files).toBe(5);
  });
  it('write sha256sum-format checksums', () => {
    const dir = release();
    const zip = writeZip(webEntries());
    expect(createHash('sha256').update(zip).digest('hex')).toBe(createHash('sha256').update(writeZip(webEntries())).digest('hex'));
    expect(Buffer.from(readZip(zip).get('assets/index-A1.js')!).toString()).toBe('console.log(1)');
    expect(verifyRelease(dir, '1.0.0').version).toBe('1.0.0');
  });
  it('reject a missing archive', () => {
    const dir = release();
    unlinkSync(join(dir, 'lubomirklimes-character-runtime-1.0.0.tgz'));
    expect(() => verifyRelease(dir, '1.0.0')).toThrow(/release assets differ/);
  });
  it('reject an incomplete or extended inventory', () => {
    const dir = release();
    unlinkSync(join(dir, 'SHA256SUMS.txt'));
    expect(() => verifyRelease(dir, '1.0.0')).toThrow(/release assets differ/);
    const extra = release();
    writeFileSync(join(extra, 'notes.txt'), 'x');
    expect(() => verifyRelease(extra, '1.0.0')).toThrow(/release assets differ/);
    const unlisted = release();
    writeFileSync(join(unlisted, 'SHA256SUMS.txt'), '0'.repeat(64) + '  CharacterPlayer.Web-1.0.0-web.zip\n');
    expect(() => verifyRelease(unlisted, '1.0.0')).toThrow(/lists/);
  });
  it('reject an invalid checksum', () => {
    const dir = release();
    writeFileSync(join(dir, 'CharacterPlayer.Web-1.0.0-web.zip'), writeZip(webEntries([['assets/extra-C3.js', '2']])));
    expect(() => verifyRelease(dir, '1.0.0')).toThrow(/checksum mismatch: CharacterPlayer.Web-1.0.0-web.zip/);
    const crlf = release();
    writeFileSync(join(crlf, 'SHA256SUMS.txt'), '0'.repeat(64) + '  a.zip\r\n');
    expect(() => verifyRelease(crlf, '1.0.0')).toThrow(/LF line ends/);
  });
  it('reject a package of another version or name', () => {
    expect(() => verifyRelease(release('1.0.0', tarGz(npmFiles({ 'package/package.json': manifest({ version: '1.0.1' }) }))), '1.0.0'))
      .toThrow(/contains @lubomirklimes\/character-runtime@1\.0\.1, expected @lubomirklimes\/character-runtime@1\.0\.0/);
    expect(() => verifyNpmPackage(tarGz(npmFiles({ 'package/package.json': manifest({ name: 'character-runtime' }) })), '1.0.0'))
      .toThrow(/contains character-runtime@1\.0\.0/);
    expect(() => verifyRelease(release('1.0.0'), '1.0.1')).toThrow(/release assets differ/);
  });
  it('reject package contents and metadata that must not be published', () => {
    const bad = (files: Record<string, string>) => () => verifyNpmPackage(tarGz(npmFiles(files)), '1.0.0');
    expect(bad({ 'package/tests/a.test.js': '' })).toThrow(/unexpected file package\/tests\/a\.test\.js/);
    expect(bad({ 'package/conformance/manifest.json': '{}' })).toThrow(/unexpected file/);
    expect(bad({ 'package/dist/index.js.map': '{}' })).toThrow(/unexpected file/);
    expect(bad({ 'package/dist/index.js': 'const p = "C:\\\\Users\\\\builder\\\\src";' })).toThrow(/local path in package\/dist\/index\.js/);
    expect(bad({ 'package/package.json': manifest({ dependencies: { x: '1' } }) })).toThrow(/dependencies is not empty/);
    expect(bad({ 'package/package.json': manifest({ scripts: { postinstall: 'node x' } }) })).toThrow(/install script postinstall/);
    expect(bad({ 'package/package.json': manifest({ publishConfig: {} }) })).toThrow(/access is not public/);
    expect(bad({ 'package/package.json': manifest({ repository: { url: 'git+https://github.com/other/CharacterRuntime.JS.git' } }) })).toThrow(/repository\.url/);
    expect(bad({ 'package/package.json': manifest({ exports: { '.': { types: './dist/index.d.ts', default: './dist/missing.js' } } }) }))
      .toThrow(/not in the archive/);
    const noLicense: Record<string, string> = npmFiles();
    delete noLicense['package/LICENSE'];
    expect(() => verifyNpmPackage(tarGz(noLicense), '1.0.0')).toThrow(/missing LICENSE/);
    expect(() => verifyNpmPackage(enc('not gzip'), '1.0.0')).toThrow(/not a gzip archive/);
  });
  it('reject web player contents outside the static site', () => {
    expect(() => verifyWebPlayer(writeZip(webEntries([['characters/panda.charpack', 'PK']])))).toThrow(/unexpected file characters\/panda\.charpack/);
    expect(() => verifyWebPlayer(writeZip(webEntries().filter(([n]) => n !== 'THIRD-PARTY-NOTICES.md')))).toThrow(/missing THIRD-PARTY-NOTICES\.md/);
    expect(() => verifyWebPlayer(writeZip(webEntries().map(([n, c]): [string, Uint8Array] => n === 'index.html' ? [n, enc('<script src="/assets/index-A1.js"></script>')] : [n, c]))))
      .toThrow(/index\.html references \/assets\/index-A1\.js/);
    const corrupt = Buffer.from(writeZip(webEntries()));
    corrupt[40] ^= 0xff;
    expect(() => verifyWebPlayer(corrupt)).toThrow();
  });
  it('read the regular files of a tar archive', () => {
    expect([...readTarGz(tarGz({ 'package/dist/a.js': 'x' })).keys()]).toEqual(['package/dist/a.js']);
  });
});

// ---------------------------------------------------------------- 1.1.0 and later: the standalone bundles and the portable sample

const LICENSE = 'MIT License\n\nCopyright (c) 2026 Lubomir Klimes\n\nPermission is hereby granted, free of charge.\n';
const API = ['AgentHost', 'BrowserCharacterHost', 'CanvasRenderer', 'CharacterAgent', 'CharacterSource', 'ManualClock'];
const banner = (version: string, format: 'iife' | 'es') =>
  `/*! CharacterRuntime.JS ${version} — standalone browser bundle (${format === 'es' ? 'ES module' : 'global `CharacterRuntime`'})\n`
  + ` * https://github.com/lubomirklimes/CharacterRuntime.JS#readme\n *\n${LICENSE.trim().split('\n').map((l) => (l ? ` * ${l}` : ' *')).join('\n')}\n */\n`;
function bundle(version: string, file: string, names = API): string {
  const classes = names.map((n) => `class ${n} {}`).join('\n');
  if (file.includes('.esm.')) return `${banner(version, 'es')}${classes}\nexport {\n  ${names.join(',\n  ')}\n};\n`;
  const min = file.endsWith('.min.js');
  const assign = names.map((n) => (min ? `f.${n}=${n},` : `  exports.${n} = ${n};\n`)).join('');
  return min
    ? `${banner(version, 'iife')}var CharacterRuntime=(function(f){"use strict";${classes};${assign}Object.defineProperty(f,Symbol.toStringTag,{value:"Module"}),f})({});\n`
    : `${banner(version, 'iife')}var CharacterRuntime = (function(exports) {\n  "use strict";\n${classes}\n${assign}  Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });\n  return exports;\n})({});\n`;
}
const BUNDLES = ['character-runtime.js', 'character-runtime.min.js', 'character-runtime.esm.js', 'character-runtime.esm.min.js'];
const browserReadme = (version: string) => `# CharacterRuntime.Browser\n\nCharacterRuntime.JS ${version}\n\n<script src="character-runtime.min.js"></script>\n\n`
  + `import { BrowserCharacterHost } from './character-runtime.esm.min.js';\n`;
function browserFiles(version: string, over: Record<string, string | null> = {}): Record<string, string | null> {
  return { LICENSE, 'README.md': browserReadme(version), ...Object.fromEntries(BUNDLES.map((f) => [f, bundle(version, f)])), ...over };
}
const zip = (folder: string, files: Record<string, string | Uint8Array | null>) =>
  writeZip(Object.entries(files).filter(([, c]) => c !== null).map(([n, c]): [string, Uint8Array] => [n.includes('/') ? n : `${folder}/${n}`, typeof c === 'string' ? enc(c) : c!]));
const browserZip = (version: string, over: Record<string, string | null> = {}) => zip('CharacterRuntime.Browser', browserFiles(version, over));

const ACS = Buffer.concat([Buffer.from([0xc3, 0xab, 0xcd, 0xab]), Buffer.alloc(60, 7)]);
function simpleFiles(version: string, over: Record<string, string | Uint8Array | null> = {}): Record<string, string | Uint8Array | null> {
  const acs = (over['PandaDemo.acs'] as Uint8Array | undefined) ?? ACS;
  return {
    'CHARACTER.md': `# Panda Demo\n\nIt is **not** covered by the MIT License.\n\nSHA-256 \`${createHash('sha256').update(acs).digest('hex')}\`\n`,
    LICENSE, 'PandaDemo.acs': ACS, 'README.md': `# CharacterPlayer.Simple\n\nCharacterRuntime.JS ${version}\n`,
    'character-runtime.min.js': bundle(version, 'character-runtime.min.js'),
    'index.html': '<link rel="stylesheet" href="styles.css"><script src="character-runtime.min.js"></script><script src="main.js"></script>',
    'main.js': "const CHARACTER_URL = 'PandaDemo.acs';", 'styles.css': 'body { margin: 0; }', ...over,
  };
}
const simpleZip = (version: string, over: Record<string, string | Uint8Array | null> = {}) => zip('CharacterPlayer.Simple', simpleFiles(version, over));

function expanded(version = '1.1.0', parts: { browser?: Uint8Array; simple?: Uint8Array } = {}): string {
  const dir = release(version, tarGz(npmFiles({ 'package/package.json': manifest({ version }) })));
  writeFileSync(join(dir, `CharacterRuntime.Browser-${version}.zip`), parts.browser ?? browserZip(version));
  writeFileSync(join(dir, `CharacterPlayer.Simple-${version}.zip`), parts.simple ?? simpleZip(version));
  writeSums(dir);
  return dir;
}

describe('the release inventory of a version', () => {
  it('keeps the original three assets before 1.1.0 and adds the two standalone archives from 1.1.0', () => {
    expect(assetNames('1.0.0').all).toEqual(['CharacterPlayer.Web-1.0.0-web.zip', 'SHA256SUMS.txt', 'lubomirklimes-character-runtime-1.0.0.tgz']);
    expect(assetNames('1.0.0')).not.toHaveProperty('browser');
    expect(assetNames('1.1.0').all).toEqual(['CharacterPlayer.Simple-1.1.0.zip', 'CharacterPlayer.Web-1.1.0-web.zip', 'CharacterRuntime.Browser-1.1.0.zip',
      'SHA256SUMS.txt', 'lubomirklimes-character-runtime-1.1.0.tgz']);
    expect(assetNames('1.1.0').archives).toEqual(assetNames('1.1.0').all.filter((n) => n !== 'SHA256SUMS.txt'));
    for (const v of ['0.1.0-preview.1', '1.0.0', '1.0.9', '0.9.9']) expect(hasStandaloneAssets(v), v).toBe(false);
    for (const v of ['1.1.0', '1.1.0-preview.1', '1.1.1', '1.10.0', '2.0.0', '10.0.0']) expect(hasStandaloneAssets(v), v).toBe(true);
    expect(assetNames('2.3.4-rc.1').browser).toBe('CharacterRuntime.Browser-2.3.4-rc.1.zip');
    expect(() => assetNames('1.1')).toThrow(/not a release version/);
  });

  it('verify a historical v1.0.0 release with its original inventory', () => {
    const report = verifyRelease(release(), '1.0.0');
    expect(Object.keys(report.assets).sort()).toEqual(['CharacterPlayer.Web-1.0.0-web.zip', 'lubomirklimes-character-runtime-1.0.0.tgz']);
    expect(report).not.toHaveProperty('browser');
    expect(report).not.toHaveProperty('simple');
    // A v1.0.0 release with the newer archives is not the v1.0.0 inventory.
    const dir = release();
    writeFileSync(join(dir, 'CharacterRuntime.Browser-1.0.0.zip'), browserZip('1.0.0'));
    writeSums(dir);
    expect(() => verifyRelease(dir, '1.0.0')).toThrow(/release assets differ/);
  });

  it('verify a complete 1.1.0 release with all five assets', () => {
    const report = verifyRelease(expanded(), '1.1.0');
    expect(Object.keys(report.assets).sort()).toEqual(assetNames('1.1.0').archives);
    expect(report.browser).toEqual({ files: 6, exports: API.length, bundles: expect.any(Object) });
    expect(report.simple!.characterSha256).toBe(createHash('sha256').update(ACS).digest('hex'));
    for (const [name, asset] of Object.entries(report.assets)) expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/), expect(asset.size, name).toBeGreaterThan(0);
  });

  it('reject a 1.1.0 release without the standalone archives (the v1.0.0 inventory)', () => {
    const dir = release('1.1.0', tarGz(npmFiles({ 'package/package.json': manifest({ version: '1.1.0' }) })));
    expect(() => verifyRelease(dir, '1.1.0')).toThrow(/release assets differ: expected CharacterPlayer\.Simple-1\.1\.0\.zip/);
    const oneMissing = expanded();
    unlinkSync(join(oneMissing, 'CharacterPlayer.Simple-1.1.0.zip'));
    expect(() => verifyRelease(oneMissing, '1.1.0')).toThrow(/release assets differ/);
  });

  it('reject unexpected, unlisted and corrupted 1.1.0 assets', () => {
    const extra = expanded();
    writeFileSync(join(extra, 'PandaDemo.charpack'), 'PK');
    expect(() => verifyRelease(extra, '1.1.0')).toThrow(/release assets differ/);
    const unlisted = expanded();
    writeFileSync(join(unlisted, 'SHA256SUMS.txt'), readFileSync(join(unlisted, 'SHA256SUMS.txt'), 'utf8').split('\n').filter((l) => !l.includes('Browser')).join('\n'));
    expect(() => verifyRelease(unlisted, '1.1.0')).toThrow(/lists/);
    const swapped = expanded();
    writeFileSync(join(swapped, 'CharacterRuntime.Browser-1.1.0.zip'), browserZip('1.1.0', { 'README.md': browserReadme('1.1.0') + '\nchanged\n' }));
    expect(() => verifyRelease(swapped, '1.1.0')).toThrow(/checksum mismatch: CharacterRuntime\.Browser-1\.1\.0\.zip/);
    const corrupt = Buffer.from(browserZip('1.1.0'));
    corrupt[30 + 'CharacterRuntime.Browser/LICENSE'.length + 4] ^= 0xff; // inside the deflated LICENSE
    expect(() => verifyRelease(expanded('1.1.0', { browser: corrupt }), '1.1.0')).toThrow(/LICENSE: (CRC or size mismatch|cannot be decompressed)/);
  });

  it('reject archives of another version', () => {
    expect(() => verifyRelease(expanded('1.1.0', { browser: browserZip('1.0.9') }), '1.1.0')).toThrow(/does not start with the 1\.1\.0/);
    expect(() => verifyRelease(expanded('1.1.0', { simple: simpleZip('1.1.0', { 'README.md': '# CharacterPlayer.Simple\n\nCharacterRuntime.JS 1.2.0\n' }) }), '1.1.0'))
      .toThrow(/README\.md does not name CharacterRuntime\.JS 1\.1\.0/);
  });

  it('reject a sample whose bundle is not the browser distribution\'s', () => {
    const other = bundle('1.1.0', 'character-runtime.min.js').replace('"use strict";', '"use strict";/* other build */');
    expect(() => verifyRelease(expanded('1.1.0', { simple: simpleZip('1.1.0', { 'character-runtime.min.js': other }) }), '1.1.0'))
      .toThrow(/contain different character-runtime\.min\.js files/);
  });
});

describe('the browser distribution', () => {
  it('holds exactly the four bundles, LICENSE and README below CharacterRuntime.Browser/', () => {
    expect(BROWSER_FILES).toEqual(['LICENSE', 'README.md', ...BUNDLES]);
    expect(verifyBrowserDistribution(browserZip('1.1.0'), '1.1.0')).toMatchObject({ files: 6, exports: API.length });
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.esm.min.js': null }), '1.1.0')).toThrow(/missing character-runtime\.esm\.min\.js/);
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'demo.html': '<p>' }), '1.1.0')).toThrow(/unexpected file CharacterRuntime\.Browser\/demo\.html/);
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.js.map': '{}' }), '1.1.0')).toThrow(/unexpected file/);
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'Master.png': 'x' }), '1.1.0')).toThrow(/private or development asset CharacterRuntime\.Browser\/Master\.png/);
    expect(() => verifyBrowserDistribution(zip('x', { 'character-runtime.js': bundle('1.1.0', 'character-runtime.js') }), '1.1.0')).toThrow(/unexpected file x\/character-runtime\.js/);
  });

  it('requires the MIT License in the archive and in every bundle banner', () => {
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { LICENSE: 'Apache License\n' }), '1.1.0')).toThrow(/the license is not MIT/);
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { LICENSE: `${LICENSE}Extra clause.\n` }), '1.1.0')).toThrow(/lacks the license line 'Extra clause\.'/);
    const noBanner = bundle('1.1.0', 'character-runtime.js').replace(/^\/\*![\s\S]*?\*\/\n/, '');
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.js': noBanner }), '1.1.0')).toThrow(/character-runtime\.js does not start with the 1\.1\.0/);
  });

  it('requires both README examples and a filled-in version', () => {
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'README.md': '# CharacterRuntime.JS {{version}}' }), '1.1.0')).toThrow(/does not name CharacterRuntime\.JS 1\.1\.0.*placeholder.*classic-script.*ES module/);
  });

  it('requires one public API in all four bundles, without imports, remote URLs or local paths', () => {
    const fewer = bundle('1.1.0', 'character-runtime.esm.min.js', API.slice(1));
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.esm.min.js': fewer }), '1.1.0')).toThrow(/character-runtime\.esm\.min\.js exports differ/);
    const all = (names: string[]) => Object.fromEntries(BUNDLES.map((f) => [f, bundle('1.1.0', f, names)]));
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', all(['AgentHost'])), '1.1.0')).toThrow(/do not export BrowserCharacterHost/);
    const imports = bundle('1.1.0', 'character-runtime.esm.js').replace('class AgentHost {}', "import { x } from './other.js';\nclass AgentHost {}");
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.esm.js': imports }), '1.1.0')).toThrow(/imports other modules/);
    const remote = bundle('1.1.0', 'character-runtime.js').replace('class AgentHost {}', 'class AgentHost { u = "https://cdn.example.com/x.js"; }');
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.js': remote }), '1.1.0')).toThrow(/refers to https:\/\/cdn\.example\.com\/x\.js/);
    const local = bundle('1.1.0', 'character-runtime.min.js').replace('class AgentHost {}', 'class AgentHost { p = "C:\\\\Agent\\\\src"; }');
    expect(() => verifyBrowserDistribution(browserZip('1.1.0', { 'character-runtime.min.js': local }), '1.1.0')).toThrow(/local path in character-runtime\.min\.js/);
  });

  it('reads the exports of IIFE and ES module bundles', () => {
    for (const f of BUNDLES) expect(bundleExports(bundle('1.1.0', f).replace(/^\/\*![\s\S]*?\*\//, ''), f.includes('.esm.') ? 'es' : 'iife'), f).toEqual(API);
    expect(bundleExports('export { a as b, c };', 'es')).toEqual(['b', 'c']);
    expect(bundleExports('console.log(1)', 'iife')).toBeNull();
  });
});

describe('the portable CharacterPlayer.Simple sample', () => {
  it('holds exactly the page, the bundle, the compiled character and the notices below CharacterPlayer.Simple/', () => {
    expect(SIMPLE_FILES).toEqual(['CHARACTER.md', 'LICENSE', 'PandaDemo.acs', 'README.md', 'character-runtime.min.js', 'index.html', 'main.js', 'styles.css']);
    expect(verifySimpleSample(simpleZip('1.1.0'), '1.1.0').files).toBe(8);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'CharacterPlayer.Simple/PandaDemo.charpack': 'PK' }), '1.1.0')).toThrow(/private or development asset CharacterPlayer\.Simple\/PandaDemo\.charpack/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'CharacterPlayer.Simple/Frames/0000.png': 'x' }), '1.1.0')).toThrow(/private or development asset/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'CharacterPlayer.Simple/Idle.gif': 'x' }), '1.1.0')).toThrow(/private or development asset/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'PandaDemo.acs': null }), '1.1.0')).toThrow(/missing PandaDemo\.acs/);
  });

  it('keeps the character apart from the MIT License and names its checksum', () => {
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'CHARACTER.md': '# Panda Demo\n\nMIT\n' }), '1.1.0')).toThrow(/apart from the MIT License.*SHA-256 of PandaDemo\.acs/);
    const other = Buffer.concat([ACS, Buffer.from([1])]);
    const notice = simpleFiles('1.1.0')['CHARACTER.md'] as string;
    expect(() => verifySimpleSample(zip('CharacterPlayer.Simple', { ...simpleFiles('1.1.0'), 'PandaDemo.acs': other, 'CHARACTER.md': notice }), '1.1.0')).toThrow(/does not name the SHA-256/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'PandaDemo.acs': Buffer.from('not an acs file') }), '1.1.0')).toThrow(/not a compiled ACS 2\.x character/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { LICENSE: 'Proprietary' }), '1.1.0')).toThrow(/the license is not MIT/);
  });

  it('refers only to its own files by relative paths', () => {
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'index.html': '<script src="https://cdn.example.com/character-runtime.min.js"></script>' }), '1.1.0'))
      .toThrow(/index\.html refers to https:\/\/cdn\.example\.com\/character-runtime\.min\.js, which is not a local relative path/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'index.html': '<script src="../../artifacts/standalone/character-runtime.min.js"></script>' }), '1.1.0')).toThrow(/not a local relative path/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'main.js': "const CHARACTER_URL = 'Other.acs';" }), '1.1.0')).toThrow(/main\.js refers to Other\.acs, which is not distributed/);
    expect(() => verifySimpleSample(simpleZip('1.1.0', { 'main.js': "fetch('C:\\\\Users\\\\me\\\\x')" }), '1.1.0')).toThrow(/local path in main\.js/);
  });
});

describe('release tooling', () => {
  it('stays self-contained so that the publication workflow can run the validator of a tag alone', () => {
    const source = readFileSync('tools/release/release-assets.mjs', 'utf8');
    const imports = [...source.matchAll(/^import [^;]*? from '([^']+)';/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) expect(specifier, specifier).toMatch(/^node:/);
    const publisher = readFileSync('tools/release/npm-publish.mjs', 'utf8');
    for (const [, specifier] of publisher.matchAll(/^import [^;]*? from '([^']+)';/gm)) expect(specifier, specifier).toMatch(/^(node:|\.\/release-assets\.mjs$)/);
  });

  it('has a declaration file for every JavaScript helper that TypeScript tests import, ready to be committed', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
    const tests = [...files('tests'), ...files('samples/CharacterPlayer.Web/tests')].filter((f) => f.endsWith('.ts'));
    const helpers = new Set<string>();
    for (const test of tests)
      for (const [, specifier] of readFileSync(test, 'utf8').matchAll(/from '(\.{1,2}\/[^']+\.mjs)'/g)) helpers.add(join(dirname(test), specifier!));
    expect(helpers.size).toBeGreaterThan(3);
    // Outside a Git work tree (an exported source copy) only the declarations themselves are checked.
    const git = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { encoding: 'utf8' }).stdout?.trim() === 'true';
    for (const helper of helpers) {
      const declaration = helper.replace(/\.mjs$/, '.d.mts');
      expect(existsSync(declaration), declaration).toBe(true);
      if (git) for (const file of [helper, declaration])
        expect(spawnSync('git', ['check-ignore', '-q', file]).status, `${file} is ignored by Git`).toBe(1);
    }
  });
});
