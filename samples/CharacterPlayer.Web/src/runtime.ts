import {
  AnimationFrameClock, BrowserCharacterHost, ManualClock, type BrowserHostOptions,
} from '@lubomirklimes/character-runtime/browser';
import { ScriptHost, type ScriptAdvanceResult } from '@lubomirklimes/character-runtime/script';

/**
 * The player's runtime objects and their one frame loop: a {@link BrowserCharacterHost} on a {@link ManualClock} (it starts no animation
 * frames of its own) and one {@link ScriptHost} over its agent host and that clock. The script host is the only thing that ever moves the
 * clock, with or without a script, so manual commands, sequences and scripts share one logical time.
 *
 * Per animation frame: a separate {@link AnimationFrameClock} measures the real elapsed time Δ; unless a script instance is suspended by
 * the debugger the logical target grows by Δ; `scripts.advance(target)` runs with a bounded work budget (a target the budget did not reach
 * is kept and the next frame continues); the runtime events it returned go to browser speech and the frame listeners; then `host.tick()`
 * runs at the unchanged time: it delivers work already due (manual commands made between frames), presents every character once and
 * notifies the host's event listeners.
 */
export class PlayerRuntime {
  /**
   * Work units (about one per statement, CharacterScript.md §17) one frame's `scripts.advance` may run; the SDK default is 1,000,000.
   * Measured on V8 with CPU-bound scripts (a numeric loop and heavy string building), 5,000 units take about 0.6 ms and 3.5 ms per frame
   * (95th percentile); 10,000 units let string-heavy frames reach 14 ms, too long beside rendering at 60 Hz. Ordinary scripts use a few
   * dozen units per frame; a long computation continues exactly where it stopped in the next frame, while logical time waits for it.
   */
  static readonly FRAME_ADVANCE_BUDGET = 5_000;

  readonly clock = new ManualClock();
  readonly host: BrowserCharacterHost;
  readonly scripts: ScriptHost;
  /** The real-time source only (frame timestamps → elapsed time); it is not the host's clock. */
  readonly realTime = new AnimationFrameClock();
  private readonly frameListeners = new Set<(result: ScriptAdvanceResult) => void>();
  private stopFrames: (() => void) | null = null;
  private lastFrame: number | null = null;
  private targetMs: number;
  private disposed = false;
  /** Advances that stopped at the budget before the target. */
  partialAdvances = 0;
  lastAdvanceMs = 0;
  maxAdvanceMs = 0;

  constructor(stage: HTMLElement, options: Omit<BrowserHostOptions, 'clock' | 'autoStart'> = {}) {
    this.host = new BrowserCharacterHost(stage, { ...options, clock: this.clock, autoStart: false });
    this.scripts = new ScriptHost(this.host.host, this.clock);
    this.scripts.setAdvanceBudget(PlayerRuntime.FRAME_ADVANCE_BUDGET);
    this.targetMs = this.scripts.processedTime;
  }

  /** The logical time the frames asked for (≥ the processed time; larger while the budget catches up). */
  get target(): number {
    return this.targetMs;
  }

  /** The processed logical time T. */
  get nowMs(): number {
    return this.clock.nowMs;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Starts the animation frames that drive {@link frame}. */
  start(): void {
    if (this.disposed || this.stopFrames) return;
    this.lastFrame = null;
    this.stopFrames = this.realTime.onFrame((now) => {
      const elapsed = this.lastFrame === null ? 0 : now - this.lastFrame;
      this.lastFrame = now;
      this.frame(elapsed);
    });
  }

  /** Stops the animation frames (logical time stops with them). */
  stop(): void {
    this.stopFrames?.();
    this.stopFrames = null;
  }

  /** Subscribes to the result of every frame's advance (after browser speech saw its runtime events). Returns the unsubscribe function. */
  onFrame(listener: (result: ScriptAdvanceResult) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /**
   * One frame of `elapsedMs` real time: the script host advances (the only clock movement), its runtime events reach browser speech and
   * the frame listeners, then the host ticks at the unchanged time. Null after disposal (a stale frame).
   */
  frame(elapsedMs: number): ScriptAdvanceResult | null {
    if (this.disposed) return null;
    const scripts = this.scripts;
    if (!scripts.isSuspended && Number.isFinite(elapsedMs) && elapsedMs > 0) this.targetMs += elapsedMs;
    this.targetMs = Math.max(this.targetMs, scripts.processedTime);
    const started = performance.now();
    let result: ScriptAdvanceResult;
    try {
      result = scripts.advance(this.targetMs);
    } finally {
      this.lastAdvanceMs = performance.now() - started;
      this.maxAdvanceMs = Math.max(this.maxAdvanceMs, this.lastAdvanceMs);
    }
    if (this.disposed) return result;
    if (!result.reachedTarget && !scripts.isSuspended) this.partialAdvances++;
    if (result.runtimeEvents.length > 0) this.host.speech?.process(result.runtimeEvents);
    for (const listener of [...this.frameListeners]) listener(result);
    this.host.tick();
    return result;
  }

  /** Stops the frames and disposes the script host (its instances end), then the host. Further frames are ignored. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
    this.frameListeners.clear();
    try {
      this.scripts.dispose();
    } finally {
      this.host.dispose();
    }
  }
}
