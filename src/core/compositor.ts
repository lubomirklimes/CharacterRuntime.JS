import { InvalidArgumentError } from '../acs/errors.js';
import type { IndexedImage, RgbaImage } from '../acs/image.js';
import { MAX_BITMAP_BYTES } from '../acs/image.js';

/** One indexed image placed at a frame offset. */
export interface IndexedLayer {
  readonly image: IndexedImage;
  readonly x: number;
  readonly y: number;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/**
 * Paints indexed layers in the given order (the first is drawn first): color-key pixels are skipped, every other pixel is written as its
 * opaque palette color. Layers are clipped to the canvas.
 */
export function composeIndexed(width: number, height: number, layers: readonly IndexedLayer[], palette: Uint32Array, transparent: number): RgbaImage {
  if (width < 1 || height < 1 || width * height * 4 > MAX_BITMAP_BYTES) throw new InvalidArgumentError('Canvas exceeds dimension/byte policy.');
  const pixels = new Uint8ClampedArray(width * height * 4);
  const colors = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i < palette.length ? palette[i]! : 0;
    const r = (c >>> 16) & 0xff, g = (c >>> 8) & 0xff, b = c & 0xff;
    colors[i] = LITTLE_ENDIAN ? ((0xff << 24) | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
  }
  const target = new Uint32Array(pixels.buffer);
  for (const layer of layers) {
    const { image } = layer, source = image.indices, stride = image.stride;
    const left = Math.max(0, layer.x), top = Math.max(0, layer.y);
    const right = Math.min(width, layer.x + image.width), bottom = Math.min(height, layer.y + image.height);
    for (let y = top; y < bottom; y++) {
      const row = (image.height - 1 - (y - layer.y)) * stride - layer.x;
      const d = y * width;
      for (let x = left; x < right; x++) {
        const index = source[row + x]!;
        if (index !== transparent) target[d + x] = colors[index]!;
      }
    }
  }
  return { width, height, pixels };
}

/**
 * Composes one frame (Runtime.md §8): layers are painted from the last listed to the first, so layer 0 is in front; painting stops at the
 * first undecodable layer (null) met from the back.
 */
export function composeFrame(width: number, height: number, layers: readonly (IndexedLayer | null)[], palette: Uint32Array, transparent: number): RgbaImage {
  const ordered: IndexedLayer[] = [];
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (!layer) break;
    ordered.push(layer);
  }
  return composeIndexed(width, height, ordered, palette, transparent);
}

/**
 * Composes a frame with a mouth overlay: frame layers in native order, Replace omits layer 0, the overlay is painted last; painting
 * stops at the first undecodable entry.
 */
export function composeMouthFrame(width: number, height: number, layers: readonly (IndexedLayer | null)[], overlay: IndexedLayer | null,
  replaceBody: boolean, palette: Uint32Array, transparent: number): RgbaImage {
  if (layers.length === 0) throw new InvalidArgumentError('A mouth overlay needs at least one frame layer.');
  const sequence: (IndexedLayer | null)[] = [];
  for (let i = layers.length - 1; i >= (replaceBody ? 1 : 0); i--) sequence.push(layers[i] ?? null);
  sequence.push(overlay);
  const ordered: IndexedLayer[] = [];
  for (const layer of sequence) {
    if (!layer) break;
    ordered.push(layer);
  }
  return composeIndexed(width, height, ordered, palette, transparent);
}
