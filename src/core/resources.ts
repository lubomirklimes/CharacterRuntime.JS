import { AcsFormatError, InvalidArgumentError, NotSupportedError } from '../acs/errors.js';
import { MAX_LAYERS_PER_FRAME, type IndexedImage, type RgbaImage } from '../acs/image.js';
import { checkMouth } from '../acs/mouth.js';
import type { MouthRecord } from '../acs/model.js';
import type { CharacterSource } from './source.js';
import { composeFrame, composeMouthFrame, type IndexedLayer } from './compositor.js';

/** Counters of one cache (a snapshot). */
export interface CacheStatistics {
  readonly bytes: number;
  readonly peakBytes: number;
  readonly budgetBytes: number;
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly evictions: number;
  readonly bypassed: number;
}

/** @internal A least-recently-used cache bounded by accounted bytes. An entry larger than the budget is not stored. */
export class ByteBudgetCache<K, V> {
  private readonly map = new Map<K, { value: V; cost: number }>();
  private bytes = 0;
  private peak = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private bypassed = 0;
  constructor(readonly budgetBytes: number) {
    if (!(budgetBytes >= 0)) throw new RangeError('A cache budget is non-negative.');
  }
  get size(): number {
    return this.map.size;
  }
  get(key: K): V | undefined {
    const entry = this.map.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }
  add(key: K, value: V, cost: number): boolean {
    const existing = this.map.get(key);
    if (existing) {
      this.map.delete(key);
      this.bytes -= existing.cost;
    }
    if (cost > this.budgetBytes) {
      this.bypassed++;
      return false;
    }
    for (const [k, v] of this.map) {
      if (this.bytes + cost <= this.budgetBytes) break;
      this.map.delete(k);
      this.bytes -= v.cost;
      this.evictions++;
    }
    this.map.set(key, { value, cost });
    this.bytes += cost;
    if (this.bytes > this.peak) this.peak = this.bytes;
    return true;
  }
  clear(): void {
    this.map.clear();
    this.bytes = 0;
  }
  get statistics(): CacheStatistics {
    return { bytes: this.bytes, peakBytes: this.peak, budgetBytes: this.budgetBytes, entries: this.map.size, hits: this.hits, misses: this.misses, evictions: this.evictions, bypassed: this.bypassed };
  }
}

/** Byte budgets of one {@link CharacterResources}. */
export interface ResourceBudget {
  /** Decoded indexed images kept (one byte per pixel). Default 64 MiB. */
  readonly imageCacheBytes?: number;
  /** Composed RGBA frames kept. Default 16 MiB. */
  readonly frameCacheBytes?: number;
}

/** Resource counters (a snapshot). */
export interface ResourceStatistics {
  readonly images: CacheStatistics;
  readonly frames: CacheStatistics;
  readonly imageDecodes: number;
  readonly compositions: number;
  readonly mouthCompositions: number;
  readonly animationChecks: number;
  readonly generation: number;
}

/**
 * Bounded resources of one character source: decoded indexed images and composed RGBA frames are produced on demand and kept in
 * byte-bounded LRU caches. Nothing is decoded or composed when it is created. Identical layer sets (in any animation) share one composed
 * frame. {@link invalidate} drops everything deterministically; {@link dispose} releases the caches for good.
 */
export class CharacterResources {
  private readonly images: ByteBudgetCache<number, IndexedImage>;
  private readonly frames: ByteBudgetCache<string, RgbaImage>;
  private readonly undecodable = new Set<number>();
  private readonly checks = new Map<number, AcsFormatError | null>();
  private generation = 1;
  private decodes = 0;
  private compositions = 0;
  private mouthCompositions = 0;
  private animationChecks = 0;
  private disposed = false;

  constructor(readonly source: CharacterSource, budget: ResourceBudget = {}) {
    this.images = new ByteBudgetCache(budget.imageCacheBytes ?? 64 * 1024 * 1024);
    this.frames = new ByteBudgetCache(budget.frameCacheBytes ?? 16 * 1024 * 1024);
  }

  get statistics(): ResourceStatistics {
    return {
      images: this.images.statistics, frames: this.frames.statistics, imageDecodes: this.decodes, compositions: this.compositions,
      mouthCompositions: this.mouthCompositions, animationChecks: this.animationChecks, generation: this.generation,
    };
  }

  /** Drops every cached image, frame and animation check and starts a new generation. */
  invalidate(): void {
    this.generation++;
    this.images.clear();
    this.frames.clear();
    this.undecodable.clear();
    this.checks.clear();
  }

  /** Releases every cached resource. Later calls still work, but nothing is cached any more. */
  dispose(): void {
    this.disposed = true;
    this.invalidate();
  }

  /**
   * Checks that every image named by a frame layer of `animation` can be prepared (Runtime.md §4.2 scope of `resource`): an undecodable
   * image is fine; any other image error, or more than 1,024 layers on a frame, throws. Memoized; decoded images warm the cache.
   */
  checkAnimation(animation: number): void {
    const known = this.checks.get(animation);
    if (known !== undefined) {
      if (known) throw known;
      return;
    }
    const generation = this.generation;
    let error: AcsFormatError | null = null;
    try {
      const a = this.source.character.animations[animation];
      if (!a) throw new AcsFormatError('animation-index', 'Missing animation.');
      const seen = new Set<number>();
      let composedAny = false;
      for (const frame of a.frames) {
        if (frame.layers.length > MAX_LAYERS_PER_FRAME) throw new AcsFormatError('layer-limit', 'Too many frame layers.');
        if (frame.layers.length === 0 && composedAny) continue;
        for (const layer of frame.layers) {
          if (seen.has(layer.image)) continue;
          seen.add(layer.image);
          this.image(layer.image);
        }
        composedAny = true;
      }
    } catch (e) {
      if (!(e instanceof AcsFormatError)) throw e;
      error = e;
    }
    this.animationChecks++;
    if (generation === this.generation && !this.disposed) this.checks.set(animation, error);
    if (error) throw error;
  }

  /** The frame's own layers composed (a frame without layers is a transparent canvas). Throws for layer images that cannot be read. */
  composeFrame(animation: number, frame: number): RgbaImage {
    const f = this.frameOf(animation, frame);
    return this.compose(this.key(f.layers, null), f.layers, null);
  }

  /** The frame with one mouth overlay (the mouth rule's refusals throw). */
  composeMouthFrame(animation: number, frame: number, shape: number): RgbaImage {
    const f = this.frameOf(animation, frame);
    const mouth = selectMouth(f.layers.length, f.mouths, shape);
    return this.compose(this.key(f.layers, mouth), f.layers, mouth);
  }

  /** The content key of a frame (layer images and offsets, plus the overlay); equal keys compose to equal pixels. */
  frameKey(animation: number, frame: number, shape: number | null = null): string {
    const f = this.frameOf(animation, frame);
    return this.key(f.layers, shape === null ? null : selectMouth(f.layers.length, f.mouths, shape));
  }

  private frameOf(animation: number, frame: number) {
    const a = this.source.character.animations[animation];
    const f = a?.frames[frame];
    if (!f) throw new AcsFormatError('frame-index', 'Missing frame.');
    return f;
  }

  private key(layers: readonly { image: number; x: number; y: number }[], mouth: MouthRecord | null): string {
    let key = '';
    for (const l of layers) key += `${l.image},${l.x},${l.y};`;
    if (mouth) key += `|${mouth.image & 0xffff},${mouth.x},${mouth.y},${mouth.replace === 1 ? 1 : 0}`;
    return key;
  }

  private compose(key: string, layers: readonly { image: number; x: number; y: number }[], mouth: MouthRecord | null): RgbaImage {
    const hit = this.frames.get(key);
    if (hit) return hit;
    const generation = this.generation;
    const c = this.source.character;
    const indexed: (IndexedLayer | null)[] = layers.map((l) => {
      const image = this.image(l.image);
      return image ? { image, x: l.x, y: l.y } : null;
    });
    let bitmap: RgbaImage;
    if (!mouth) {
      bitmap = composeFrame(c.width, c.height, indexed, c.palette, c.transparentIndex);
      this.compositions++;
    } else {
      const image = this.image(mouth.image & 0xffff);
      bitmap = composeMouthFrame(c.width, c.height, indexed, image ? { image, x: mouth.x, y: mouth.y } : null, mouth.replace === 1, c.palette, c.transparentIndex);
      this.mouthCompositions++;
    }
    if (generation === this.generation && !this.disposed) this.frames.add(key, bitmap, bitmap.pixels.length);
    return bitmap;
  }

  /** The decoded image, or null when it is undecodable; throws for every other image error. */
  private image(index: number): IndexedImage | null {
    if (this.undecodable.has(index)) return null;
    const cached = this.images.get(index);
    if (cached) return cached;
    let image: IndexedImage;
    try {
      image = this.source.document.readImage(index);
      this.decodes++;
    } catch (e) {
      this.decodes++;
      if (e instanceof AcsFormatError && e.isUndecodableImage) {
        if (!this.disposed) this.undecodable.add(index);
        return null;
      }
      throw e;
    }
    if (!this.disposed) this.images.add(index, image, image.byteLength);
    return image;
  }
}

/** The mouth record a frame draws for `shape`, with the composition path's refusals. @internal */
export function selectMouth(layerCount: number, mouths: readonly MouthRecord[], shape: number): MouthRecord {
  if (!Number.isInteger(shape) || shape < 0 || shape > 6) throw new InvalidArgumentError('Mouth shape is outside 0..6.');
  if (layerCount === 0) throw new NotSupportedError('Mouth preview needs a frame with at least one image layer.');
  const check = checkMouth(mouths, shape, layerCount);
  if (check.tooManyRecords || check.matches !== 1) throw new NotSupportedError('Missing, duplicate or excessive mouth shape records.');
  if (!check.canDraw) throw new NotSupportedError('Mouth record has unsupported flags.');
  return check.record!;
}
