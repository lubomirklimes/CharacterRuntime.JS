// Opening from every kind of input, lazy and verified reads (CharacterPack.md §10.2, §12), isolation of failures, close, and the
// asynchronous operations.
import { describe, expect, it } from 'vitest';
import { DisposedError } from '../../src/acs/errors.js';
import { CharacterResources } from '../../src/core/resources.js';
import { CharacterPack, PackVersion, packInputFromBlob, type AsyncPackInput, type PackInput } from '../../src/pack/index.js';
import { conformanceInput } from '../helpers/inputs.js';
import { ACS, concat, enc, FakeChecker, JPEG, sha, TestPack, type JsonObject } from './kit.js';

const validBytes = TestPack.valid().build();

/** A synchronous input that records every range read. */
function recording(bytes: Uint8Array): PackInput & { reads: { offset: number; length: number }[]; closed: boolean } {
  const input = {
    length: bytes.length, reads: [] as { offset: number; length: number }[], closed: false,
    read(offset: number, length: number) {
      if (input.closed) throw new Error('closed');
      input.reads.push({ offset, length });
      return bytes.slice(offset, offset + length);
    },
    close() {
      input.closed = true;
    },
  };
  return input;
}

describe('inputs', () => {
  it('opens bytes, array buffers and views without copying', () => {
    expect(CharacterPack.open(validBytes).succeeded).toBe(true);
    expect(CharacterPack.open(validBytes.slice().buffer).succeeded).toBe(true);
    const larger = concat([1, 2, 3], validBytes, [4, 5]);
    expect(CharacterPack.open(larger.subarray(3, 3 + validBytes.length)).succeeded).toBe(true);
    expect(CharacterPack.open(new DataView(larger.buffer, 3, validBytes.length)).succeeded).toBe(true);
  });

  it('opens a synchronous host input and closes it with the pack or a failed open', () => {
    const input = recording(validBytes);
    const pack = CharacterPack.open(input).pack!;
    expect(pack.readResource('photo').bytes).toEqual(JPEG);
    pack.close();
    expect(input.closed).toBe(true);
    const failed = recording(validBytes.subarray(0, validBytes.length - 1));
    expect(CharacterPack.open(failed).succeeded).toBe(false);
    expect(failed.closed).toBe(true);
  });

  it('opens a Blob with random access and reads asynchronously', async () => {
    const blob = new Blob([validBytes as BlobPart]);
    const result = await CharacterPack.openAsync(blob);
    const pack = result.pack!;
    expect(pack.manifest.id).toBe('org.example.test');
    expect((await pack.readResourceAsync('photo')).bytes).toEqual(JPEG);
    expect((await pack.readScriptAsync('intro', ['cs'])).language).toBe('cs');
    expect((await pack.openCharacterAsync('robot')).format).toBe('acs2');
    expect((await pack.validateAsync('content', new FakeChecker())).result).toBe('valid');
    // A pack of an asynchronous input has no synchronous reads.
    expect(() => pack.readResource('photo')).toThrow(TypeError);
    pack.close();
    await expect(pack.readResourceAsync('photo')).rejects.toThrow(DisposedError);
  });

  it('reads only the ranges it needs from a Blob', async () => {
    const reads: { offset: number; length: number }[] = [];
    const blob = packInputFromBlob(new Blob([validBytes as BlobPart]));
    const input: AsyncPackInput = { length: blob.length, read: (offset, length) => (reads.push({ offset, length }), blob.read(offset, length)) };
    const pack = (await CharacterPack.openAsync(input)).pack!;
    expect(reads.length).toBeGreaterThan(0);
    reads.length = 0;
    await pack.readResourceAsync('photo');
    const photo = pack.directory.find('res/photo.jpg')!;
    expect(reads).toEqual([{ offset: photo.dataOffset, length: photo.compressedSize }]);
  });

  it('gives the same results synchronously and asynchronously', async () => {
    const sync = CharacterPack.open(validBytes).pack!;
    const async = (await CharacterPack.openAsync(validBytes)).pack!;
    expect(async.digest).toBe(sync.digest);
    // A pack opened asynchronously from bytes also allows the synchronous reads.
    expect(async.readResource('speech').bytes).toEqual(sync.readResource('speech').bytes);
    expect((await sync.readResourceAsync('license')).bytes).toEqual(sync.readResource('license').bytes);
    expect(await async.validateAsync('deep', new FakeChecker())).toEqual(sync.validate('deep', new FakeChecker()));
  });

  it('throws for misuse and input failures', () => {
    expect(() => CharacterPack.open(42 as unknown as Uint8Array)).toThrow(TypeError);
    expect(() => CharacterPack.open(validBytes, { limits: { maxEntryBytes: 1.5 } })).toThrow(RangeError);
    const failing: PackInput = { length: validBytes.length, read: () => { throw new Error('device lost'); } };
    expect(() => CharacterPack.open(failing)).toThrow('device lost');
    const short: PackInput = { length: validBytes.length, read: (o, n) => validBytes.subarray(o, o + n - 1) };
    expect(() => CharacterPack.open(short)).toThrow(/returned/);
  });
});

describe('laziness', () => {
  it('inflates only the manifest when opening', () => {
    const pack = CharacterPack.open(validBytes).pack!;
    expect(pack.inflatedEntries).toBe(1);
    pack.readResource('photo');
    expect(pack.inflatedEntries).toBe(2);
    pack.openCharacter('robot');
    expect(pack.inflatedEntries).toBe(3);
    // Every read verifies again (nothing is cached).
    pack.readResource('photo');
    expect(pack.inflatedEntries).toBe(4);
  });

  it('never touches the data of other entries', () => {
    // A stored last entry larger than the end-record search window, so that the window holds only that entry's data.
    const p = TestPack.valid();
    p.resource('padding', 'text/plain', Uint8Array.from({ length: 70_000 }, (_, i) => 0x61 + (i % 26)));
    p.files[p.files.length - 1]!.deflate = false;
    const input = recording(p.build());
    const pack = CharacterPack.open(input).pack!;
    const manifest = pack.directory.find('characterpack.json')!, padding = pack.directory.find('res/padding.txt')!;
    expect(pack.directory.entries).toHaveLength(13);
    for (const e of pack.directory.entries.filter((x) => x !== manifest && x !== padding && x.compressedSize > 0))
      expect(input.reads.some((r) => r.offset < e.dataOffset + e.compressedSize && e.dataOffset < r.offset + r.length), e.name).toBe(false);
    input.reads.length = 0;
    pack.readResource('photo');
    const photo = pack.directory.find('res/photo.jpg')!;
    for (const r of input.reads) expect(r.offset >= photo.dataOffset && r.offset + r.length <= photo.end).toBe(true);
  });
});

describe('verified reads and isolation', () => {
  it('verifies each read; a failure affects only that entry', () => {
    const p = TestPack.valid();
    (p.manifest['resources'] as JsonObject[]).find((o) => o['id'] === 'photo')!['sha256'] = sha(Uint8Array.from([1]));
    const pack = p.openValid();
    const bad = pack.readResource('photo');
    expect(bad.succeeded).toBe(false);
    expect([bad.error!.code, bad.error!.path]).toEqual(['integrity', 'res/photo.jpg']);
    expect(bad.bytes).toBeNull();
    expect(pack.readResource('preview').succeeded).toBe(true);
    expect(pack.openCharacter('robot').succeeded).toBe(true);
    expect(pack.readResource('photo').error?.code).toBe('integrity');
    const report = pack.validate('content', new FakeChecker());
    expect(report.result).toBe('invalid');
    expect(report.diagnostics.map((d) => d.code)).toEqual(['integrity']);
  });

  it('reports corrupt data as decompression of that entry', () => {
    const layout = TestPack.valid().toZip().build();
    const photo = CharacterPack.open(layout.bytes).pack!.directory.find('res/photo.jpg')!;
    layout.bytes[photo.dataOffset + 2]! ^= 0x10;
    const pack = CharacterPack.open(layout.bytes).pack!;
    expect(pack.readResource('photo').error?.code).toBe('decompression');
    expect(pack.readResource('preview').succeeded).toBe(true);
  });

  it('runs content checks on resource reads', () => {
    const p = TestPack.minimal();
    p.resource('pic', 'image/png', JPEG);
    const result = p.openValid().readResource('pic');
    expect([result.error?.code, result.error?.path, result.type]).toEqual(['content-type-mismatch', 'res/pic.png', 'image/png']);
  });

  it('keeps the bytes of scripts and drops a BOM from their text', () => {
    const bom = concat([0xef, 0xbb, 0xbf], enc('Public Sub Main()\nEnd Sub'));
    const invalid = Uint8Array.from([0x61, 0xff, 0x62]);
    const p = TestPack.minimal();
    p.manifest['requires'] = { characterScript: '1.0' };
    p.array('scripts').push({ id: 'bom', path: 'scripts/bom.charscript', size: bom.length, sha256: sha(bom), entries: ['Main'] });
    p.array('scripts').push({ id: 'bad', path: 'scripts/bad.charscript', size: invalid.length, sha256: sha(invalid), entries: ['Main'] });
    p.file('scripts/bom.charscript', bom).file('scripts/bad.charscript', invalid);
    const pack = p.openValid();
    const script = pack.readScript('bom');
    expect(script.text).toBe('Public Sub Main()\nEnd Sub');
    expect(script.bytes).toEqual(bom);
    expect(script.language).toBeNull();
    const odd = pack.readScript('bad');
    expect(odd.succeeded).toBe(true);
    expect(odd.text).toBe('a�b');
  });

  it('reports unknown ids as values', () => {
    const pack = CharacterPack.open(validBytes).pack!;
    expect(pack.openCharacter('nobody').error?.code).toBe('unknown-id');
    expect(pack.readScript('nothing').error?.code).toBe('unknown-id');
    expect(pack.readResource('none').error?.code).toBe('unknown-id');
    expect(pack.readResource('none').succeeded).toBe(false);
    expect(pack.openCharacter('nobody').entry).toBeNull();
  });

  it('opens characters with the existing readers', () => {
    const p = TestPack.minimal();
    p.character('old', conformanceInput('acs15-plain131'));
    p.character('broken', Uint8Array.from([0xc3, 0xab, 0xcd, 0xab, 1, 2, 3]));
    p.character('text', enc('not a character'));
    p.character('other', ACS, 'characters/other.acs', (e) => (e['guid'] = '00000000-0000-4000-8000-000000000000'));
    const pack = p.openValid();
    const old = pack.openCharacter('old');
    expect(old.error).toBeNull();
    expect(old.format).toBe('acs15');
    expect(old.source!.name).toBe('org.example.test/old');
    const broken = pack.openCharacter('broken');
    expect(broken.error?.code).toBe('character-invalid');
    expect(broken.error?.detail).toBeTruthy();
    expect(broken.format).toBe('acs2');
    const text = pack.openCharacter('text');
    expect([text.error?.code, text.error?.detail]).toEqual(['character-invalid', 'signature']);
    const other = pack.openCharacter('other');
    expect([other.error?.code, other.error?.path]).toEqual(['character-mismatch', 'characters/other.acs']);
    expect(other.source).toBeNull();
  });

  it('compares script support with requires', () => {
    const pack = CharacterPack.open(validBytes).pack!;
    expect(pack.checkScriptSupport(PackVersion.of(1, 0))).toBeNull();
    expect(pack.checkScriptSupport(PackVersion.of(1, 3))).toBeNull();
    const p = TestPack.valid();
    p.manifest['requires'] = { characterScript: '1.2' };
    const newer = p.openValid();
    const d = newer.checkScriptSupport(PackVersion.of(1, 1));
    expect([d?.code, d?.path, d?.severity]).toEqual(['script-unsupported', '/requires/characterScript', 'error']);
    expect(newer.checkScriptSupport(PackVersion.of(2, 0))).toBeNull();
    expect(TestPack.minimal().openValid().checkScriptSupport(PackVersion.of(0, 1))).toBeNull();
  });
});

describe('close', () => {
  it('releases the input and keeps the results', () => {
    const pack = CharacterPack.open(validBytes).pack!;
    const character = pack.openCharacter('robot').source!;
    const resource = pack.readResource('photo').bytes;
    pack.close();
    expect(() => pack.readResource('photo')).toThrow(DisposedError);
    expect(() => pack.readScript('intro')).toThrow(DisposedError);
    expect(() => pack.openCharacter('robot')).toThrow(DisposedError);
    expect(() => pack.validate('structure')).toThrow(DisposedError);
    expect(pack.manifest.id).toBe('org.example.test');
    expect(pack.selectResource('photo')).not.toBeNull();
    expect(resource).toEqual(JPEG);
    expect(character.character.animations.length).toBeGreaterThan(0);
    new CharacterResources(character).checkAnimation(0);
    pack.close();
  });
});
