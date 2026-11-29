import type { CharacterAgent } from '../core/agent.js';

/** Options of a {@link CanvasRenderer}. */
export interface CanvasRendererOptions {
  /** Device pixels per CSS pixel (default `devicePixelRatio`). */
  readonly pixelRatio?: number;
  /** Smooth scaling (default false: characters are pixel art and scale with nearest-neighbour sampling). */
  readonly smoothing?: boolean;
  /** Bytes of prepared frame bitmaps kept (default 32 MiB). */
  readonly frameCacheBytes?: number;
}

type Surface = HTMLCanvasElement | OffscreenCanvas;

function createSurface(width: number, height: number): Surface {
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Draws an agent's presented frame into a canvas with the Canvas 2D API. The canvas shows the character at its scale (CSS pixels) with a
 * backing store of `pixelRatio` device pixels per CSS pixel, preserving transparency. Composed frames are prepared once per pixel content
 * and kept in a bounded cache; the canvas is redrawn only when the frame, scale, size or pixel ratio changes. Position is the host's
 * concern (the canvas is moved, not redrawn).
 */
export class CanvasRenderer {
  private readonly context: CanvasRenderingContext2D;
  private readonly cache = new Map<string, Surface>(); // insertion order = least recently used first
  private cacheBytes = 0;
  private readonly cacheBudget: number;
  private shown: string | null = null;
  private disposed = false;
  private redraws = 0;
  private uploads = 0;
  /** The last presentation problem (a frame that cannot be composed), or null. */
  problem: string | null = null;

  constructor(readonly agent: CharacterAgent, readonly canvas: HTMLCanvasElement, private readonly options: CanvasRendererOptions = {}) {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is not available.');
    this.context = context;
    this.cacheBudget = options.frameCacheBytes ?? 32 * 1024 * 1024;
  }

  /** Canvas redraws and frame uploads so far (diagnostics: unchanged frames are neither redrawn nor uploaded). */
  get statistics(): { redraws: number; uploads: number; cachedFrames: number; cachedBytes: number } {
    return { redraws: this.redraws, uploads: this.uploads, cachedFrames: this.cache.size, cachedBytes: this.cacheBytes };
  }

  private get pixelRatio(): number {
    return this.options.pixelRatio ?? (typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1);
  }

  /** Brings the canvas up to date. Returns true when it was redrawn. */
  render(): boolean {
    if (this.disposed) return false;
    const frame = this.agent.currentFrame;
    const ratio = this.pixelRatio;
    const cssWidth = frame.width * frame.scale, cssHeight = frame.height * frame.scale;
    const width = Math.max(1, Math.round(cssWidth * ratio)), height = Math.max(1, Math.round(cssHeight * ratio));
    const content = frame.hasImage ? this.agent.resources.frameKey(frame.animation, frame.frame, frame.mouth) : '';
    const key = `${content}#${width}x${height}`;
    if (key === this.shown) return false;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${cssHeight}px`;
    const ctx = this.context;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    this.shown = key;
    this.redraws++;
    if (!frame.hasImage) {
      this.problem = null;
      return true;
    }
    let surface: Surface;
    try {
      surface = this.surface(content);
      this.problem = null;
    } catch (e) {
      this.problem = (e as Error).message;
      return true;
    }
    ctx.imageSmoothingEnabled = this.options.smoothing ?? false;
    ctx.drawImage(surface, 0, 0, width, height);
    return true;
  }

  /** The prepared bitmap of the current frame (composed through the agent's bounded resources). */
  private surface(content: string): Surface {
    const hit = this.cache.get(content);
    if (hit) {
      this.cache.delete(content);
      this.cache.set(content, hit);
      return hit;
    }
    const bitmap = this.agent.composeFrame();
    if (!bitmap) throw new Error('Nothing to compose.');
    const surface = createSurface(bitmap.width, bitmap.height);
    const ctx = surface.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (!ctx) throw new Error('Canvas 2D is not available.');
    ctx.putImageData(new ImageData(new Uint8ClampedArray(bitmap.pixels), bitmap.width, bitmap.height), 0, 0);
    this.uploads++;
    const cost = bitmap.width * bitmap.height * 4;
    if (cost <= this.cacheBudget) {
      this.cache.set(content, surface);
      this.cacheBytes += cost;
      for (const [k, s] of this.cache) {
        if (this.cacheBytes <= this.cacheBudget) break;
        this.cache.delete(k);
        this.cacheBytes -= s.width * s.height * 4;
      }
    }
    return surface;
  }

  /** True when the pixel at (x, y) in CSS pixels of the canvas is opaque in the presented frame. */
  hitTest(x: number, y: number): boolean {
    const frame = this.agent.currentFrame;
    if (!frame.hasImage) return false;
    const px = Math.floor(x / frame.scale), py = Math.floor(y / frame.scale);
    if (px < 0 || py < 0 || px >= frame.width || py >= frame.height) return false;
    try {
      const bitmap = this.agent.composeFrame();
      return !!bitmap && bitmap.pixels[(py * bitmap.width + px) * 4 + 3]! > 0;
    } catch {
      return false;
    }
  }

  /** Forgets the presented state so that the next {@link render} redraws. */
  invalidate(): void {
    this.shown = null;
  }

  /** Releases the prepared bitmaps and clears the canvas. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cache.clear();
    this.cacheBytes = 0;
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
