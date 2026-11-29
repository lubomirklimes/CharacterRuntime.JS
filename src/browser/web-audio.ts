import type { AudioOutput } from '../core/audio.js';
import type { WaveAudio } from '../acs/wave.js';

/** The state of a {@link WebAudioEngine}. */
export type WebAudioState = 'unavailable' | 'suspended' | 'running' | 'closed';

/** Options of a {@link WebAudioEngine}. */
export interface WebAudioOptions {
  /** An existing context (not closed by the engine). Default: a context created on first need. */
  readonly context?: AudioContext;
  /** Where voices connect (default: the context's destination). */
  readonly destination?: AudioNode;
  /**
   * Where the engine listens for the first user gesture to resume a suspended context (autoplay policy). Default: `document`; null
   * disables it (call {@link WebAudioEngine.unlock} from a gesture handler instead).
   */
  readonly unlockTarget?: EventTarget | null;
  /** Most decoded clips kept as audio buffers (default 128). */
  readonly maxBuffers?: number;
}

const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;

/**
 * Sound output through the Web Audio API. One engine serves every agent of a page; each agent gets its own effect and speech voices
 * ({@link createOutput}), so several clips sound at once. Playback before the first user gesture is silent: browsers keep the context
 * suspended until the page is activated, and the engine resumes it on the first gesture.
 */
export class WebAudioEngine {
  private context: AudioContext | null;
  private readonly ownsContext: boolean;
  private readonly destination: AudioNode | null;
  private readonly unlockTarget: EventTarget | null;
  private readonly buffers = new Map<WaveAudio, AudioBuffer>(); // insertion order = least recently used first
  private readonly decoding = new Map<WaveAudio, Promise<AudioBuffer | null>>();
  private readonly maxBuffers: number;
  private readonly outputs = new Set<WebAudioOutput>();
  private disposed = false;
  private readonly unlock = () => void this.resume();

  constructor(options: WebAudioOptions = {}) {
    this.context = options.context ?? null;
    this.ownsContext = !options.context;
    this.destination = options.destination ?? null;
    this.maxBuffers = options.maxBuffers ?? 128;
    this.unlockTarget = options.unlockTarget === undefined ? (typeof document !== 'undefined' ? document : null) : options.unlockTarget;
    for (const type of UNLOCK_EVENTS) this.unlockTarget?.addEventListener(type, this.unlock, { capture: true, passive: true });
  }

  /** True when the platform has the Web Audio API. */
  static get supported(): boolean {
    return typeof globalThis.AudioContext === 'function';
  }

  get state(): WebAudioState {
    if (this.disposed) return 'closed';
    if (!this.context) return WebAudioEngine.supported ? 'suspended' : 'unavailable';
    return this.context.state === 'running' ? 'running' : this.context.state === 'closed' ? 'closed' : 'suspended';
  }

  /** The audio context (created on first call), or null when Web Audio is unavailable. */
  ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (!this.context && WebAudioEngine.supported) this.context = new AudioContext();
    return this.context;
  }

  /** Resumes a suspended context. Browsers allow it only during or after a user gesture. */
  async resume(): Promise<WebAudioState> {
    const context = this.ensureContext();
    if (context && context.state === 'suspended') {
      try {
        await context.resume();
      } catch {
        // Not allowed yet (no user activation): stays suspended.
      }
    }
    if (this.state === 'running') this.removeUnlock();
    return this.state;
  }

  /** A new voice: one clip at a time, independent of other voices. */
  createOutput(): AudioOutput {
    const output = new WebAudioOutput(this);
    this.outputs.add(output);
    return output;
  }

  /** @internal */
  get target(): AudioNode | null {
    return this.destination ?? this.context?.destination ?? null;
  }

  /** @internal The decoded buffer of a clip, decoding it if needed (PCM synchronously, MPEG asynchronously). */
  buffer(clip: WaveAudio): AudioBuffer | Promise<AudioBuffer | null> | null {
    const context = this.ensureContext();
    if (!context) return null;
    const hit = this.buffers.get(clip);
    if (hit) {
      this.buffers.delete(clip);
      this.buffers.set(clip, hit);
      return hit;
    }
    const samples = clip.samples();
    if (samples) {
      const frames = Math.floor(samples.length / clip.channels);
      if (frames === 0) return null;
      const buffer = context.createBuffer(clip.channels, frames, clip.sampleRate);
      for (let c = 0; c < clip.channels; c++) {
        const data = buffer.getChannelData(c);
        for (let i = 0; i < frames; i++) data[i] = samples[i * clip.channels + c]! / 32768;
      }
      this.keep(clip, buffer);
      return buffer;
    }
    const stream = clip.mpegStream;
    if (!stream) return null;
    let pending = this.decoding.get(clip);
    if (!pending) {
      pending = context.decodeAudioData(stream.slice().buffer).then((buffer) => {
        this.decoding.delete(clip);
        if (!this.disposed) this.keep(clip, buffer);
        return buffer;
      }, () => {
        this.decoding.delete(clip);
        return null;
      });
      this.decoding.set(clip, pending);
    }
    return pending;
  }

  private keep(clip: WaveAudio, buffer: AudioBuffer): void {
    this.buffers.set(clip, buffer);
    for (const key of this.buffers.keys()) {
      if (this.buffers.size <= this.maxBuffers) break;
      this.buffers.delete(key);
    }
  }

  /** @internal */
  release(output: WebAudioOutput): void {
    this.outputs.delete(output);
  }

  private removeUnlock(): void {
    for (const type of UNLOCK_EVENTS) this.unlockTarget?.removeEventListener(type, this.unlock, { capture: true });
  }

  /** Stops every voice, removes the gesture listeners, drops cached buffers and closes a context the engine created. */
  dispose(): void {
    if (this.disposed) return;
    for (const output of [...this.outputs]) output.dispose();
    this.disposed = true;
    this.removeUnlock();
    this.buffers.clear();
    this.decoding.clear();
    if (this.ownsContext) void this.context?.close().catch(() => undefined);
    this.context = null;
  }
}

/** One Web Audio voice. */
class WebAudioOutput implements AudioOutput {
  private node: AudioBufferSourceNode | null = null;
  private generation = 0;
  constructor(private readonly engine: WebAudioEngine) {}

  play(clip: WaveAudio, offsetMs: number): void {
    this.stop();
    const generation = this.generation;
    const requested = this.engine.ensureContext()?.currentTime ?? 0;
    const buffer = this.engine.buffer(clip);
    if (!buffer) return;
    if (buffer instanceof Promise) {
      // MPEG Layer-3 is decoded by the platform: start when it is ready, at the offset the elapsed time gives.
      void buffer.then((decoded) => {
        if (!decoded || generation !== this.generation) return;
        const context = this.engine.ensureContext();
        this.start(decoded, offsetMs / 1000 + Math.max(0, (context?.currentTime ?? requested) - requested));
      });
      return;
    }
    this.start(buffer, offsetMs / 1000);
  }

  private start(buffer: AudioBuffer, offsetSeconds: number): void {
    const context = this.engine.ensureContext(), target = this.engine.target;
    if (!context || !target || offsetSeconds >= buffer.duration) return;
    const node = context.createBufferSource();
    node.buffer = buffer;
    node.connect(target);
    node.onended = () => {
      if (this.node === node) this.node = null;
      node.disconnect();
    };
    node.start(0, Math.max(0, offsetSeconds));
    this.node = node;
  }

  stop(): void {
    this.generation++;
    const node = this.node;
    this.node = null;
    if (!node) return;
    try {
      node.stop();
    } catch {
      // Already stopped.
    }
    node.disconnect();
  }

  dispose(): void {
    this.stop();
    this.engine.release(this);
  }
}
