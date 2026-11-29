import { u16, u32 } from './binary.js';
import { AcsFormatError } from './errors.js';
import { decodeLz, MAX_DECODED_BYTES } from './lz.js';

/** Largest image or canvas side (ACS.md §10). */
export const MAX_DIMENSION = 2048;
/** Largest image or canvas in RGBA bytes (16 MiB). */
export const MAX_BITMAP_BYTES = 16 * 1024 * 1024;
/** Most images in one character. */
export const MAX_IMAGES = 20_000;
/** Most layers on one frame that playback accepts (checked for a request, not for a single composition). */
export const MAX_LAYERS_PER_FRAME = 1024;

/**
 * A decoded image in its stored representation: palette indices, one byte per pixel, rows bottom-up, each padded to a multiple of four
 * bytes (ACS.md §6.2). Read-only by contract.
 */
export class IndexedImage {
  readonly stride: number;
  constructor(readonly width: number, readonly height: number, readonly indices: Uint8Array) {
    this.stride = (width + 3) & ~3;
  }
  /** The palette index at visible (top-down) coordinates. */
  at(x: number, y: number): number {
    return this.indices[(this.height - 1 - y) * this.stride + x]!;
  }
  get byteLength(): number {
    return this.indices.length;
  }
}

/** A straight-alpha RGBA image, rows top-down without padding. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
}

/** @internal */
export function checkDimensions(width: number, height: number): void {
  if (width < 1 || height < 1 || width > MAX_DIMENSION || height > MAX_DIMENSION || width * height * 4 > MAX_BITMAP_BYTES)
    throw new AcsFormatError('image-limit', `Dimensions ${width}x${height} exceed decode policy or are empty.`);
}

/**
 * @internal Parses an ACS 2.x image record (ACS.md §7) to its padded indices, in the normative check order (the palette check follows
 * separately in {@link validateIndices}).
 */
export function parseImageRecord(record: Uint8Array): IndexedImage {
  if (record.length < 10) throw new AcsFormatError('image-bounds', 'Image header is truncated.');
  const flag = record[0]!, width = u16(record, 1), height = u16(record, 3), compression = record[5]!, dataLength = u32(record, 6);
  if (flag !== 1) throw new AcsFormatError('unsupported-image', `Unsupported/empty image flag ${flag}.`);
  checkDimensions(width, height);
  const expected = ((width + 3) & ~3) * height;
  if (expected > MAX_DECODED_BYTES) throw new AcsFormatError('image-limit', 'Indexed output exceeds decompressor policy.');
  if (dataLength > record.length - 10) throw new AcsFormatError('image-bounds', 'Image payload exceeds its declared asset block.');
  const payload = record.subarray(10, 10 + dataLength);
  if (compression === 0 && payload.length !== expected) throw new AcsFormatError('image-length', 'Uncompressed scanlines do not match padded dimensions.');
  let indices: Uint8Array;
  if (compression === 1) indices = decodeLz(payload, expected);
  else if (compression === 0) indices = payload;
  else throw new AcsFormatError('unsupported-image', `Unknown compression flag ${compression}.`);
  const tail = record.subarray(10 + dataLength);
  // The auxiliary region suffix is never interpreted; only its envelope is checked.
  if (tail.length > 0 && (tail.length < 8 || u32(tail, 0) > tail.length - 8))
    throw new AcsFormatError('unsupported-region', 'Unrecognized auxiliary region envelope.');
  return new IndexedImage(width, height, indices);
}

/**
 * @internal Checks every visible pixel against the palette, top-down: an index that is neither the transparent index nor below the
 * palette count makes the image undecodable (`palette`).
 */
export function validateIndices(image: IndexedImage, palette: Uint32Array, transparent: number): void {
  checkDimensions(image.width, image.height);
  if (image.indices.length !== image.stride * image.height) throw new AcsFormatError('image-length', 'Indexed scanline byte count mismatch.');
  if (palette.length > 256) throw new AcsFormatError('palette', 'Palette has more than 256 entries.');
  if (palette.length === 256) return;
  const { width, height, stride, indices } = image;
  for (let y = 0; y < height; y++) {
    const row = (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const i = indices[row + x]!;
      if (i !== transparent && i >= palette.length) throw new AcsFormatError('palette', `Pixel index ${i} is outside palette.`);
    }
  }
}

/** Expands indices to RGBA: the transparent index is (0, 0, 0, 0), every other index its palette color with alpha 255 (ACS.md §6.1). */
export function indexedToRgba(image: IndexedImage, palette: Uint32Array, transparent: number): RgbaImage {
  validateIndices(image, palette, transparent);
  const { width, height, stride, indices } = image;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const i = indices[row + x]!;
      if (i === transparent) continue;
      const color = palette[i]!, at = (y * width + x) * 4;
      pixels[at] = (color >>> 16) & 0xff;
      pixels[at + 1] = (color >>> 8) & 0xff;
      pixels[at + 2] = color & 0xff;
      pixels[at + 3] = 255;
    }
  }
  return { width, height, pixels };
}
