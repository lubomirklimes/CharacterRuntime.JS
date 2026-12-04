// Packages written by ordinary archive tools satisfy the profile of CharacterPack.md §10.1: Python's zipfile (seekable output: sizes in
// the local headers; non-seekable output: data descriptors), Info-ZIP `zip` and .NET's ZipArchive (through PowerShell). Each tool runs
// only where it is installed; the profile violations of common tools (block padding, deflated directory entries) are refused.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CharacterPack } from '../../src/pack/index.js';
import { concat, FakeChecker, TestPack, ZipItem } from './kit.js';

function available(command: string, args: string[]): boolean {
  try {
    execFileSync(command, args, { stdio: 'ignore', timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

const python = ['python3', 'python'].find((c) => available(c, ['-c', 'import zipfile']));
const infoZip = available('zip', ['-v']);
const powershell = process.platform === 'win32' && available('powershell', ['-NoProfile', '-Command', 'exit 0']);

const work = mkdtempSync(join(tmpdir(), 'charpack-interop-'));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Writes the files of `p` (the manifest first) to a fresh directory; returns it and the archive paths in order. */
function source(p: TestPack, name: string): { dir: string; paths: string[] } {
  const dir = join(work, name);
  const files: [string, Uint8Array][] = [['characterpack.json', p.manifestJson()], ...p.files.map((f) => [f.path, f.data] as [string, Uint8Array])];
  for (const [path, data] of files) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  }
  return { dir, paths: files.map(([path]) => path) };
}

function sample(): TestPack {
  const p = TestPack.valid();
  p.resource('empty', 'text/plain', new Uint8Array(0));
  return p;
}

function assertValid(bytes: Uint8Array): void {
  const result = CharacterPack.open(bytes);
  expect(result.error).toBeNull();
  const pack = result.pack!;
  expect(pack.validate('deep', new FakeChecker()).result).toBe('valid');
  expect(pack.readResource('empty').succeeded).toBe(true);
}

describe('archives written by other tools', () => {
  it.skipIf(!python).each([['seekable', false], ['streamed (data descriptors)', true]])('opens Python zipfile output, %s', (label, streamed) => {
    const { dir, paths } = source(sample(), 'python-' + (streamed ? 'stream' : 'file'));
    const out = join(work, `python-${streamed ? 'stream' : 'file'}.charpack`);
    const script = [
      'import io, sys, zipfile',
      'src, out, streamed, names = sys.argv[1], sys.argv[2], sys.argv[3] == "1", sys.argv[4:]',
      'class Forward(io.RawIOBase):',
      '    def __init__(self): self.data = bytearray()',
      '    def writable(self): return True',
      '    def write(self, b): self.data += b; return len(b)',
      'target = Forward() if streamed else open(out, "wb")',
      'with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as z:',
      '    for n in names:',
      '        with open(src + "/" + n, "rb") as f: data = f.read()',
      '        if streamed:',
      '            with z.open(zipfile.ZipInfo(n, (2026, 1, 1, 0, 0, 0)), "w") as w: w.write(data)',
      '        else: z.writestr(zipfile.ZipInfo(n, (2026, 1, 1, 0, 0, 0)), data, zipfile.ZIP_DEFLATED)',
      'if streamed: open(out, "wb").write(target.data)',
      'else: target.close()',
    ].join('\n');
    execFileSync(python!, ['-c', script, dir, out, streamed ? '1' : '0', ...paths], { timeout: 60_000 });
    const bytes = new Uint8Array(readFileSync(out));
    if (streamed) expect(bytes[6]! & 8).toBe(8); // the first local header announces a data descriptor
    assertValid(bytes);
    expect(label).toBeTruthy();
  });

  it.skipIf(!infoZip)('opens Info-ZIP output', () => {
    const { dir, paths } = source(sample(), 'infozip');
    const out = join(work, 'infozip.charpack');
    execFileSync('zip', ['-q', '-X', '-D', out, ...paths], { cwd: dir, timeout: 60_000 });
    assertValid(new Uint8Array(readFileSync(out)));
  });

  it.skipIf(!powershell)('opens .NET ZipArchive output', () => {
    const { dir, paths } = source(sample(), 'dotnet');
    const out = join(work, 'dotnet.charpack');
    const script = [
      'Add-Type -AssemblyName System.IO.Compression',
      '$src = $args[0]; $out = $args[1]',
      '$stream = [System.IO.File]::Create($out)',
      '$zip = New-Object System.IO.Compression.ZipArchive($stream, [System.IO.Compression.ZipArchiveMode]::Create)',
      'foreach ($n in $args[2..($args.Length - 1)]) {',
      '  $e = $zip.CreateEntry($n, [System.IO.Compression.CompressionLevel]::Optimal)',
      '  $w = $e.Open(); $b = [System.IO.File]::ReadAllBytes((Join-Path $src $n)); $w.Write($b, 0, $b.Length); $w.Dispose()',
      '}',
      '$zip.Dispose(); $stream.Dispose()',
    ].join('\n');
    const file = join(work, 'write.ps1');
    writeFileSync(file, script);
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file, dir, out, ...paths], { timeout: 120_000 });
    assertValid(new Uint8Array(readFileSync(out)));
  });
});

describe('profile violations of ordinary tools', () => {
  it('refuses block-padded archives and deflated directory entries', () => {
    const valid = TestPack.minimal().build();
    expect(CharacterPack.open(valid).succeeded).toBe(true);
    // bsdtar writing a ZIP to standard output pads it with zero bytes to its 10,240-byte block size.
    const padded = concat(valid, new Uint8Array(10_240 - (valid.length % 10_240)));
    expect(CharacterPack.open(padded).error?.code).toBe('archive-structure');
    // Python 3.9's ZipFile.writestr("dir/", b"") deflates directory entries (a 2-byte stream).
    const p = TestPack.minimal();
    p.zip = (zip) => {
      const item = new ZipItem('characters/', new Uint8Array(0), true);
      item.compressed = Uint8Array.from([0x03, 0x00]);
      zip.items.splice(1, 0, item);
    };
    const refused = p.open();
    expect([refused.error?.code, refused.error?.path]).toEqual(['invalid-path', 'characters/']);
  });

  it('accepts the UTF-8 flag on ASCII names', () => {
    const p = TestPack.valid();
    p.zip = (zip) => zip.items.forEach((i) => (i.extraFlags = 0x0800));
    const bytes = p.build();
    expect(bytes[6]! & 0x08).toBe(0);
    expect((bytes[7]! << 8) & 0x0800).toBe(0x0800);
    expect(CharacterPack.open(bytes).pack!.validate('deep', new FakeChecker()).result).toBe('valid');
  });
});
