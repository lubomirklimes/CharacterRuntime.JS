import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseTag, readTarGz, readZip, verifyNpmPackage, verifyRelease, verifyWebPlayer, writeSums, writeZip,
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
