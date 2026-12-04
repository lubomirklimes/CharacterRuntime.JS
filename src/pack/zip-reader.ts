// The restricted ZIP profile of CharacterPack.md §10.1: the end record, the central directory and every local header and data
// descriptor, checked in the order of the section's table; the first violated check is the result. Nothing is inflated here.
import { type PackDiagnostic, PackCodes, packDiagnostic } from './pack-diagnostic.js';
import type { PackLimits } from './pack-limits.js';
import { isValidPackPath } from './pack-paths.js';
import { readBytes, type Io } from './pack-input.js';

/** One archive entry that passed every check of §10.1. */
export interface ZipEntry {
  readonly name: string;
  readonly index: number;
  readonly isDirectory: boolean;
  readonly method: number;
  readonly flags: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localOffset: number;
  /** Offset of the first compressed byte (after the local header, name and local extra field). */
  readonly dataOffset: number;
  /** End of the entry's range: its data plus its data descriptor. */
  readonly end: number;
  /** 12 or 16 for an entry with a data descriptor (flag bit 3), else 0. */
  readonly descriptorLength: number;
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly externalAttributes: number;
}

/** The verified central directory of an archive. */
export class ZipDirectory {
  private readonly byName: ReadonlyMap<string, ZipEntry>;
  constructor(readonly entries: readonly ZipEntry[], readonly centralDirectoryOffset: number, readonly centralDirectorySize: number) {
    this.byName = new Map(entries.map((e) => [e.name, e]));
  }
  find(name: string): ZipEntry | null {
    return this.byName.get(name) ?? null;
  }
}

const CENTRAL_SIGNATURE = 0x02014b50, LOCAL_SIGNATURE = 0x04034b50, DESCRIPTOR_SIGNATURE = 0x08074b50,
  ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const END_LENGTH = 22, CENTRAL_LENGTH = 46, LOCAL_LENGTH = 30, MAX_END_SEARCH = END_LENGTH + 0xffff;
/** General-purpose flag bits of encryption: 0 (encrypted), 6 (strong encryption), 13 (encrypted central directory). */
const ENCRYPTION_FLAGS = 1 | (1 << 6) | (1 << 13);
const ZIP64_EXTRA_ID = 0x0001, UNICODE_PATH_EXTRA_ID = 0x7075;

class ZipFailure extends Error {
  constructor(readonly diagnostic: PackDiagnostic) {
    super(diagnostic.message);
  }
}

function fail(code: string, path: string, message: string): ZipFailure {
  return new ZipFailure(packDiagnostic(code, path, message));
}

function u16(b: Uint8Array, at: number): number {
  return b[at]! | (b[at + 1]! << 8);
}

function u32(b: Uint8Array, at: number): number {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0;
}

/**
 * Whether an extra field has a block with this id: blocks of a 2-byte id and a 2-byte size from byte 0; a block header that fits counts
 * even when its data runs past the field.
 */
export function hasExtraBlock(extra: Uint8Array, wanted: number): boolean {
  let p = 0;
  while (p + 4 <= extra.length) {
    if (u16(extra, p) === wanted) return true;
    p += 4 + u16(extra, p + 2);
  }
  return false;
}

const replacingDecoder = new TextDecoder('utf-8', { ignoreBOM: true });

interface Central {
  readonly index: number;
  readonly versionMadeBy: number;
  readonly versionNeeded: number;
  readonly flags: number;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly diskStart: number;
  readonly externalAttributes: number;
  readonly localOffset: number;
  readonly name: Uint8Array;
  readonly extra: Uint8Array;
  readonly isAscii: boolean;
  /** The name as text: ASCII as is; other bytes decoded as UTF-8 with U+FFFD for invalid sequences (diagnostics only). */
  readonly displayName: string;
}

/** Reads and verifies the archive structure: the directory, or the first violated check. */
export function* readZipDirectory(size: number, limits: PackLimits): Io<ZipDirectory | PackDiagnostic> {
  try {
    return yield* read(size, limits);
  } catch (e) {
    if (e instanceof ZipFailure) return e.diagnostic;
    throw e;
  }
}

function lastEndSignature(tail: Uint8Array): number {
  for (let i = tail.length - 4; i >= 0; i--)
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) return i;
  return -1;
}

function* read(size: number, limits: PackLimits): Io<ZipDirectory> {
  // Row 1: size; the end record is the last signature in the last 65,557 bytes, and its comment must end the archive exactly.
  if (size > limits.maxPackageBytes) throw fail(PackCodes.sizeLimit, '', `The archive has ${size} bytes; the limit is ${limits.maxPackageBytes}.`);
  if (size < END_LENGTH) throw fail(PackCodes.archiveStructure, '', 'The archive is too small to hold an end-of-central-directory record.');
  const tailLength = Math.min(size, MAX_END_SEARCH);
  const tailStart = size - tailLength;
  const tail = yield* readBytes(tailStart, tailLength);
  const found = lastEndSignature(tail);
  if (found < 0) throw fail(PackCodes.archiveStructure, '', 'No end-of-central-directory record in the last 65,557 bytes.');
  if (found + END_LENGTH > tailLength) throw fail(PackCodes.archiveStructure, '', 'The last end-of-central-directory signature is not followed by a complete end record.');
  if (found + END_LENGTH + u16(tail, found + 20) !== tailLength)
    throw fail(PackCodes.archiveStructure, '', "The end record's comment does not end the archive exactly (trailing data or a second end record).");
  const end = tailStart + found;
  const disk = u16(tail, found + 4), centralDisk = u16(tail, found + 6), onDisk = u16(tail, found + 8), total = u16(tail, found + 10);
  const centralSize = u32(tail, found + 12), centralOffset = u32(tail, found + 16);

  // Row 2: no ZIP64, single disk, consistent counts, central directory directly before the end record.
  if (onDisk === 0xffff || total === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff)
    throw fail(PackCodes.unsupportedArchiveFeature, '', 'ZIP64 end-of-central-directory values are not supported.');
  // The locator is looked for unconditionally: other readers follow it even when the classic central directory also ends at the end
  // record (a ZIP64 record and locator hidden in the last central record's comment).
  if (end >= 20) {
    const locator = yield* readBytes(end - 20, 4);
    if (u32(locator, 0) === ZIP64_LOCATOR_SIGNATURE)
      throw fail(PackCodes.unsupportedArchiveFeature, '', 'A ZIP64 end-of-central-directory locator is present; ZIP64 is not supported.');
  }
  if (disk !== 0 || centralDisk !== 0) throw fail(PackCodes.unsupportedArchiveFeature, '', 'Multi-disk archives are not supported.');
  if (onDisk !== total) throw fail(PackCodes.archiveStructure, '', "The end record's two entry counts differ.");
  if (centralOffset + centralSize !== end) throw fail(PackCodes.archiveStructure, '', 'The central directory does not end exactly at the end record.');

  // The central records must fill the central directory exactly (it lies inside the archive: it ends at the end record).
  const cd = yield* readBytes(centralOffset, centralSize);
  const records: Central[] = [];
  let position = 0;
  for (let i = 0; i < total; i++) {
    if (position + CENTRAL_LENGTH > centralSize) throw fail(PackCodes.archiveStructure, '', 'The central directory is shorter than its records.');
    if (u32(cd, position) !== CENTRAL_SIGNATURE) throw fail(PackCodes.archiveStructure, '', `Central record ${i} has no central-directory signature.`);
    const nameLength = u16(cd, position + 28), extraLength = u16(cd, position + 30), commentLength = u16(cd, position + 32);
    const next = position + CENTRAL_LENGTH + nameLength + extraLength + commentLength;
    if (next > centralSize) throw fail(PackCodes.archiveStructure, '', `Central record ${i} extends past the central directory.`);
    const name = cd.slice(position + CENTRAL_LENGTH, position + CENTRAL_LENGTH + nameLength);
    const extra = cd.slice(position + CENTRAL_LENGTH + nameLength, position + CENTRAL_LENGTH + nameLength + extraLength);
    records.push({
      index: i, versionMadeBy: u16(cd, position + 4), versionNeeded: u16(cd, position + 6), flags: u16(cd, position + 8),
      method: u16(cd, position + 10), crc: u32(cd, position + 16), compressedSize: u32(cd, position + 20), uncompressedSize: u32(cd, position + 24),
      diskStart: u16(cd, position + 34), externalAttributes: u32(cd, position + 38), localOffset: u32(cd, position + 42), name, extra,
      isAscii: name.every((b) => b >= 0x20 && b < 0x7f), displayName: replacingDecoder.decode(name),
    });
    position = next;
  }
  if (position !== centralSize) throw fail(PackCodes.archiveStructure, '', 'The central directory size disagrees with its records.');
  // Row 2 (single disk): every entry starts on disk 0.
  for (const r of records)
    if (r.diskStart !== 0) throw fail(PackCodes.unsupportedArchiveFeature, r.displayName, 'The entry starts on another disk (multi-disk archives are not supported).');

  // Row 3: entry count (the records above are bounded by the central directory size, at most 65,535 of them).
  if (total > limits.maxEntries) throw fail(PackCodes.entryLimit, '', `The archive has ${total} entries; the limit is ${limits.maxEntries}.`);

  // Row 4: per central record features.
  for (const r of records) {
    const path = r.displayName;
    if (r.versionNeeded > 20) throw fail(PackCodes.unsupportedArchiveFeature, path, `Version needed to extract ${r.versionNeeded} is above 20.`);
    if ((r.flags & ENCRYPTION_FLAGS) !== 0) throw fail(PackCodes.unsupportedArchiveFeature, path, 'The entry is encrypted.');
    if (r.method !== 0 && r.method !== 8) throw fail(PackCodes.unsupportedArchiveFeature, path, `Compression method ${r.method} is not supported (only 0 stored and 8 deflate).`);
    if (r.method === 0 && r.compressedSize !== r.uncompressedSize) throw fail(PackCodes.unsupportedArchiveFeature, path, "A stored entry's compressed and uncompressed sizes differ.");
    if (hasExtraBlock(r.extra, ZIP64_EXTRA_ID)) throw fail(PackCodes.unsupportedArchiveFeature, path, 'The entry has a ZIP64 extra field.');
    if (hasExtraBlock(r.extra, UNICODE_PATH_EXTRA_ID)) throw fail(PackCodes.unsupportedArchiveFeature, path, 'The entry has a Unicode Path extra field (0x7075).');
  }
  // Row 5: names.
  for (const r of records) {
    if (!r.isAscii) throw fail(PackCodes.invalidPath, r.displayName, 'The entry name is not ASCII.');
    const name = r.displayName;
    const directory = name.endsWith('/');
    const valid = directory ? isValidPackPath(name.substring(0, name.length - 1)) && r.uncompressedSize === 0 && r.compressedSize === 0 : isValidPackPath(name);
    if (!valid)
      throw fail(PackCodes.invalidPath, name, directory ? "The directory entry is not a valid path followed by '/' with both sizes 0." : 'The entry name is not a valid path (CharacterPack.md §6.1).');
  }
  // Row 6: file types in the high 4 bits of the external attributes, whatever the made-by host; the MS-DOS directory attribute.
  for (const r of records) {
    const type = (r.externalAttributes >>> 28) & 0xf;
    const directory = r.displayName.endsWith('/');
    if (type === 0xa) throw fail(PackCodes.symlink, r.displayName, 'The entry is a symbolic link.');
    if (type !== 0 && type !== 8 && type !== 4)
      throw fail(PackCodes.invalidEntry, r.displayName, `The entry's file type 0x${(type << 12).toString(16).toUpperCase().padStart(4, '0')} is not a regular file or directory.`);
    if ((type === 4 && !directory) || (type === 8 && directory))
      throw fail(PackCodes.invalidEntry, r.displayName, "The entry's file type disagrees with its name (directories end with '/').");
    if (!directory && (r.externalAttributes & 0x10) !== 0) throw fail(PackCodes.invalidEntry, r.displayName, 'The file entry has the MS-DOS directory attribute.');
  }
  // Row 7: duplicates.
  const names = new Set<string>();
  for (const r of records) {
    if (names.has(r.displayName)) throw fail(PackCodes.duplicateEntry, r.displayName, 'Two central records have this name.');
    names.add(r.displayName);
  }
  // Row 8: sizes.
  let sum = 0;
  for (const r of records) {
    if (r.uncompressedSize > limits.maxEntryBytes)
      throw fail(PackCodes.sizeLimit, r.displayName, `The entry's uncompressed size ${r.uncompressedSize} exceeds the limit ${limits.maxEntryBytes}.`);
    sum += r.uncompressedSize;
    if (sum > limits.maxTotalBytes) throw fail(PackCodes.sizeLimit, r.displayName, `The total uncompressed size exceeds the limit ${limits.maxTotalBytes}.`);
  }
  // Row 9: no path is both a file and a directory.
  const directories = new Set<string>();
  for (const r of records) {
    const name = r.displayName.replace(/\/+$/, '');
    if (r.displayName.endsWith('/')) directories.add(name);
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) directories.add(name.substring(0, slash));
  }
  for (const r of records)
    if (!r.displayName.endsWith('/') && directories.has(r.displayName)) throw fail(PackCodes.pathCollision, r.displayName, 'The name is both a file and a directory.');

  // Row 10: local headers.
  const entries: { -readonly [K in keyof ZipEntry]: ZipEntry[K] }[] = new Array(records.length);
  for (const r of records) {
    const path = r.displayName;
    // The local header (fixed part, name and extra field) lies before the central directory: at an offset in the central directory, the
    // end record or past the archive there is no local header, whatever bytes are found (row 10, not row 12).
    if (r.localOffset + LOCAL_LENGTH > centralOffset)
      throw fail(PackCodes.archiveStructure, path, "No local header at the central record's offset (it is not before the central directory).");
    const local = yield* readBytes(r.localOffset, LOCAL_LENGTH);
    if (u32(local, 0) !== LOCAL_SIGNATURE) throw fail(PackCodes.archiveStructure, path, "No local header at the central record's offset.");
    const flags = u16(local, 6), method = u16(local, 8);
    const crc = u32(local, 14), compressed = u32(local, 18), uncompressed = u32(local, 22);
    const nameLength = u16(local, 26), extraLength = u16(local, 28);
    if (flags !== r.flags || method !== r.method) throw fail(PackCodes.archiveStructure, path, "The local header's flags or method differ from the central record.");
    const data = r.localOffset + LOCAL_LENGTH + nameLength + extraLength;
    if (data > centralOffset) throw fail(PackCodes.archiveStructure, path, "The local header's name and extra field run into the central directory.");
    // Data or a descriptor running into the central directory or past the archive is found by rows 11 and 12.
    const localNameAndExtra = yield* readBytes(r.localOffset + LOCAL_LENGTH, nameLength + extraLength);
    if (nameLength !== r.name.length || !r.name.every((b, i) => localNameAndExtra[i] === b))
      throw fail(PackCodes.archiveStructure, path, "The local header's name differs from the central record.");
    const descriptor = (r.flags & 8) !== 0;
    const agrees = (localValue: number, central: number) => localValue === central || (descriptor && localValue === 0);
    if (!agrees(crc, r.crc) || !agrees(compressed, r.compressedSize) || !agrees(uncompressed, r.uncompressedSize))
      throw fail(PackCodes.archiveStructure, path, "The local header's CRC-32 or sizes differ from the central record.");
    const localExtra = localNameAndExtra.subarray(nameLength);
    if (hasExtraBlock(localExtra, ZIP64_EXTRA_ID)) throw fail(PackCodes.unsupportedArchiveFeature, path, 'The local header has a ZIP64 extra field.');
    if (hasExtraBlock(localExtra, UNICODE_PATH_EXTRA_ID)) throw fail(PackCodes.unsupportedArchiveFeature, path, 'The local header has a Unicode Path extra field (0x7075).');
    entries[r.index] = {
      name: path, index: r.index, isDirectory: path.endsWith('/'), method: r.method, flags: r.flags, crc: r.crc, compressedSize: r.compressedSize,
      uncompressedSize: r.uncompressedSize, localOffset: r.localOffset, dataOffset: data, end: data + r.compressedSize, descriptorLength: 0,
      versionMadeBy: r.versionMadeBy, versionNeeded: r.versionNeeded, externalAttributes: r.externalAttributes,
    };
  }

  // Row 11: data descriptors: the 16- or 12-byte form whose fields match and whose end is where the next range begins.
  const sorted = [...entries].sort((a, b) => a.localOffset - b.localOffset || a.index - b.index);
  for (let k = 0; k < sorted.length; k++) {
    const e = sorted[k]!;
    if ((e.flags & 8) === 0) continue;
    const next = k + 1 < sorted.length ? sorted[k + 1]!.localOffset : centralOffset;
    const dataEnd = e.dataOffset + e.compressedSize;
    const matches = function* (length: number): Io<boolean> {
      if (dataEnd + length !== next || dataEnd + length > size) return false;
      const d = yield* readBytes(dataEnd, length);
      const fields = length === 16 ? 4 : 0;
      if (length === 16 && u32(d, 0) !== DESCRIPTOR_SIGNATURE) return false;
      return u32(d, fields) === e.crc && u32(d, fields + 4) === e.compressedSize && u32(d, fields + 8) === e.uncompressedSize;
    };
    const sixteen = yield* matches(16), twelve = yield* matches(12);
    if (sixteen === twelve)
      throw fail(PackCodes.archiveStructure, e.name, sixteen ? 'The data descriptor is ambiguous.' : 'No 12- or 16-byte data descriptor matches the central record and ends where the next range begins.');
    e.descriptorLength = sixteen ? 16 : 12;
    e.end = dataEnd + e.descriptorLength;
  }

  // Row 12: the entry ranges tile the bytes before the central directory exactly.
  let expected = 0;
  for (const e of sorted) {
    if (e.localOffset < expected) throw fail(PackCodes.overlappingEntries, e.name, "The entry's range overlaps the previous entry.");
    if (e.localOffset > expected) throw fail(PackCodes.archiveStructure, e.name, expected === 0 ? 'Data precedes the first local header.' : 'Unaccounted bytes precede the entry (a gap).');
    expected = e.end;
  }
  if (expected > centralOffset) throw fail(PackCodes.overlappingEntries, sorted[sorted.length - 1]!.name, "The last entry's range overlaps the central directory.");
  if (expected < centralOffset) throw fail(PackCodes.archiveStructure, '', 'Unaccounted bytes precede the central directory.');
  return new ZipDirectory(entries.map((e) => Object.freeze(e)), centralOffset, centralSize);
}
