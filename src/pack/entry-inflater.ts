// Steps 1 and 2 of an entry read (CharacterPack.md §10.2): inflation bounded on both sides, then size and CRC-32. Every failure is
// `decompression`.
import { crc32 } from './crc32.js';
import { inflateRaw } from './inflate.js';
import { type PackDiagnostic, PackCodes, packDiagnostic } from './pack-diagnostic.js';
import { readBytes, type Io } from './pack-input.js';
import type { ZipEntry } from './zip-reader.js';

/**
 * The verified bytes of an archive entry (owned by the caller: never a view of the archive), or its `decompression` diagnostic. A
 * stored entry is copied as is (its size equals the declared size by the ZIP profile); a deflated entry receives exactly its compressed
 * bytes and must end exactly at the last of them with exactly the declared size (see {@link inflateRaw}); zero compressed bytes are no
 * DEFLATE stream at all.
 */
export function* readEntryData(entry: ZipEntry): Io<Uint8Array | PackDiagnostic> {
  let output: Uint8Array;
  if (entry.method === 0) {
    output = (yield* readBytes(entry.dataOffset, entry.uncompressedSize)).slice();
  } else {
    if (entry.compressedSize === 0)
      return packDiagnostic(PackCodes.decompression, entry.name, 'A deflated entry has no compressed bytes (at least one final block is required).');
    const compressed = yield* readBytes(entry.dataOffset, entry.compressedSize);
    const inflated = inflateRaw(compressed, entry.uncompressedSize);
    if (inflated.output === null) return packDiagnostic(PackCodes.decompression, entry.name, inflated.problem);
    output = inflated.output;
  }
  if (crc32(output) !== entry.crc) return packDiagnostic(PackCodes.decompression, entry.name, 'The CRC-32 of the entry differs from the central record.');
  return output;
}
