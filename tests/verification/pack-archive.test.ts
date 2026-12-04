// Adversarial verification of the restricted ZIP profile (CharacterPack.md §10.1), derived from the specification: every row, with the
// first violated code; archives from an independent generator (zip-forge.ts), opened synchronously and asynchronously.
import { describe, expect, it } from 'vitest';
import {
  C, E, L, crc32, forceCrc, forge, forgePack, getU32, setU16, setU32, sha256Hex, utf8, type ForgeEntry, type Forged, type PackSpec,
} from './zip-forge.js';
import { basic, character, code, open, packCode, text } from './pack-helpers.js';

const valid = () => forgePack(basic());
/** The valid package with archive-level changes of entry 1 (the character) or 2 (the text resource). */
function withEntry(index: 1 | 2, over: Partial<ForgeEntry>, spec: Partial<PackSpec> = {}): Forged {
  const files = [character(), text()];
  files[index - 1] = { ...files[index - 1]!, entry: { ...files[index - 1]!.entry, ...over } };
  return forgePack({ files, ...spec });
}
const mutated = (f: Forged, change: (b: Uint8Array, f: Forged) => void) => {
  const bytes = f.bytes.slice();
  change(bytes, f);
  return bytes;
};
/** A valid path of `n` bytes (segments of at most 64 characters). */
const long = (n: number) => ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64), 'd'.repeat(n - 195)].join('/');
const dir = (name: string, over: Partial<ForgeEntry> = {}): ForgeEntry => ({ name, data: new Uint8Array(), method: 0, ...over });

describe('§10.1 row 1: the end record and trailing data', () => {
  it('opens the valid package', async () => {
    expect(await open(valid().bytes)).toEqual({ code: null, path: null });
  });

  it('refuses archives too small or without an end record', async () => {
    for (const bytes of [new Uint8Array(), new Uint8Array(21), new Uint8Array(100), valid().bytes.slice(0, -1), valid().bytes.slice(0, -22)])
      expect(await code(bytes)).toBe('archive-structure');
  });

  it('refuses trailing data after the end record', async () => {
    for (const n of [1, 2, 22, 1000]) expect(await packCode(basic({ options: { trailing: new Uint8Array(n) } }))).toBe('archive-structure');
    // A comment length shorter or longer than the bytes that follow.
    const comment = utf8('abc');
    expect(await packCode(basic({ options: { comment, eocd: { commentLength: 2 } } }))).toBe('archive-structure');
    expect(await packCode(basic({ options: { comment, eocd: { commentLength: 4 } } }))).toBe('archive-structure');
  });

  it('accepts comments up to the maximum length and partial signatures in them', async () => {
    expect(await packCode(basic({ options: { comment: new Uint8Array(65535).fill(0x78) } }))).toBeNull();
    expect(await packCode(basic({ options: { comment: Uint8Array.from([0x50, 0x4b, 0x05, 0x07, 0x05, 0x06, 0x50, 0x4b, 0x05]) } }))).toBeNull();
    expect(await packCode(basic({ options: { comment: Uint8Array.from([0x50, 0x4b, 0x05]) } }))).toBeNull();
  });

  it('refuses an end signature in the comment, also one overlapping the comment length field', async () => {
    expect(await packCode(basic({ options: { comment: Uint8Array.from([0x78, 0x50, 0x4b, 0x05, 0x06, 0x79, 0x7a]) } }))).toBe('archive-structure');
    // Comment length 0x4B50 and a comment starting 05 06: the signature 50 4B 05 06 begins at the comment length field.
    const straddling = new Uint8Array(0x4b50);
    straddling[0] = 0x05;
    straddling[1] = 0x06;
    expect(await packCode(basic({ options: { comment: straddling } }))).toBe('archive-structure');
    // The comment is the complete end record of an empty archive at its own position: it is the end record, and the entries before it
    // are unaccounted bytes.
    const plain = forgePack(basic({ options: { comment: new Uint8Array(22) } }));
    const bytes = plain.bytes.slice(), q = plain.end + 22;
    setU32(bytes, q, 0x06054b50);
    setU32(bytes, q + E.cdOffset, q);
    expect(await code(bytes)).toBe('archive-structure');
  });

  it('never takes an earlier signature for the end record (entry data, extra fields)', async () => {
    const data = utf8('PK\u0005\u0006 inside a stored entry PK\u0005\u0006\u0000\u0000');
    expect(await packCode({ files: [character(), text({ data, entry: { method: 0 } })] })).toBeNull();
    expect(await code(withEntry(2, { centralExtra: Uint8Array.from([0x50, 0x4b, 0x05, 0x06]) }).bytes)).toBeNull();
  });
});

describe('§10.1 row 2: ZIP64, disks, counts and the position of the central directory', () => {
  it('refuses a ZIP64 locator before the end record, whatever precedes it', async () => {
    const locator = new Uint8Array(20);
    setU32(locator, 0, 0x07064b50);
    expect(await packCode(basic({ options: { beforeEnd: locator } }))).toBe('unsupported-archive-feature');
    expect(await packCode(basic({ options: { beforeEnd: new Uint8Array(20) } }))).toBe('archive-structure');
    // The locator as the last 20 bytes of the last central record's comment: the classic directory is otherwise exact.
    const comment = new Uint8Array(40);
    setU32(comment, 20, 0x07064b50);
    expect(await code(withEntry(2, { centralComment: comment }).bytes)).toBe('unsupported-archive-feature');
    comment[20] = 0;
    expect(await code(withEntry(2, { centralComment: comment }).bytes)).toBeNull();
  });

  it('refuses ZIP64 markers in the end record', async () => {
    for (const eocd of [{ onDisk: 0xffff }, { total: 0xffff }, { onDisk: 0xffff, total: 0xffff }, { cdSize: 0xffffffff }, { cdOffset: 0xffffffff }])
      expect(await packCode(basic({ options: { eocd } })), JSON.stringify(eocd)).toBe('unsupported-archive-feature');
  });

  it('refuses multi-disk archives', async () => {
    expect(await packCode(basic({ options: { eocd: { disk: 1 } } }))).toBe('unsupported-archive-feature');
    expect(await packCode(basic({ options: { eocd: { cdDisk: 1 } } }))).toBe('unsupported-archive-feature');
    expect(await code(withEntry(1, { diskStart: 1 }).bytes)).toBe('unsupported-archive-feature');
  });

  it('refuses counts that differ or do not match the records', async () => {
    expect(await packCode(basic({ options: { eocd: { onDisk: 2 } } }))).toBe('archive-structure');
    expect(await packCode(basic({ options: { eocd: { onDisk: 4, total: 4 } } }))).toBe('archive-structure');
    expect(await packCode(basic({ options: { eocd: { onDisk: 2, total: 2 } } }))).toBe('archive-structure');
    expect(await packCode(basic({ options: { eocd: { onDisk: 0, total: 0 } } }))).toBe('archive-structure');
  });

  it('refuses a central directory that does not end exactly at the end record', async () => {
    const f = valid();
    const size = f.end - f.cdStart;
    for (const [dOffset, dSize] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, 1], [1, -1]] as const)
      expect(await packCode(basic({ options: { eocd: { cdOffset: f.cdStart + dOffset, cdSize: size + dSize } } }))).toBe('archive-structure');
    // Offset + size equal to the end record's offset only modulo 2^32.
    expect(await packCode(basic({ options: { eocd: { cdOffset: 0xfffffff0, cdSize: f.end + 0x10 } } }))).toBe('archive-structure');
    expect(await packCode(basic({ options: { eocd: { cdOffset: f.cdStart + 0x80000000, cdSize: size + 0x80000000 } } }))).toBe('archive-structure');
    // A record whose variable fields run past the central directory, a record without its signature.
    expect(await code(mutated(f, (b) => setU16(b, f.central[2]! + C.commentLength, 2000)))).toBe('archive-structure');
    expect(await code(mutated(f, (b) => setU32(b, f.central[2]!, 0x02014b51)))).toBe('archive-structure');
  });
});

describe('§10.1 rows 3 and 8: entry count and size limits', () => {
  it('limits the entry count before looking at the records', async () => {
    expect(await packCode(basic(), { maxEntries: 2 })).toBe('entry-limit');
    expect(await packCode(basic(), { maxEntries: 3 })).toBeNull();
    expect(await code(withEntry(2, { flags: 1 }).bytes, { maxEntries: 2 })).toBe('entry-limit');
    // The default limit (2,048): 2,049 records.
    const extra = Array.from({ length: 2046 }, (_, i) => dir(`d/x${i}/`));
    expect(await packCode(basic({ extra }))).toBe('entry-limit');
    expect(await packCode(basic({ extra: extra.slice(1) }))).toBeNull();
  });

  it('limits the package size before anything else', async () => {
    const bytes = valid().bytes;
    expect(await code(bytes, { maxPackageBytes: bytes.length - 1 })).toBe('size-limit');
    expect(await code(bytes, { maxPackageBytes: bytes.length })).toBeNull();
    expect(await code(new Uint8Array(100), { maxPackageBytes: 99 })).toBe('size-limit');
  });

  it('limits declared entry and total sizes without inflating', async () => {
    const bytes = valid().bytes;
    const manifestSize = getU32(bytes, valid().central[0]! + C.usize), textSize = 17;
    expect(await code(bytes, { maxEntryBytes: ACS_LENGTH - 1 })).toBe('size-limit');
    expect(await code(bytes, { maxEntryBytes: ACS_LENGTH })).toBeNull();
    const total = ACS_LENGTH + manifestSize + textSize;
    expect(await code(bytes, { maxTotalBytes: total - 1 })).toBe('size-limit');
    expect(await code(bytes, { maxTotalBytes: total })).toBeNull();
    // A forged declared size of 4 GiB − 2 (the data and descriptor are unchanged): refused by the limit, not inflated.
    const f = withEntry(1, { descriptor: 16 });
    expect(await code(mutated(f, (b) => setU32(b, f.central[1]! + C.usize, 0xfffffffe)))).toBe('size-limit');
  });
});
const ACS_LENGTH = character().data.length;

describe('§10.1 row 4: record features', () => {
  it('refuses versions needed above 2.0 and accepts those up to it', async () => {
    for (const v of [21, 45, 63, 0xff]) expect(await code(withEntry(1, { versionNeeded: v }).bytes), String(v)).toBe('unsupported-archive-feature');
    for (const v of [0, 10, 20]) expect(await code(withEntry(1, { versionNeeded: v }).bytes), String(v)).toBeNull();
  });

  it('refuses every encryption flag (bits 0, 6, 13) and accepts other flags', async () => {
    for (const f of [0x0001, 0x0040, 0x2000, 0x0041]) expect(await code(withEntry(1, { flags: f }).bytes), f.toString(16)).toBe('unsupported-archive-feature');
    for (const f of [0x0002, 0x0004, 0x0006, 0x0800]) expect(await code(withEntry(1, { flags: f }).bytes), f.toString(16)).toBeNull();
  });

  it('refuses compression methods other than stored and deflate', async () => {
    for (const m of [1, 6, 9, 12, 14, 19, 93, 95, 98, 99]) {
      const f = withEntry(2, { method: m, compressed: text().data });
      expect(await code(f.bytes), String(m)).toBe('unsupported-archive-feature');
    }
  });

  it('refuses stored entries whose sizes differ', async () => {
    const f = withEntry(2, { method: 0 });
    expect(await code(mutated(f, (b) => setU32(b, f.central[2]! + C.usize, getU32(b, f.central[2]! + C.usize) + 1)))).toBe('unsupported-archive-feature');
    expect(await code(mutated(f, (b) => setU32(b, f.central[2]! + C.csize, getU32(b, f.central[2]! + C.csize) - 1)))).toBe('unsupported-archive-feature');
  });

  it('refuses ZIP64 and Unicode Path extra fields in either header, and only those', async () => {
    const zip64 = Uint8Array.from([0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    const unicodePath = Uint8Array.from([0x75, 0x70, 0x0a, 0x00, 0x01, 0, 0, 0, 0, 0x61, 0x2e, 0x61, 0x63, 0x73]);
    for (const extra of [zip64, unicodePath, Uint8Array.from([0x55, 0x54, 0x01, 0x00, 0x00, ...zip64]), Uint8Array.from([0x75, 0x70, 0x20, 0x00, 0x01])]) {
      expect(await code(withEntry(1, { centralExtra: extra }).bytes)).toBe('unsupported-archive-feature');
      expect(await code(withEntry(1, { localExtra: extra }).bytes)).toBe('unsupported-archive-feature');
    }
    // The ids inside another block's data, Unicode Comment (0x6375), and a trailing fragment shorter than a block header are ignored.
    for (const extra of [[0x55, 0x54, 0x04, 0x00, 0x01, 0x00, 0x75, 0x70], [0x75, 0x63, 0x05, 0x00, 1, 0, 0, 0, 0], [0x55, 0x54, 0x00, 0x00, 0x01, 0x00, 0x08]])
      expect(await code(withEntry(1, { centralExtra: Uint8Array.from(extra) }).bytes), JSON.stringify(extra)).toBeNull();
  });
});

describe('§10.1 rows 5–7: names, file types and duplicates', () => {
  const undeclared = (name: string | Uint8Array, over: Partial<ForgeEntry> = {}) =>
    packCode(basic({ extra: [{ name, data: utf8('x'), method: 0, ...over }] }));

  it('refuses every name that is not a valid path, and reports valid undeclared names as such', async () => {
    const invalid = [
      'Docs/x.txt', 'docs/X.txt', '../x.txt', 'docs/../x.txt', './x.txt', '/x.txt', 'c:/x.txt', 'C:x.txt', 'docs\\x.txt', 'docs//x.txt',
      'docs/x.txt/', 'docs/', '', 'con', 'con.txt', 'CON.txt', 'nul.tar.gz', 'aux', 'prn.x', 'com1.txt', 'com9', 'lpt1', 'lpt9.md',
      'x .txt', 'x.', '.x', 'docs/.hidden', 'docs/x..', 'x\u0000y', 'x:y', 'x*y', 'x?y', 'x|y', 'x~y', '-/', 'a/b/c/d/e/f/g/h/i',
      'a'.repeat(65), long(201), 'docs/' + 'a'.repeat(196), '__MACOSX/._x', '.DS_Store',
    ];
    for (const name of invalid) expect(await undeclared(name), JSON.stringify(name)).toBe('invalid-path');
    const validButUndeclared = ['com0.txt', 'con1.txt', 'conx', 'lpt10', 'a/b/c/d/e/f/g/h', 'a'.repeat(64), 'x.y.z', 'a-b_c.d', '-', '_', '0',
      long(200), 'aux-file.txt', 'console.txt'];
    expect([long(200).length, long(201).length]).toEqual([200, 201]);
    for (const name of validButUndeclared) expect(await undeclared(name), JSON.stringify(name)).toBe('undeclared-entry');
  });

  it('refuses non-ASCII names, including Unicode normalization and case alternates of a declared path', async () => {
    const nfc = 'docs/caf\u00e9.txt', nfd = 'docs/cafe\u0301.txt';
    expect(nfc.normalize('NFD')).toBe(nfd);
    for (const name of [nfc, nfd, 'docs/r\u00e9adme.txt', 'docs/readme.t\u0445t', 'docs/\u212aelvin.txt', 'docs/README.txt', 'DOCS/readme.txt'])
      expect(await undeclared(name), JSON.stringify(name)).toBe('invalid-path');
    for (const bytes of [[0x61, 0xff, 0x62], [0x61, 0x00, 0x62], [0xc3, 0x28], [0xed, 0xa0, 0x80]])
      expect(await undeclared(Uint8Array.from(bytes))).toBe('invalid-path');
    // A non-ASCII name is reported readably (UTF-8, U+FFFD for invalid bytes).
    expect((await open(forgePack(basic({ extra: [{ name: nfc, data: utf8('x'), method: 0 }] })).bytes)).path).toBe(nfc);
  });

  it('accepts directory entries only as a valid path with both sizes 0', async () => {
    expect(await packCode(basic({ extra: [dir('docs/'), dir('images/'), dir('a/b/')] }))).toBeNull();
    expect(await packCode(basic({ extra: [dir('docs/', { data: Uint8Array.of(1) })] }))).toBe('invalid-path');
    // A deflated empty stream has compressed size 2: other tools would see the bytes.
    expect(await packCode(basic({ extra: [dir('docs/', { method: 8, compressed: Uint8Array.of(3, 0) })] }))).toBe('invalid-path');
    for (const name of ['/', 'Docs/', 'docs//', '../', 'con/']) expect(await packCode(basic({ extra: [dir(name)] })), name).toBe('invalid-path');
  });

  it('reads file types under every made-by host', async () => {
    for (const madeBy of [0x0014, 0x0314, 0x031e, 0x0a14, 0x1314, 0x1e14, 0x0b14]) {
      expect(await code(withEntry(1, { madeBy, external: 0xa1ff0000 }).bytes), madeBy.toString(16)).toBe('symlink');
      expect(await code(withEntry(1, { madeBy, external: 0xa0000000 }).bytes)).toBe('symlink');
      for (const type of [0x1000, 0x2000, 0x6000, 0xc000, 0xe000, 0x3000])
        expect(await code(withEntry(1, { madeBy, external: (type | 0x1a4) * 0x10000 }).bytes), type.toString(16)).toBe('invalid-entry');
      // A directory type on a file, a regular-file type on a directory entry.
      expect(await code(withEntry(1, { madeBy, external: 0x41ed0000 }).bytes)).toBe('invalid-entry');
      expect(await packCode(basic({ extra: [dir('docs/', { madeBy, external: 0x81a40000 })] }))).toBe('invalid-entry');
      expect(await packCode(basic({ extra: [dir('docs/', { madeBy, external: 0x41ed0000 })] }))).toBeNull();
    }
  });

  it('allows the MS-DOS directory attribute on directories only, and accepts ordinary writers', async () => {
    expect(await code(withEntry(1, { madeBy: 0x0014, external: 0x10 }).bytes)).toBe('invalid-entry');
    expect(await code(withEntry(1, { madeBy: 0x0314, external: 0x81a40010 }).bytes)).toBe('invalid-entry');
    expect(await code(withEntry(1, { madeBy: 0x0014, external: 0xa1ff0010 }).bytes)).toBe('symlink');
    expect(await packCode(basic({ extra: [dir('docs/', { madeBy: 0x0014, external: 0x10 })] }))).toBeNull();
    for (const [madeBy, external] of [[0x0014, 0x21], [0x0a14, 0x20], [0x0014, 0x81b60000], [0x0014, 0x81a48020], [0x0314, 0x81a44000], [0x0314, 0x81a40000]])
      expect(await code(withEntry(1, { madeBy, external }).bytes), external!.toString(16)).toBeNull();
  });

  it('refuses duplicate records, reporting the name', async () => {
    const result = await open(forgePack(basic({ extra: [{ name: 'characters/robot.acs', data: Uint8Array.of(1), method: 0 }] })).bytes);
    expect(result).toEqual({ code: 'duplicate-entry', path: 'characters/robot.acs' });
    expect(await packCode(basic({ extra: [{ name: 'characterpack.json', data: utf8('{}'), method: 0 }] }))).toBe('duplicate-entry');
    expect(await packCode(basic({ extra: [dir('docs/'), dir('docs/')] }))).toBe('duplicate-entry');
  });

  it('refuses a path that is both a file and a directory', async () => {
    for (const extra of [
      [{ name: 'characters', data: Uint8Array.of(1), method: 0 }],
      [{ name: 'characters/robot.acs/x', data: Uint8Array.of(1), method: 0 }],
      [{ name: 'res/a', data: Uint8Array.of(1), method: 0 }, dir('res/a/')],
      [dir('docs/readme.txt/')],
    ]) expect(await packCode(basic({ extra })), extra[0]!.name as string).toBe('path-collision');
    // A prefix that ends inside a segment is no collision.
    expect(await packCode(basic({ extra: [{ name: 'docs/read', data: Uint8Array.of(1), method: 0 }] }))).toBe('undeclared-entry');
  });
});

describe('§10.1 row 10: local headers', () => {
  it('requires the local header to agree with the central record', async () => {
    const f = valid(), at = f.local[1]!;
    expect(await code(mutated(f, (b) => setU32(b, at, 0x04034b51)))).toBe('archive-structure');
    expect(await code(mutated(f, (b) => setU16(b, at + L.flags, 2)))).toBe('archive-structure');
    expect(await code(mutated(f, (b) => setU16(b, at + L.method, 0)))).toBe('archive-structure');
    expect(await code(mutated(f, (b) => (b[at + L.name] ^= 1)))).toBe('archive-structure');
    for (const field of [L.crc, L.csize, L.usize]) {
      expect(await code(mutated(f, (b) => setU32(b, at + field, getU32(b, at + field) ^ 1)))).toBe('archive-structure');
      expect(await code(mutated(f, (b) => setU32(b, at + field, 0)))).toBe('archive-structure');
    }
    // A local name of another length (the data then starts elsewhere).
    expect(await code(withEntry(1, { localName: utf8('characters/robot.ac') }).bytes)).toBe('archive-structure');
  });

  it('under a descriptor, accepts each local field zero or equal, and nothing else', async () => {
    for (const field of [L.crc, L.csize, L.usize]) {
      const real = withEntry(1, { descriptor: 16, zeroLocal: false });
      expect(await code(mutated(real, (b) => setU32(b, real.local[1]! + field, 0)))).toBeNull();
      const zero = withEntry(1, { descriptor: 16 });
      expect(await code(mutated(zero, (b) => setU32(b, zero.local[1]! + field, 7)))).toBe('archive-structure');
    }
  });

  it('never reads a local header inside the central directory; data running into it is found by rows 11 and 12', async () => {
    const f = valid();
    // A valid local header copied into the last central record's comment, and the record pointing at it: not a local header (row 10).
    const local = f.bytes.slice(f.local[2]!, f.cdStart);
    const g = withEntry(2, { centralComment: local });
    const comment = g.central[2]! + C.name + 'docs/readme.txt'.length;
    expect(await open(mutated(g, (b) => setU32(b, g.central[2]! + C.offset, comment)))).toEqual({ code: 'archive-structure', path: 'docs/readme.txt' });
    // Under flag bit 3, data running past the archive's end, or into the central directory: no descriptor ends there (row 11).
    const d = withEntry(2, { descriptor: 16 });
    expect(await code(mutated(d, (b) => setU32(b, d.central[2]! + C.csize, b.length)))).toBe('archive-structure');
    expect(await code(mutated(d, (b) => setU32(b, d.central[2]! + C.csize, getU32(b, d.central[2]! + C.csize) + 17)))).toBe('archive-structure');
    // A local extra length running past the archive: the local header is not before the central directory (row 10).
    expect(await code(mutated(f, (b) => setU16(b, f.local[2]! + L.extraLength, 0xffff)))).toBe('archive-structure');
  });

  it('reports a local offset that points into the central directory or the end record, or beyond the archive, as row 10', async () => {
    // CharacterPack.md §10.1: there is no local header at such an offset (archive-structure); row 12 (overlapping-entries) is never
    // reached, whichever bytes are there (a central record signature 50 4B 01 02, the end record 50 4B 05 06, or none).
    const f = valid();
    for (const offset of [f.cdStart, f.cdStart + 4, f.central[1]!, f.cdStart - 10, f.bytes.length - 22, f.bytes.length - 10, f.bytes.length, 0xffffff00, 0xffffffff])
      expect(await code(mutated(f, (b) => setU32(b, f.central[2]! + C.offset, offset)))).toBe('archive-structure');
  });
});

describe('§10.1 row 11: data descriptors', () => {
  it('accepts both descriptor forms, with zero or real local fields, deflated or stored', async () => {
    for (const descriptor of [12, 16] as const)
      for (const zeroLocal of [true, false])
        for (const method of [0, 8]) {
          expect(await code(withEntry(1, { descriptor, zeroLocal, method }).bytes), `${descriptor} ${zeroLocal} ${method}`).toBeNull();
          expect(await code(withEntry(2, { descriptor, zeroLocal, method }).bytes)).toBeNull();
        }
    expect(await packCode({ files: [character({ entry: { descriptor: 12 } }), text({ entry: { descriptor: 16 } })], manifestEntry: { descriptor: 16 } })).toBeNull();
  });

  it('refuses ZIP64 descriptors, extra bytes after a descriptor and flag bit 3 without a descriptor', async () => {
    expect(await code(withEntry(2, { descriptor: 24 }).bytes)).toBe('archive-structure');
    expect(await code(withEntry(1, { descriptor: 24 }).bytes)).toBe('archive-structure');
    expect(await code(withEntry(2, { descriptor: 12, after: Uint8Array.of(0) }).bytes)).toBe('archive-structure');
    expect(await code(withEntry(1, { descriptor: 16, after: new Uint8Array(4) }).bytes)).toBe('archive-structure');
    expect(await code(withEntry(2, { flags: 8 }).bytes)).toBe('archive-structure');
    expect(await code(withEntry(1, { flags: 8 }).bytes)).toBe('archive-structure');
  });

  it('refuses a descriptor whose fields or signature do not match', async () => {
    for (const form of [12, 16] as const)
      for (let field = 0; field < 3; field++) {
        const f = withEntry(2, { descriptor: form });
        const at = f.cdStart - form + (form === 16 ? 4 : 0) + field * 4;
        expect(await code(mutated(f, (b) => setU32(b, at, getU32(b, at) ^ 0x100))), `${form}/${field}`).toBe('archive-structure');
      }
    const f = withEntry(2, { descriptor: 16 });
    expect(await code(mutated(f, (b) => setU32(b, f.cdStart - 16, 0x08074b51)))).toBe('archive-structure');
  });

  it('decides the ambiguous form by matching fields and position (CRC-32 equal to the descriptor signature)', async () => {
    const data = forceCrc(utf8('Ambiguous descriptor data. '), 0x08074b50);
    expect(crc32(data)).toBe(0x08074b50);
    for (const descriptor of [12, 16] as const)
      for (const method of [0, 8]) {
        // The 12-byte descriptor then starts with 50 4B 07 08; only one form both matches and ends where the next range begins.
        const spec: PackSpec = { files: [character(), text({ data, entry: { descriptor, method } }), text({ id: 'other', path: 'docs/other.txt' })] };
        expect(await packCode(spec), `${descriptor} ${method}`).toBeNull();
      }
  });
});

describe('§10.1 row 12: tiling', () => {
  it('refuses bytes before the first entry and gaps between entries', async () => {
    expect(await packCode(basic({ options: { prefix: Uint8Array.of(0) } }))).toBe('archive-structure');
    expect(await packCode(basic({ options: { prefix: new Uint8Array(1000) } }))).toBe('archive-structure');
    expect(await packCode(basic({ manifestEntry: { after: Uint8Array.of(0) } }))).toBe('archive-structure');
    expect(await code(withEntry(2, { after: Uint8Array.of(0) }).bytes)).toBe('archive-structure');
    expect(await code(withEntry(1, { after: utf8('PK\u0003\u0004 hidden') }).bytes)).toBe('archive-structure');
  });

  it('refuses overlapping ranges', async () => {
    // The manifest's sizes (stored) stretched over the character's local header.
    const f = forgePack(basic({ manifestEntry: { method: 0 } }));
    const stretched = f.local[1]! - f.local[0]! - 30 - 'characterpack.json'.length + 10;
    const bytes = mutated(f, (b) => {
      for (const at of [f.local[0]! + L.csize, f.local[0]! + L.usize, f.central[0]! + C.csize, f.central[0]! + C.usize]) setU32(b, at, stretched);
    });
    expect(await code(bytes)).toBe('overlapping-entries');
    // Two records pointing at the same local header need the same name: duplicate-entry comes first.
    const g = valid();
    expect(await code(mutated(g, (b) => setU32(b, g.central[2]! + C.offset, g.local[1]!)))).toMatch(/^(archive-structure|overlapping-entries)$/);
  });

  it('accepts entries in any order relative to the central directory', async () => {
    const f = forge([
      { name: 'characterpack.json', data: utf8(JSON.stringify(manifest())) },
      { name: 'characters/robot.acs', data: character().data },
      { name: 'docs/readme.txt', data: text().data },
    ], { order: [2, 0, 1] });
    expect(await code(f.bytes)).toBeNull();
  });

  it('reports an empty archive as missing its manifest', async () => {
    expect(await code(forge([]).bytes)).toBe('missing-manifest');
    expect(await code(forge([dir('docs/')]).bytes)).toBe('missing-manifest');
  });
});

describe('§10.1 order of the rows', () => {
  it('reports the first violated row', async () => {
    // Records (row 4) before names (row 5), even when the bad name is in an earlier record.
    expect(await packCode({ files: [character({ entry: { name: 'Bad' } }), text({ entry: { flags: 1 } })] })).toBe('unsupported-archive-feature');
    // Names before file types; file types before duplicates; duplicates before sizes; sizes before collisions.
    expect(await packCode({ files: [character({ entry: { madeBy: 0x0314, external: 0xa1ff0000 } }), text({ entry: { name: 'Bad' } })] })).toBe('invalid-path');
    expect(await packCode(basic({ extra: [{ name: 'characters/robot.acs', data: Uint8Array.of(1), method: 0, madeBy: 0x0314, external: 0xa1ff0000 }] }))).toBe('symlink');
    expect(await packCode(basic({ extra: [{ name: 'characters/robot.acs', data: Uint8Array.of(1), method: 0 }] }), { maxEntryBytes: 1 })).toBe('duplicate-entry');
    expect(await packCode(basic({ extra: [{ name: 'characters', data: Uint8Array.of(1, 2), method: 0 }] }), { maxEntryBytes: 1 })).toBe('size-limit');
    // Collisions before local headers; local headers before descriptors; descriptors before tiling.
    const c = forgePack(basic({ extra: [{ name: 'characters', data: Uint8Array.of(1), method: 0 }] }));
    expect(await code(mutated(c, (b) => setU32(b, c.local[1]!, 0)))).toBe('path-collision');
    // ZIP64 before disks before counts; the package size before everything.
    expect(await packCode(basic({ options: { eocd: { disk: 1, total: 0xffff } } }))).toBe('unsupported-archive-feature');
    expect(await packCode(basic({ options: { eocd: { disk: 1, onDisk: 1 } } }))).toBe('unsupported-archive-feature');
    expect(await packCode(basic({ options: { trailing: Uint8Array.of(1) } }), { maxPackageBytes: 22 })).toBe('size-limit');
  });

  it('makes a structural error the only diagnostic of a failed open', async () => {
    const { CharacterPack } = await import('../../src/pack/index.js');
    const result = CharacterPack.open(forgePack(basic({ options: { trailing: Uint8Array.of(1) } })).bytes);
    expect(result.pack).toBeNull();
    expect(result.diagnostics.map((d) => d.code)).toEqual(['archive-structure']);
    expect(result.warnings).toEqual([]);
    const report = result.validate('deep');
    expect(report.result).toBe('invalid');
    expect(report.diagnostics.map((d) => d.code)).toEqual(['archive-structure']);
  });
});

function manifest(): Record<string, unknown> {
  const sha = sha256Hex;
  return {
    characterpack: '1.0', id: 'org.example.order', version: '1.0.0', name: 'Order',
    characters: [{ id: 'robot', path: 'characters/robot.acs', size: character().data.length, sha256: sha(character().data) }],
    resources: [{ id: 'readme', type: 'text/plain', path: 'docs/readme.txt', size: text().data.length, sha256: sha(text().data) }],
  };
}
