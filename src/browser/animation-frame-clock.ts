import type { Clock } from '../core/clock.js';

/**
 * The browser clock adapter: monotonic time from `performance.now()` (milliseconds since the clock was created) and presentation
 * callbacks on `requestAnimationFrame`. Logical time follows real time, not the display refresh: when frames are throttled (a background
 * tab) the next frame catches up. The animation-frame loop runs only while at least one frame listener is registered.
 */
export class AnimationFrameClock implements Clock {
  private readonly origin = performance.now();
  private last = 0;
  private readonly listeners = new Set<(nowMs: number) => void>();
  private request: number | null = null;
  private readonly frame = () => {
    this.request = null;
    const now = this.nowMs;
    for (const listener of [...this.listeners]) listener(now);
    if (this.listeners.size > 0) this.request = requestAnimationFrame(this.frame);
  };

  get nowMs(): number {
    const t = performance.now() - this.origin;
    if (t > this.last) this.last = t;
    return this.last;
  }

  /** True while the animation-frame loop runs. */
  get running(): boolean {
    return this.request !== null;
  }

  /** Calls `listener` once per animation frame with the clock time. Returns the unsubscribe function. */
  onFrame(listener: (nowMs: number) => void): () => void {
    this.listeners.add(listener);
    if (this.request === null) this.request = requestAnimationFrame(this.frame);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.request !== null) {
        cancelAnimationFrame(this.request);
        this.request = null;
      }
    };
  }
}
