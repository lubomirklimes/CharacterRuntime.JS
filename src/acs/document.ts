import { foldCase } from './binary.js';
import { readAcs2, MAX_FILE_BYTES, type Locator } from './acs2-reader.js';
import { Acs15File, type UnavailableAnimation } from './acs15.js';
import { hasCompoundFileSignature } from './compound-file.js';
import { AcsFormatError } from './errors.js';
import { checkDimensions, IndexedImage, indexedToRgba, MAX_IMAGES, parseImageRecord, validateIndices, type RgbaImage } from './image.js';
import { characterMetadata, type CharacterMetadata } from './metadata.js';
import type { Character } from './model.js';
import { WaveAudio } from './wave.js';

/**
 * A character file opened for playback: the read-only character model plus on-demand decoding of single images and sounds. Nothing is
 * decoded when the file is opened (ACS 1.5 streams are expanded once to read their layout and then released).
 */
export interface CharacterDocument {
  readonly character: Character;
  readonly metadata: CharacterMetadata;
  /** Animations the file lists but cannot provide (damaged ACS 1.5 streams), by name. Empty for ACS 2.x. */
  readonly unavailableAnimations: readonly UnavailableAnimation[];
  /** True when `name` (ignoring case) is an unavailable animation. */
  isUnavailable(name: string): boolean;
  /**
   * Image `index` as validated palette indices. Throws {@link AcsFormatError}: `image-index` for a missing image, an undecodable-image
   * code (`compression`, `image-bounds`, `image-length`, `unsupported-image`, `palette`) or `image-limit` / `unsupported-region`.
   */
  readImage(index: number): IndexedImage;
  /** Image `index` as RGBA (key index transparent). */
  readImageRgba(index: number): RgbaImage;
  /** Sound `index`. Throws for a missing index (`sound-index`) and for undecodable sounds (`not-supported`, `invalid-argument`). */
  readSound(index: number): WaveAudio;
}

abstract class DocumentBase implements CharacterDocument {
  readonly metadata: CharacterMetadata;
  private readonly unavailableKeys: ReadonlySet<string>;
  protected constructor(readonly character: Character, readonly unavailableAnimations: readonly UnavailableAnimation[]) {
    this.metadata = characterMetadata(character);
    this.unavailableKeys = new Set(unavailableAnimations.map((u) => foldCase(u.name)));
  }
  isUnavailable(name: string): boolean {
    return this.unavailableKeys.has(foldCase(name));
  }
  abstract readImage(index: number): IndexedImage;
  abstract readSound(index: number): WaveAudio;
  readImageRgba(index: number): RgbaImage {
    return indexedToRgba(this.readImage(index), this.character.palette, this.character.transparentIndex);
  }
  protected checkImageIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.character.imageCount) throw new AcsFormatError('image-index', 'Missing image reference.');
  }
  protected checkSoundIndex(index: number): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.character.soundCount) throw new AcsFormatError('sound-index', 'Missing sound.');
  }
}

class Acs2Document extends DocumentBase {
  private readonly images: readonly Locator[];
  private readonly sounds: readonly Locator[];
  constructor(private readonly bytes: Uint8Array) {
    const file = readAcs2(bytes);
    super(file.character, []);
    this.images = file.images;
    this.sounds = file.sounds;
    if (file.images.length > MAX_IMAGES) throw new AcsFormatError('image-limit', 'Image count exceeds decode policy.');
    checkDimensions(file.character.width, file.character.height);
  }
  readImage(index: number): IndexedImage {
    this.checkImageIndex(index);
    const block = this.images[index]!;
    const image = parseImageRecord(this.bytes.subarray(block.offset, block.offset + block.size));
    validateIndices(image, this.character.palette, this.character.transparentIndex);
    return image;
  }
  readSound(index: number): WaveAudio {
    this.checkSoundIndex(index);
    const block = this.sounds[index]!;
    return WaveAudio.read(this.bytes.subarray(block.offset, block.offset + block.size));
  }
}

class Acs15Document extends DocumentBase {
  constructor(private readonly file: Acs15File) {
    super(file.character, file.unavailable);
  }
  readImage(index: number): IndexedImage {
    this.checkImageIndex(index);
    const o = this.file.images[index]!;
    checkDimensions(o.width, o.height);
    const data = this.file.decodedStream(o.animation).slice(o.pixelOffset, o.pixelOffset + o.pixelLength);
    const image = new IndexedImage(o.width, o.height, data);
    validateIndices(image, this.character.palette, this.character.transparentIndex);
    return image;
  }
  readSound(index: number): WaveAudio {
    this.checkSoundIndex(index);
    const o = this.file.sounds[index]!;
    return WaveAudio.read(this.file.decodedStream(o.animation).slice(o.dataOffset, o.dataOffset + o.length));
  }
}

/** The format suggested by the first bytes: `acs15` for a compound file, `acs2` for the ACS 2.x signature, otherwise null. */
export function detectFormat(head: Uint8Array): 'acs2' | 'acs15' | null {
  if (hasCompoundFileSignature(head)) return 'acs15';
  if (head.length >= 4 && head[0] === 0xc3 && head[1] === 0xab && head[2] === 0xcd && head[3] === 0xab) return 'acs2';
  return null;
}

/**
 * Opens an ACS 2.x or ACS 1.5 character from its bytes (the array is kept, not copied; it must not be modified). Throws
 * {@link AcsFormatError} with the code of the first failing check (ACS.md §2, ACS15.md §7).
 */
export function openCharacterDocument(bytes: Uint8Array): CharacterDocument {
  if (bytes.length > MAX_FILE_BYTES) throw new AcsFormatError('limit', 'File exceeds 256 MiB policy.');
  return detectFormat(bytes) === 'acs15' ? new Acs15Document(new Acs15File(bytes)) : new Acs2Document(bytes);
}
