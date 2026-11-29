import { equalsIgnoreCase, foldCase, guidText, u16, u32, utf16 } from './binary.js';
import { AcsFormatError } from './errors.js';
import { MAX_FILE_BYTES } from './acs2-reader.js';

const MAX_REG_SECT = 0xfffffffa, DIF_SECT = 0xfffffffc, FAT_SECT = 0xfffffffd, END_OF_CHAIN = 0xfffffffe, FREE_SECT = 0xffffffff, NO_STREAM = 0xffffffff;
const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const MAX_STREAM_BYTES = 64 * 1024 * 1024;
const MAX_DIRECTORY_ENTRIES = 65_536;

/** @internal A stream that is a direct child of the root storage. */
export interface CompoundFileStream {
  readonly name: string;
  readonly length: number;
  readonly entryIndex: number;
  readonly inMiniStream: boolean;
}

interface Entry {
  readonly name: string;
  readonly type: number;
  readonly left: number;
  readonly right: number;
  readonly child: number;
  readonly clsid: string;
  readonly start: number;
  readonly size: number;
}

function container(message: string): AcsFormatError {
  return new AcsFormatError('container', message);
}
function limit(message: string): AcsFormatError {
  return new AcsFormatError('limit', message);
}

/** @internal True when the bytes start with the 8-byte compound-file signature. */
export function hasCompoundFileSignature(data: Uint8Array): boolean {
  if (data.length < 8) return false;
  for (let i = 0; i < 8; i++) if (data[i] !== SIGNATURE[i]) return false;
  return true;
}

/**
 * @internal A bounded, read-only reader of the Compound File Binary format subset that ACS 1.5 characters use (ACS15.md §2): version 3
 * and 4 headers, DIFAT chains, FAT and mini-FAT chains, the root mini stream and the root's streams. Every sector number is checked,
 * every chain is cycle-checked by length and sector ownership, and sizes are bounded. Failures are `container` or `limit`.
 */
export class CompoundFile {
  readonly majorVersion: number;
  readonly rootClsid: string;
  readonly streams: readonly CompoundFileStream[];
  private readonly sectorSize: number;
  private readonly miniSectorSize: number;
  private readonly sectorCount: number;
  private readonly fat: Uint32Array;
  private readonly miniFat: Uint32Array;
  private readonly miniStream: Uint8Array;
  private readonly byName = new Map<string, { stream: CompoundFileStream; start: number }>();

  constructor(private readonly bytes: Uint8Array) {
    const data = bytes;
    if (data.length > MAX_FILE_BYTES) throw limit('Compound file exceeds the file size policy.');
    if (data.length < 512) throw container('Truncated compound-file header.');
    if (!hasCompoundFileSignature(data)) throw container('Missing compound-file signature.');
    const major = u16(data, 26);
    this.majorVersion = major;
    if (u16(data, 28) !== 0xfffe) throw container('Unsupported byte order mark.');
    const sectorShift = u16(data, 30), miniShift = u16(data, 32);
    if (major === 3 ? sectorShift !== 9 : major === 4 ? sectorShift !== 12 : true) throw container(`Unsupported compound-file version ${major}.`);
    if (miniShift !== 6) throw container(`Unsupported mini sector shift ${miniShift}.`);
    const sectorSize = 1 << sectorShift, miniSectorSize = 1 << miniShift;
    this.sectorSize = sectorSize;
    this.miniSectorSize = miniSectorSize;
    const directorySectors = u32(data, 40), fatSectors = u32(data, 44), firstDirectory = u32(data, 48);
    const miniCutoff = u32(data, 56);
    const firstMiniFat = u32(data, 60), miniFatSectors = u32(data, 64), firstDifat = u32(data, 68), difatSectors = u32(data, 72);
    if (major === 3 && directorySectors !== 0) throw container('Version 3 compound files must not declare a directory sector count.');
    if (miniCutoff !== 4096) throw container(`Unsupported mini-stream cutoff ${miniCutoff}.`);
    if (data.length < sectorSize) throw container('Truncated compound-file header sector.');
    const body = data.length - sectorSize;
    const count = Math.floor((body + sectorSize - 1) / sectorSize);
    this.sectorCount = count;
    const owner = new Int32Array(count);
    const OWNER_FAT = -1, OWNER_DIFAT = -2, OWNER_DIRECTORY = -3, OWNER_MINI_FAT = -4, OWNER_MINI_STREAM = -5;
    const own = (sector: number, id: number, what: string) => {
      if (sector >= count) throw container(`${what} references sector ${sector} outside the file.`);
      if (owner[sector] === id) throw container(`${what} chain is cyclic (sector ${sector} repeats).`);
      if (owner[sector] !== 0) throw container(`${what} sector ${sector} is already used by another structure.`);
      owner[sector] = id;
    };

    if (fatSectors > count) throw container('FAT sector count exceeds the file.');
    if (difatSectors > count) throw container('DIFAT sector count exceeds the file.');
    const fatList: number[] = [];
    for (let i = 0; i < 109 && fatList.length < fatSectors; i++) fatList.push(u32(data, 76 + 4 * i));
    for (let i = fatList.length; i < 109; i++) if (u32(data, 76 + 4 * i) !== FREE_SECT) throw container('Unused header DIFAT entries must be free.');
    let difat = firstDifat;
    const perDifat = sectorSize / 4 - 1;
    let difatSeen = 0;
    while (fatList.length < fatSectors) {
      if (difat === END_OF_CHAIN || difat === FREE_SECT) throw container('DIFAT chain ends before every FAT sector is listed.');
      if (++difatSeen > difatSectors) throw container('DIFAT chain is longer than declared (or cyclic).');
      own(difat, OWNER_DIFAT, 'DIFAT');
      const s = this.sector(difat);
      for (let i = 0; i < perDifat && fatList.length < fatSectors; i++) fatList.push(u32(data, s + 4 * i));
      difat = u32(data, s + 4 * perDifat);
    }
    if (difatSeen !== difatSectors) throw container('DIFAT sector count does not match the chain.');
    if (difatSectors === 0 && firstDifat !== END_OF_CHAIN && firstDifat !== FREE_SECT) throw container('DIFAT start without DIFAT sectors.');

    const entriesPerSector = sectorSize / 4;
    if (fatList.length * entriesPerSector < count) throw container('FAT does not cover every sector of the file.');
    const fat = new Uint32Array(count);
    this.fat = fat;
    for (let i = 0; i < fatList.length; i++) {
      const sector = fatList[i]!;
      own(sector, OWNER_FAT, 'FAT');
      const s = this.sector(sector);
      for (let j = 0; j < entriesPerSector; j++) {
        const at = i * entriesPerSector + j, value = u32(data, s + 4 * j);
        if (at < count) fat[at] = value;
        else if (value !== FREE_SECT) throw container(`FAT entry ${at} beyond the last sector is not free.`);
      }
    }
    for (const sector of fatList) if (fat[sector] !== FAT_SECT) throw container(`FAT sector ${sector} is not marked as FAT in the FAT.`);
    for (let i = 0; i < count; i++) if (owner[i] === OWNER_DIFAT && fat[i] !== DIF_SECT) throw container(`DIFAT sector ${i} is not marked as DIFAT in the FAT.`);

    const directoryChain = this.chain(firstDirectory, OWNER_DIRECTORY, 'Directory', own);
    if (directoryChain.length === 0) throw container('Empty directory chain.');
    if (major === 4 && directorySectors !== 0 && directorySectors !== directoryChain.length) throw container('Directory sector count does not match the chain.');
    const entryCount = directoryChain.length * (sectorSize / 128);
    if (entryCount > MAX_DIRECTORY_ENTRIES) throw limit('Directory exceeds the entry policy.');
    const directory = new Uint8Array(entryCount * 128);
    directoryChain.forEach((sector, i) => directory.set(data.subarray(this.sector(sector), this.sector(sector) + sectorSize), i * sectorSize));
    const entryAt = (i: number) => this.readEntry(directory, i);
    const root = entryAt(0);
    if (root.type !== 5) throw container('Directory entry 0 is not the root storage.');
    this.rootClsid = root.clsid;

    const miniFatChain = this.chain(firstMiniFat, OWNER_MINI_FAT, 'Mini FAT', own);
    if (miniFatChain.length !== miniFatSectors) throw container('Mini FAT sector count does not match the chain.');
    const miniFat = new Uint32Array(miniFatChain.length * entriesPerSector);
    miniFatChain.forEach((sector, i) => {
      const s = this.sector(sector);
      for (let j = 0; j < entriesPerSector; j++) miniFat[i * entriesPerSector + j] = u32(data, s + 4 * j);
    });
    this.miniFat = miniFat;
    if (root.size === 0) this.miniStream = new Uint8Array(0);
    else {
      const chain = this.chain(root.start, OWNER_MINI_STREAM, 'Mini stream', own);
      this.checkFits(chain, root.size, 'Mini stream');
      this.miniStream = this.readChain(chain, root.size);
    }
    const miniSectors = Math.floor((root.size + miniSectorSize - 1) / miniSectorSize);
    const miniOwner = new Int32Array(Math.min(miniFat.length, miniSectors));

    const list: CompoundFileStream[] = [];
    const visited = new Uint8Array(entryCount);
    const pending: number[] = [];
    if (root.child !== NO_STREAM) pending.push(root.child);
    visited[0] = 1;
    let declared = 0, streamId = 1;
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (id >= entryCount) throw container(`Directory reference ${id} outside the directory.`);
      if (visited[id]) throw container(`Directory entry ${id} is referenced twice (cyclic or shared tree).`);
      visited[id] = 1;
      const e = entryAt(id);
      if (e.type !== 1 && e.type !== 2) throw container(`Directory entry ${id} in the root tree is not a stream or storage.`);
      if (e.left !== NO_STREAM) pending.push(e.left);
      if (e.right !== NO_STREAM) pending.push(e.right);
      if (e.type === 1) continue; // a nested storage: never entered
      declared += e.size;
      if (declared > MAX_FILE_BYTES) throw limit('Declared stream sizes exceed the aggregate policy.');
      const mini = e.size > 0 && e.size < miniCutoff;
      const sid = ++streamId;
      if (mini) this.miniChain(e.start, e.size, sid, miniOwner, e.name);
      else if (e.size > 0) this.checkFits(this.chain(e.start, sid, `Stream '${e.name}'`, own), e.size, `Stream '${e.name}'`);
      const stream: CompoundFileStream = { name: e.name, length: e.size, entryIndex: id, inMiniStream: mini };
      const key = foldCase(e.name);
      if (this.byName.has(key)) throw container(`Ambiguous root stream name '${e.name}'.`);
      this.byName.set(key, { stream, start: e.start });
      list.push(stream);
    }
    list.sort((a, b) => a.entryIndex - b.entryIndex);
    this.streams = list;
  }

  /** The root stream named `name` (compared ignoring case), or null. */
  find(name: string): CompoundFileStream | null {
    return this.byName.get(foldCase(name))?.stream ?? null;
  }

  /** The content of a root stream. */
  read(stream: CompoundFileStream): Uint8Array {
    const known = this.byName.get(foldCase(stream.name));
    if (!known || known.stream !== stream || !equalsIgnoreCase(known.stream.name, stream.name)) throw container('Stream does not belong to this file.');
    const length = stream.length;
    const result = new Uint8Array(length);
    let s = known.start, at = 0;
    if (stream.inMiniStream) {
      while (at < length) {
        const n = Math.min(this.miniSectorSize, length - at);
        result.set(this.miniStream.subarray(s * this.miniSectorSize, s * this.miniSectorSize + n), at);
        at += n;
        s = this.miniFat[s]!;
      }
    } else {
      while (at < length) {
        const n = Math.min(this.sectorSize, length - at), start = (s + 1) * this.sectorSize;
        result.set(this.bytes.subarray(start, start + n), at);
        at += n;
        s = this.fat[s]!;
      }
    }
    return result;
  }

  private sector(sector: number): number {
    const start = (sector + 1) * this.sectorSize;
    if (sector >= this.sectorCount || start >= this.bytes.length) throw container(`Sector ${sector} is outside the file.`);
    if (this.bytes.length - start < this.sectorSize) throw container(`Sector ${sector} is truncated.`);
    return start;
  }

  private chain(start: number, id: number, what: string, own: (sector: number, id: number, what: string) => void): number[] {
    const chain: number[] = [];
    let s = start;
    while (s !== END_OF_CHAIN) {
      if (s > MAX_REG_SECT || s >= this.sectorCount) throw container(`${what} chain references invalid sector 0x${s.toString(16)}.`);
      if (chain.length >= this.sectorCount) throw container(`${what} chain is cyclic.`);
      own(s, id, what);
      chain.push(s);
      s = this.fat[s]!;
    }
    return chain;
  }

  private checkFits(chain: number[], size: number, what: string): void {
    if (chain.length * this.sectorSize < size || (chain.length - 1) * this.sectorSize >= size)
      throw container(`${what} size ${size} does not match its ${chain.length}-sector chain.`);
    const last = size - (chain.length - 1) * this.sectorSize;
    if ((chain[chain.length - 1]! + 1) * this.sectorSize + last > this.bytes.length) throw container(`${what} extends past the end of the file.`);
    for (let i = 0; i < chain.length - 1; i++) if ((chain[i]! + 2) * this.sectorSize > this.bytes.length) throw container(`${what} sector ${chain[i]} is truncated.`);
  }

  private miniChain(start: number, size: number, id: number, owner: Int32Array, name: string): void {
    const needed = Math.floor((size + this.miniSectorSize - 1) / this.miniSectorSize);
    let remaining = size, s = start, n = 0;
    while (s !== END_OF_CHAIN) {
      if (s >= this.miniFat.length || s >= owner.length) throw container(`Stream '${name}' mini chain references invalid mini sector 0x${s.toString(16)}.`);
      if (++n > needed) throw container(`Stream '${name}' mini chain is longer than its size (or cyclic).`);
      if (owner[s] !== 0) throw container(`Stream '${name}' mini sector ${s} is already used by another stream.`);
      owner[s] = id;
      const used = Math.min(this.miniSectorSize, remaining);
      if (s * this.miniSectorSize + used > this.miniStream.length) throw container(`Stream '${name}' extends past the mini stream.`);
      remaining -= used;
      s = this.miniFat[s]!;
    }
    if (n !== needed) throw container(`Stream '${name}' size ${size} does not match its ${n}-sector mini chain.`);
  }

  private readChain(chain: number[], length: number): Uint8Array {
    const result = new Uint8Array(length);
    let at = 0;
    for (const s of chain) {
      const n = Math.min(this.sectorSize, length - at), start = (s + 1) * this.sectorSize;
      result.set(this.bytes.subarray(start, start + n), at);
      at += n;
    }
    return result;
  }

  private readEntry(directory: Uint8Array, index: number): Entry {
    const e = index * 128;
    const type = directory[e + 66]!;
    if (type === 0) return { name: '', type: 0, left: NO_STREAM, right: NO_STREAM, child: NO_STREAM, clsid: '', start: 0, size: 0 };
    if (type !== 1 && type !== 2 && type !== 5) throw container(`Directory entry ${index} has unsupported type ${type}.`);
    const nameBytes = u16(directory, e + 64);
    if (nameBytes < 2 || nameBytes > 64 || (nameBytes & 1) !== 0) throw container(`Directory entry ${index} has an invalid name length ${nameBytes}.`);
    if (u16(directory, e + nameBytes - 2) !== 0) throw container(`Directory entry ${index} name is not terminated.`);
    const name = utf16(directory, e, (nameBytes - 2) / 2);
    if (name === null) throw container(`Directory entry ${index} name is not valid UTF-16.`);
    if (name.length === 0 && type !== 5) throw container(`Directory entry ${index} has an empty name.`);
    const low = u32(directory, e + 120), high = u32(directory, e + 124);
    const size = this.majorVersion === 3 ? low : high * 0x100000000 + low; // version 3 readers ignore the high 32 bits
    if (size > MAX_STREAM_BYTES) throw limit(`Stream '${name}' exceeds the stream policy.`);
    return { name, type, left: u32(directory, e + 68), right: u32(directory, e + 72), child: u32(directory, e + 76), clsid: guidText(directory, e + 80), start: u32(directory, e + 116), size };
  }
}
