// The restricted ZIP profile of CharacterPack.md §10.1: every row, the order of the rows, and the accepted variants.
import { describe, expect, it } from 'vitest';
import { CharacterPack, type PackOptions } from '../../src/pack/index.js';
import { ACS, concat, enc, L, TestPack, TestZip, type ZipLayout } from './kit.js';

const error = (bytes: Uint8Array, options?: PackOptions) => CharacterPack.open(bytes, options).error;
const code = (bytes: Uint8Array, options?: PackOptions) => error(bytes, options)?.code ?? null;
const limits = (l: PackOptions['limits']): PackOptions => ({ limits: l });

/** The minimal package as a ZIP to change: entry 0 the manifest, entry 1 the character. */
function zip(configure?: (z: TestZip) => void): TestZip {
  const z = TestPack.minimal().toZip();
  configure?.(z);
  return z;
}
const layout = (configure?: (z: TestZip) => void): ZipLayout => zip(configure).build();

describe('accepted variants', () => {
  it('opens the minimal package', () => expect(error(layout().bytes)).toBeNull());

  it.each([[12, true], [16, true], [12, false], [16, false]])('accepts data descriptors of %i bytes (zero local fields: %s)', (descriptor, zeroLocal) => {
    const bytes = layout((z) => z.items.forEach((i) => { i.descriptor = descriptor; i.zeroLocalFields = zeroLocal; })).bytes;
    const pack = CharacterPack.open(bytes).pack!;
    expect(pack).not.toBeNull();
    expect(pack.openCharacter('robot').succeeded).toBe(true);
  });

  it('accepts stored entries, comments, extra fields and directories', () => {
    const bytes = layout((z) => {
      z.comment = enc('a comment PK\x03\x04');
      for (const i of z.items) {
        i.deflate = false;
        i.localExtra = Uint8Array.from([0x55, 0x54, 1, 0, 7]);
        i.centralExtra = Uint8Array.from([0x75, 0x78, 0, 0]);
        i.centralComment = enc('c');
      }
      z.add('characters/', new Uint8Array(0), false, (i) => { i.versionMadeBy = 0x0314; i.externalAttributes = 0x41ed0010; });
      z.items[1]!.versionMadeBy = 0x0314;
      z.items[1]!.externalAttributes = 0x81a40000;
    }).bytes;
    const result = CharacterPack.open(bytes);
    expect(result.error).toBeNull();
    expect(result.pack!.openCharacter('robot').succeeded).toBe(true);
  });

  it('requires both sizes 0 on directory entries', () => {
    expect(code(layout((z) => z.add('characters/', new Uint8Array(0), true)).bytes)).toBe('invalid-path');
    // Thousands of empty stored blocks inflate to nothing and hide 10 KB inside a "directory".
    const filler = concat(...new Array(2000).fill([0x00, 0x00, 0x00, 0xff, 0xff]), [0x03, 0x00]);
    const e = error(layout((z) => z.add('characters/', new Uint8Array(0), true, (i) => (i.compressed = filler))).bytes);
    expect(e?.code).toBe('invalid-path');
    expect(e?.path).toBe('characters/');
    expect(error(layout((z) => z.add('characters/', new Uint8Array(0), false)).bytes)).toBeNull();
  });

  it('finds the end record behind the longest comment', () => {
    expect(error(layout((z) => (z.comment = new Uint8Array(65535).fill(0x78))).bytes)).toBeNull();
  });

  it('accepts entries stored in any order', () => {
    // The central directory lists the character first, the manifest second, while the data is in the opposite order.
    const l = layout();
    const [first, second] = [l.central[0]!, l.central[1]!];
    const swapped = concat(l.bytes.subarray(0, first), l.bytes.subarray(second, l.end), l.bytes.subarray(first, second), l.bytes.subarray(l.end));
    expect(code(swapped)).toBeNull();
  });
});

describe('row 1: the end record', () => {
  it('refuses archives too small or without an end record', () => {
    expect(code(new Uint8Array(0))).toBe('archive-structure');
    expect(code(new Uint8Array(21))).toBe('archive-structure');
    expect(code(new Uint8Array(100))).toBe('archive-structure');
    const bytes = layout().bytes;
    expect(code(bytes.subarray(0, bytes.length - 1))).toBe('archive-structure');
    expect(code(bytes.subarray(0, bytes.length - 22))).toBe('archive-structure');
  });

  it.each([1, 2, 22, 1000])('refuses %i trailing bytes after the end record', (count) => {
    expect(code(layout((z) => (z.trailing = new Uint8Array(count))).bytes)).toBe('archive-structure');
  });

  it('refuses a comment length longer than the archive', () => {
    const l = layout((z) => (z.comment = enc('abc')));
    l.u16(l.end + 20, 4);
    expect(code(l.bytes)).toBe('archive-structure');
  });

  it('refuses a comment containing the end signature', () => {
    const e = error(layout((z) => (z.comment = Uint8Array.from([0x78, 0x50, 0x4b, 0x05, 0x06, 0x79, 0x7a]))).bytes);
    expect(e?.code).toBe('archive-structure');
    expect(e?.message).toContain('end record');
  });

  it('takes the last end signature as the end record', () => {
    // A signature on the comment length (0x4B50, the comment starting 05 06) is the last one.
    const straddling = new Uint8Array(0x4b50);
    straddling[0] = 0x05;
    straddling[1] = 0x06;
    expect(code(layout((z) => (z.comment = straddling)).bytes)).toBe('archive-structure');
    // The comment is a complete end record of an empty archive at its own offset: the entries before it are unaccounted bytes.
    const plain = layout((z) => (z.comment = new Uint8Array(22)));
    const q = plain.end + 22;
    plain.bytes.set([0x50, 0x4b, 0x05, 0x06], q);
    plain.u32(q + 16, q);
    expect(code(plain.bytes)).toBe('archive-structure');
    // Partial signatures in the comment, and one cut by the end of the archive, are not end records.
    expect(code(layout((z) => (z.comment = Uint8Array.from([0x50, 0x4b, 0x05, 0x07, 0x05, 0x06, 0x50, 0x4b, 0x05]))).bytes)).toBeNull();
  });
});

describe('row 2: ZIP64, disks, counts, position', () => {
  it.each([L.endOnDisk, L.endTotal])('refuses ZIP64 counts (field %i)', (field) => {
    const l = layout();
    l.u16(l.end + field, 0xffff);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
  });

  it.each([L.endCentralSize, L.endCentralOffset])('refuses ZIP64 sizes and offsets (field %i)', (field) => {
    const l = layout();
    l.u32(l.end + field, 0xffffffff);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
  });

  it('refuses a ZIP64 locator before the end record', () => {
    expect(code(layout((z) => (z.beforeEnd = concat([0x50, 0x4b, 0x06, 0x07], new Uint8Array(16)))).bytes)).toBe('unsupported-archive-feature');
    expect(code(layout((z) => (z.beforeEnd = new Uint8Array(20))).bytes)).toBe('archive-structure');
  });

  it('refuses a ZIP64 locator inside the last central comment', () => {
    // The last central record's comment holds a second central directory (only the character), a ZIP64 end record naming it and a
    // locator naming that record: the classic directory still ends at the end record, but ZIP64 readers follow the locator.
    const plain = layout();
    const central = plain.end;
    const alternate = plain.bytes.slice(plain.central[1], plain.end);
    const z64 = new Uint8Array(56);
    const v = new DataView(z64.buffer);
    v.setUint32(0, 0x06064b50, true);
    v.setBigUint64(4, 44n, true);
    v.setUint16(12, 45, true);
    v.setUint16(14, 45, true);
    v.setBigUint64(24, 1n, true);
    v.setBigUint64(32, 1n, true);
    v.setBigUint64(40, BigInt(alternate.length), true);
    v.setBigUint64(48, BigInt(central), true);
    const locator = new Uint8Array(20);
    const lv = new DataView(locator.buffer);
    lv.setUint32(0, 0x07064b50, true);
    lv.setBigUint64(8, BigInt(central + alternate.length), true);
    lv.setUint32(16, 1, true);
    const comment = concat(alternate, z64, locator);
    const l = layout((z) => (z.items[1]!.centralComment = comment));
    expect(l.end - comment.length).toBe(central);
    const e = error(l.bytes);
    expect(e?.code).toBe('unsupported-archive-feature');
    expect(e?.message).toContain('locator');
    comment[comment.length - 20] = 0;
    expect(error(layout((z) => (z.items[1]!.centralComment = comment)).bytes)).toBeNull();
  });

  it.each([L.endDisk, L.endCentralDisk])('refuses multi-disk archives (field %i)', (field) => {
    const l = layout();
    l.u16(l.end + field, 1);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
  });

  it('refuses different entry counts', () => {
    const l = layout();
    l.u16(l.end + L.endOnDisk, 1);
    expect(code(l.bytes)).toBe('archive-structure');
  });

  it.each([[-1, 0], [1, 0], [0, -1], [0, 1]])('refuses a central directory not ending at the end record (%i, %i)', (offsetDelta, sizeDelta) => {
    const l = layout();
    l.u32(l.end + L.endCentralOffset, l.centralStart + offsetDelta);
    l.u32(l.end + L.endCentralSize, l.end - l.centralStart + sizeDelta);
    expect(code(l.bytes)).toBe('archive-structure');
  });

  it('requires the central directory to hold exactly its records', () => {
    let l = layout();
    l.u16(l.end + L.endOnDisk, 3).u16(l.end + L.endTotal, 3);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.u16(l.end + L.endOnDisk, 1).u16(l.end + L.endTotal, 1);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.u32(l.central[1]!, 0x02014b51);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.u16(l.central[1]! + 32, 2000);
    expect(code(l.bytes)).toBe('archive-structure');
  });
});

describe('row 3 and the package size', () => {
  it('limits the entry count', () => {
    const bytes = layout().bytes;
    expect(code(bytes, limits({ maxEntries: 1 }))).toBe('entry-limit');
    expect(code(bytes, limits({ maxEntries: 2 }))).toBeNull();
  });

  it('limits the package size', () => {
    const bytes = layout().bytes;
    expect(code(bytes, limits({ maxPackageBytes: bytes.length - 1 }))).toBe('size-limit');
    expect(code(bytes, limits({ maxPackageBytes: bytes.length }))).toBeNull();
  });

  it('refuses limits above the defaults as misuse', () => {
    expect(() => CharacterPack.open(layout().bytes, limits({ maxEntries: 4096 }))).toThrow(RangeError);
    expect(() => CharacterPack.open(layout().bytes, limits({ maxPackageBytes: 21 }))).toThrow(RangeError);
  });
});

describe('row 4: each record', () => {
  it.each([21, 45, 63])('refuses version needed %i', (version) => {
    expect(code(layout((z) => (z.items[1]!.versionNeeded = version)).bytes)).toBe('unsupported-archive-feature');
  });
  it.each([10, 0])('accepts version needed %i', (version) => {
    expect(code(layout((z) => (z.items[1]!.versionNeeded = version)).bytes)).toBeNull();
  });
  it.each([0x0001, 0x0040, 0x2000, 0x0041])('refuses encryption flags 0x%s', (flags) => {
    expect(code(layout((z) => (z.items[1]!.extraFlags = flags)).bytes)).toBe('unsupported-archive-feature');
  });
  it.each([0x0002, 0x0004, 0x0800])('accepts other flags 0x%s', (flags) => {
    expect(code(layout((z) => (z.items[1]!.extraFlags = flags)).bytes)).toBeNull();
  });
  it.each([1, 9, 12, 14, 93, 99])('refuses compression method %i', (method) => {
    const l = layout();
    l.u16(l.central[1]! + L.centralMethod, method).u16(l.local[1]! + L.localMethod, method);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
  });

  it('refuses stored entries with different sizes', () => {
    const l = layout((z) => (z.items[1]!.deflate = false));
    l.u32(l.central[1]! + L.centralUncompressed, l.readU32(l.central[1]! + L.centralUncompressed) + 1);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
  });

  it('refuses entries starting on another disk', () => {
    const l = layout();
    l.u16(l.central[1]! + L.centralDiskStart, 1);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
  });

  it('refuses ZIP64 extra fields', () => {
    expect(code(layout((z) => (z.items[1]!.centralExtra = concat([0x01, 0x00, 0x08, 0x00], new Uint8Array(8)))).bytes)).toBe('unsupported-archive-feature');
    expect(code(layout((z) => (z.items[1]!.centralExtra = Uint8Array.from([0x55, 0x54, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00]))).bytes)).toBe('unsupported-archive-feature');
    // An extra field whose data happens to contain 01 00 is not a ZIP64 field.
    expect(code(layout((z) => (z.items[1]!.centralExtra = Uint8Array.from([0x55, 0x54, 0x04, 0x00, 0x01, 0x00, 0x01, 0x00]))).bytes)).toBeNull();
  });

  const unicodePath = concat([0x75, 0x70, 0x0a, 0x00, 0x01, 0, 0, 0, 0], enc('a.acs'));

  it('refuses Unicode Path extra fields', () => {
    const central = error(layout((z) => (z.items[1]!.centralExtra = unicodePath)).bytes);
    expect(central?.code).toBe('unsupported-archive-feature');
    expect(central?.path).toBe('characters/robot.acs');
    expect(central?.message).toContain('Unicode Path');
    const local = error(layout((z) => (z.items[1]!.localExtra = unicodePath)).bytes);
    expect(local?.code).toBe('unsupported-archive-feature');
    expect(local?.message).toContain('local header');
    // A block header whose data runs past the field still counts; the id inside another block's data and 0x6375 do not.
    expect(code(layout((z) => (z.items[1]!.centralExtra = Uint8Array.from([0x75, 0x70, 0x20, 0x00, 0x01]))).bytes)).toBe('unsupported-archive-feature');
    expect(code(layout((z) => (z.items[1]!.centralExtra = Uint8Array.from([0x55, 0x54, 0x04, 0x00, 0x75, 0x70, 0x00, 0x00]))).bytes)).toBeNull();
    expect(code(layout((z) => (z.items[1]!.centralExtra = Uint8Array.from([0x75, 0x63, 0x05, 0x00, 0x01, 0, 0, 0, 0]))).bytes)).toBeNull();
    // Row 4 comes before row 5.
    expect(code(layout((z) => { z.items[0]!.name = 'Bad.json'; z.items[1]!.centralExtra = unicodePath; }).bytes)).toBe('unsupported-archive-feature');
  });
});

describe('rows 5–7: names, file types, duplicates', () => {
  it.each(['Characters/robot.acs', 'characters/../robot.acs', './robot.acs', '/robot.acs', 'characters//robot.acs', 'characters\\robot.acs',
    'characters/robot.acs/', 'con.acs', 'lpt1', 'robot .acs', 'robot.', '.robot', 'a/b/c/d/e/f/g/h/i'])('refuses the name %s', (name) => {
    expect(code(layout((z) => (z.items[1]!.name = name)).bytes)).toBe('invalid-path');
  });

  it('refuses non-ASCII names and reports them readably', () => {
    const e = error(layout((z) => (z.items[1]!.nameBytes = enc('characters/röbot.acs'))).bytes);
    expect(e?.code).toBe('invalid-path');
    expect(e?.path).toBe('characters/röbot.acs');
    expect(error(layout((z) => (z.items[1]!.nameBytes = Uint8Array.from([0x61, 0xff, 0x62]))).bytes)?.path).toBe('a�b');
    expect(code(layout((z) => (z.items[1]!.nameBytes = Uint8Array.from([0x61, 0x00, 0x62]))).bytes)).toBe('invalid-path');
  });

  it('requires directory entries to be a valid path with size 0', () => {
    expect(code(layout((z) => z.add('characters/', Uint8Array.from([1]), false)).bytes)).toBe('invalid-path');
    expect(code(layout((z) => z.add('Characters/', new Uint8Array(0), false)).bytes)).toBe('invalid-path');
    expect(code(layout((z) => z.add('/', new Uint8Array(0), false)).bytes)).toBe('invalid-path');
  });

  it.each([0xa1ff, 0xa000])('refuses symbolic links (mode 0x%s)', (mode) => {
    expect(code(layout((z) => { z.items[1]!.versionMadeBy = 0x031e; z.items[1]!.externalAttributes = mode * 0x10000; }).bytes)).toBe('symlink');
  });

  it.each([0x1000, 0x2000, 0x6000, 0xc000])('refuses special files (mode 0x%s)', (mode) => {
    expect(code(layout((z) => { z.items[1]!.versionMadeBy = 0x0314; z.items[1]!.externalAttributes = mode * 0x10000; }).bytes)).toBe('invalid-entry');
  });

  it('requires Unix types to agree with the name', () => {
    expect(code(layout((z) => { z.items[1]!.versionMadeBy = 0x0314; z.items[1]!.externalAttributes = 0x41ed0000; }).bytes)).toBe('invalid-entry');
    expect(code(layout((z) => z.add('characters/', new Uint8Array(0), false, (i) => { i.versionMadeBy = 0x0314; i.externalAttributes = 0x81a40000; })).bytes)).toBe('invalid-entry');
  });

  it.each([0x0014, 0x0a14, 0x1314, 0x1e14])('reads file types under every host (made by 0x%s)', (madeBy) => {
    const with_ = (attributes: number) => code(layout((z) => { z.items[1]!.versionMadeBy = madeBy; z.items[1]!.externalAttributes = attributes; }).bytes);
    expect(with_(0xa1ff0000)).toBe('symlink');
    expect(with_(0x11a40000)).toBe('invalid-entry');
    expect(with_(0x41ed0000)).toBe('invalid-entry');
  });

  it('allows the MS-DOS directory attribute only on directories', () => {
    const with_ = (madeBy: number, attributes: number) => code(layout((z) => { z.items[1]!.versionMadeBy = madeBy; z.items[1]!.externalAttributes = attributes; }).bytes);
    expect(with_(0x0014, 0x10)).toBe('invalid-entry');
    expect(with_(0x0314, 0x81a40010)).toBe('invalid-entry');
    expect(with_(0x0014, 0xa1ff0010)).toBe('symlink');
    expect(code(layout((z) => z.add('characters/', new Uint8Array(0), false, (i) => { i.versionMadeBy = 0x0014; i.externalAttributes = 0x10; })).bytes)).toBeNull();
  });

  it.each([[0x0014, 0x00000021], [0x0a14, 0x00000020], [0x0014, 0x81b60000], [0x0014, 0x81a48020], [0x0314, 0x81a44000]])(
    'accepts ordinary writer attributes (made by 0x%s, 0x%s)', (madeBy, attributes) => {
      expect(code(layout((z) => { z.items[1]!.versionMadeBy = madeBy; z.items[1]!.externalAttributes = attributes; }).bytes)).toBeNull();
    });

  it('refuses duplicate names', () => {
    const e = error(layout((z) => z.add('characters/robot.acs', ACS)).bytes);
    expect(e?.code).toBe('duplicate-entry');
    expect(e?.path).toBe('characters/robot.acs');
  });
});

describe('rows 8–9: sizes and collisions', () => {
  it('limits entry and total sizes', () => {
    const bytes = layout().bytes;
    expect(code(bytes, limits({ maxEntryBytes: ACS.length - 1 }))).toBe('size-limit');
    expect(code(bytes, limits({ maxEntryBytes: ACS.length }))).toBeNull();
    const total = ACS.length + TestPack.minimal().manifestJson().length;
    expect(code(bytes, limits({ maxTotalBytes: total - 1 }))).toBe('size-limit');
    expect(code(bytes, limits({ maxTotalBytes: total }))).toBeNull();
  });

  it('checks declared sizes before anything is inflated', () => {
    const l = layout((z) => (z.items[1]!.descriptor = 16));
    l.u32(l.central[1]! + L.centralUncompressed, 0xfffffffe);
    expect(code(l.bytes)).toBe('size-limit');
  });

  it('refuses a name that is both a file and a directory', () => {
    expect(code(layout((z) => z.add('characters', Uint8Array.from([1]))).bytes)).toBe('path-collision');
    expect(code(layout((z) => z.add('characters/robot.acs/x', Uint8Array.from([1]))).bytes)).toBe('path-collision');
    expect(code(layout((z) => { z.add('res/a', Uint8Array.from([1])); z.add('res/a/', new Uint8Array(0), false); }).bytes)).toBe('path-collision');
  });
});

describe('row 10: local headers', () => {
  it('requires local headers to agree with the central records', () => {
    let l = layout();
    l.u32(l.local[1]!, 0x04034b51);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.u16(l.local[1]! + L.localFlags, 2);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.u16(l.local[1]! + L.localMethod, 0);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.bytes[l.local[1]! + L.localName]! ^= 1;
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout();
    l.u16(l.local[1]! + 26, l.readU16(l.local[1]! + 26) - 1);
    expect(code(l.bytes)).toBe('archive-structure');
    for (const field of [L.localCrc, L.localCompressed, L.localUncompressed]) {
      l = layout();
      l.u32(l.local[1]! + field, l.readU32(l.local[1]! + field) ^ 1);
      expect(code(l.bytes)).toBe('archive-structure');
      l = layout();
      l.u32(l.local[1]! + field, 0);
      expect(code(l.bytes)).toBe('archive-structure');
    }
  });

  it('accepts each local field zero or equal under a descriptor', () => {
    for (const field of [L.localCrc, L.localCompressed, L.localUncompressed]) {
      let l = layout((z) => { z.items[1]!.descriptor = 16; z.items[1]!.zeroLocalFields = false; });
      l.u32(l.local[1]! + field, 0);
      expect(code(l.bytes)).toBeNull();
      l = layout((z) => (z.items[1]!.descriptor = 16));
      l.u32(l.local[1]! + field, 7);
      expect(code(l.bytes)).toBe('archive-structure');
    }
  });

  it('requires local headers before the central directory (row 10); data running into it is rows 11 and 12', () => {
    // No local header at an offset inside the central directory or the end record, or past the archive (CharacterPack.md §10.1 row 10).
    for (const at of [(l: ZipLayout) => l.centralStart, (l: ZipLayout) => l.centralStart + 4, (l: ZipLayout) => l.central[1]!, (l: ZipLayout) => l.end,
      (l: ZipLayout) => l.centralStart - 10, (l: ZipLayout) => l.bytes.length - 10, (l: ZipLayout) => l.bytes.length, () => 0xffffff00, () => 0xffffffff]) {
      const l = layout();
      l.u32(l.central[1]! + L.centralLocalOffset, at(l));
      expect(code(l.bytes)).toBe('archive-structure');
    }
    // A name and extra field running into the central directory.
    let l = layout();
    l.u16(l.local[1]! + 28, 0xffff);
    expect(code(l.bytes)).toBe('archive-structure');
    // Under flag bit 3, data running into the central directory or past the archive leaves no descriptor ending there (row 11).
    l = layout((z) => (z.items[1]!.descriptor = 16));
    l.u32(l.central[1]! + L.centralCompressed, l.bytes.length);
    expect(code(l.bytes)).toBe('archive-structure');
    l = layout((z) => (z.items[1]!.descriptor = 16));
    l.u32(l.central[1]! + L.centralCompressed, l.readU32(l.central[1]! + L.centralCompressed) + 17);
    expect(code(l.bytes)).toBe('archive-structure');
    // Without it, the range overlaps the central directory (row 12).
    l = layout();
    for (const at of [l.local[1]! + L.localCompressed, l.central[1]! + L.centralCompressed]) l.u32(at, 0x7fffff00);
    expect(code(l.bytes)).toBe('overlapping-entries');
  });

  it('never reads a local header inside the central directory, even a matching one in a central record comment', () => {
    const plain = layout();
    const local = plain.bytes.slice(plain.local[1], plain.centralStart);
    const l = layout((z) => (z.items[1]!.centralComment = local));
    const comment = l.central[1]! + L.centralName + 'characters/robot.acs'.length;
    l.u32(l.central[1]! + L.centralLocalOffset, comment);
    const e = error(l.bytes);
    expect(e?.code).toBe('archive-structure');
    expect(e?.path).toBe('characters/robot.acs');
  });

  it('refuses a ZIP64 extra field in a local header', () => {
    const zip64 = new Uint8Array(20);
    zip64[0] = 1;
    zip64[2] = 16;
    const e = error(layout((z) => (z.items[1]!.localExtra = zip64)).bytes);
    expect(e?.code).toBe('unsupported-archive-feature');
    expect(e?.path).toBe('characters/robot.acs');
    expect(code(layout((z) => (z.items[1]!.localExtra = concat([0x55, 0x54, 1, 0, 7], zip64))).bytes)).toBe('unsupported-archive-feature');
    expect(error(layout((z) => (z.items[1]!.localExtra = Uint8Array.from([0x55, 0x54, 1, 0, 7]))).bytes)).toBeNull();
  });
});

describe('row 11: data descriptors', () => {
  it('requires a descriptor to match and end where the next range begins', () => {
    expect(code(layout((z) => (z.items[1]!.descriptor = 24)).bytes)).toBe('archive-structure');
    expect(code(layout((z) => (z.items[0]!.descriptor = 24)).bytes)).toBe('archive-structure');
    expect(code(layout((z) => { z.items[1]!.descriptor = 12; z.items[1]!.after = Uint8Array.from([0]); }).bytes)).toBe('archive-structure');
    expect(code(layout((z) => { z.items[0]!.descriptor = 16; z.items[0]!.after = new Uint8Array(4); }).bytes)).toBe('archive-structure');
    expect(code(layout((z) => (z.items[1]!.extraFlags = 8)).bytes)).toBe('archive-structure');
    for (const form of [12, 16])
      for (let field = 0; field < 3; field++) {
        const l = layout((z) => (z.items[1]!.descriptor = form));
        const at = l.centralStart - form + (form === 16 ? 4 : 0) + field * 4;
        l.u32(at, l.readU32(at) ^ 0x100);
        expect(code(l.bytes)).toBe('archive-structure');
      }
    const bad = layout((z) => (z.items[1]!.descriptor = 16));
    bad.u32(bad.centralStart - 16, 0x08074b51);
    expect(code(bad.bytes)).toBe('archive-structure');
  });

  it('matches a descriptor before another entry against that entry\'s start', () => {
    expect(code(layout((z) => { z.items[0]!.descriptor = 12; z.items[1]!.descriptor = 16; }).bytes)).toBeNull();
  });

  it('refuses a descriptor whose fields match neither form', () => {
    const l = layout((z) => (z.items[1]!.descriptor = 12));
    l.u32(l.centralStart - 12, 0);
    expect(code(l.bytes)).toBe('archive-structure');
  });
});

describe('row 12: tiling', () => {
  it('refuses bytes before the first entry', () => {
    expect(code(layout((z) => (z.prefix = Uint8Array.from([0]))).bytes)).toBe('archive-structure');
    expect(code(layout((z) => (z.prefix = new Uint8Array(1000))).bytes)).toBe('archive-structure');
  });

  it('refuses gaps', () => {
    expect(code(layout((z) => (z.items[0]!.after = Uint8Array.from([0]))).bytes)).toBe('archive-structure');
    expect(code(layout((z) => (z.items[1]!.after = Uint8Array.from([0]))).bytes)).toBe('archive-structure');
  });

  it('refuses overlaps', () => {
    let l = layout((z) => (z.items[0]!.deflate = false));
    const stretched = l.local[1]! - l.local[0]! - 30 - 'characterpack.json'.length + 10;
    for (const at of [l.local[0]! + L.localCompressed, l.local[0]! + L.localUncompressed, l.central[0]! + L.centralCompressed, l.central[0]! + L.centralUncompressed])
      l.u32(at, stretched);
    expect(code(l.bytes)).toBe('overlapping-entries');
    l = layout((z) => (z.items[1]!.deflate = false));
    const over = l.readU32(l.central[1]! + L.centralCompressed) + 4;
    for (const at of [l.local[1]! + L.localCompressed, l.local[1]! + L.localUncompressed, l.central[1]! + L.centralCompressed, l.central[1]! + L.centralUncompressed])
      l.u32(at, over);
    expect(code(l.bytes)).toBe('overlapping-entries');
  });

  it('reports an empty archive as missing its manifest', () => {
    expect(code(new TestZip().build().bytes)).toBe('missing-manifest');
  });
});

describe('order of the rows', () => {
  it('checks the rows in order', () => {
    expect(code(layout((z) => { z.items[0]!.name = 'Bad'; z.items[1]!.extraFlags = 1; }).bytes)).toBe('unsupported-archive-feature');
    expect(code(layout((z) => { z.items[0]!.versionMadeBy = 0x0314; z.items[0]!.externalAttributes = 0xa1ff0000; z.items[1]!.name = 'Bad'; }).bytes)).toBe('invalid-path');
    expect(code(layout((z) => { z.add('characters/robot.acs', Uint8Array.from([1])); z.items[2]!.versionMadeBy = 0x0314; z.items[2]!.externalAttributes = 0xa1ff0000; }).bytes)).toBe('symlink');
    expect(code(layout((z) => z.add('characters/robot.acs', Uint8Array.from([1]))).bytes, limits({ maxEntryBytes: 1 }))).toBe('duplicate-entry');
    expect(code(layout((z) => z.add('characters', Uint8Array.from([1, 2]))).bytes, limits({ maxEntryBytes: 1 }))).toBe('size-limit');
    let l = layout((z) => z.add('characters', Uint8Array.from([1])));
    l.u32(l.local[1]!, 0);
    expect(code(l.bytes)).toBe('path-collision');
    l = layout((z) => (z.items[0]!.after = Uint8Array.from([0])));
    l.u32(l.local[1]!, 0);
    expect(error(l.bytes)?.message).toContain('No local header');
    expect(error(layout((z) => { z.items[1]!.descriptor = 24; z.prefix = Uint8Array.from([0]); }).bytes)?.message).toContain('descriptor');
    const one = limits({ maxEntries: 1 });
    expect(code(layout((z) => (z.items[1]!.extraFlags = 1)).bytes, one)).toBe('entry-limit');
    l = layout((z) => (z.items[1]!.extraFlags = 1));
    l.u16(l.central[1]! + L.centralDiskStart, 1);
    expect(error(l.bytes, one)?.message).toContain('disk');
    l = layout();
    l.u16(l.end + L.endDisk, 1).u16(l.end + L.endTotal, 0xffff);
    expect(error(l.bytes)?.message).toContain('ZIP64');
    l = layout();
    l.u16(l.end + L.endDisk, 1).u16(l.end + L.endOnDisk, 1);
    expect(code(l.bytes)).toBe('unsupported-archive-feature');
    expect(code(new Uint8Array(100), limits({ maxPackageBytes: 99 }))).toBe('size-limit');
  });

  it('makes a structure error the only diagnostic of a failed open', () => {
    const result = CharacterPack.open(layout((z) => (z.trailing = Uint8Array.from([1]))).bytes);
    expect(result.succeeded).toBe(false);
    expect(result.pack).toBeNull();
    expect(result.diagnostics).toHaveLength(1);
    expect(result.warnings).toHaveLength(0);
    const report = result.validate('deep');
    expect(report.result).toBe('invalid');
    expect(report.diagnostics.map((d) => d.code)).toEqual(['archive-structure']);
  });
});
