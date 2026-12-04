import type { EncodedAudioOutput } from '../core/audio.js';
import type { EncodedAudio } from '../core/speech.js';
import type { WaveAudio } from '../acs/wave.js';

/** The state of a {@link WebAudioEngine}. */
export type WebAudioState = 'unavailable' | 'suspended' | 'running' | 'closed';

/** Options of a {@link WebAudioEngine}. */
export interface WebAudioOptions {
  /**
   * An existing context (not closed by the engine). Default: an `AudioContext` created on first need. An `OfflineAudioContext` renders
   * the voices into a buffer (tests, export): the engine then never resumes it, and its `suspend(time)` points pause it.
   */
  readonly context?: BaseAudioContext;
  /** Where voices connect (default: the context's destination). */
  readonly destination?: AudioNode;
  /**
   * Where the engine listens for the first user gesture to resume a suspended context (autoplay policy). Default: `document`; null
   * disables it (call {@link WebAudioEngine.unlock} from a gesture handler instead).
   */
  readonly unlockTarget?: EventTarget | null;
  /** Most decoded clips and encoded speech audio kept as audio buffers (default 128). */
  readonly maxBuffers?: number;
  /** Most bytes of decoded audio buffers kept (32-bit samples × channels; default 64 MiB). A larger buffer is used but not kept. */
  readonly maxBufferBytes?: number;
  /**
   * Milliseconds of the host's logical clock (default `performance.now()`, the time base of the browser clocks). Encoded speech audio
   * that waits for decoding or for a suspended context starts further into the audio by the time that passed meanwhile.
   */
  readonly now?: () => number;
}

/** One voice of a {@link WebAudioEngine}: plays decoded clips and encoded speech audio (Runtime.md §16.5), one at a time. */
export interface WebAudioVoice extends EncodedAudioOutput {
  /** What happened to the latest clip or encoded audio (diagnostics; the wording is not stable). */
  readonly status: string;
  /**
   * Resolves once no start of this voice waits for decoding or for the context to run (at once when none does). A start waiting for a
   * suspended context to run resolves when it runs or when the voice is stopped.
   */
  settled(): Promise<void>;
}

const UNLOCK_EVENTS = ['pointerdown', 'keydown', 'touchend'] as const;

/** A decoded buffer, a pending decode, or the reason the audio cannot be decoded. */
type EncodedBuffer = AudioBuffer | Promise<AudioBuffer | string> | string;

function isOffline(context: BaseAudioContext): boolean {
  return typeof OfflineAudioContext === 'function' && context instanceof OfflineAudioContext;
}

function errorText(e: unknown): string {
  if (e instanceof Error || (typeof DOMException === 'function' && e instanceof DOMException))
    return e.message ? `${e.name}: ${e.message}` : e.name;
  return String(e);
}

/** False when the page is known not to have been activated by the user yet (autoplay blocks a suspended context until then). */
function pageActivated(): boolean {
  const activation = (globalThis.navigator as { userActivation?: { hasBeenActive?: boolean } } | undefined)?.userActivation;
  return activation?.hasBeenActive !== false;
}

/**
 * Sound output through the Web Audio API. One engine serves every agent of a page; each agent gets its own effect and speech voices
 * ({@link createOutput}), so several clips sound at once. Playback before the first user gesture is silent: browsers keep the context
 * suspended until the page is activated, and the engine resumes it on the first gesture.
 */
export class WebAudioEngine {
  private context: BaseAudioContext | null;
  private readonly ownsContext: boolean;
  private readonly destination: AudioNode | null;
  private readonly unlockTarget: EventTarget | null;
  private readonly buffers = new Map<WaveAudio | EncodedAudio, AudioBuffer>(); // insertion order = least recently used first
  private bufferBytes = 0;
  private readonly decoding = new Map<WaveAudio, Promise<AudioBuffer | null>>();
  private readonly decodingEncoded = new Map<EncodedAudio, Promise<AudioBuffer | string>>();
  private readonly undecodable = new WeakMap<EncodedAudio, string>();
  private readonly maxBuffers: number;
  private readonly maxBufferBytes: number;
  private readonly outputs = new Set<WebAudioOutput>();
  private disposed = false;
  private readonly unlock = () => void this.resume();
  /** @internal */
  readonly now: () => number;

  constructor(options: WebAudioOptions = {}) {
    this.context = options.context ?? null;
    this.ownsContext = !options.context;
    this.destination = options.destination ?? null;
    this.maxBuffers = options.maxBuffers ?? 128;
    this.maxBufferBytes = options.maxBufferBytes ?? 64 * 1024 * 1024;
    this.now = options.now ?? (() => performance.now());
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
  ensureContext(): BaseAudioContext | null {
    if (this.disposed) return null;
    if (!this.context && WebAudioEngine.supported) this.context = new AudioContext();
    return this.context;
  }

  /** Resumes a suspended context. Browsers allow it only during or after a user gesture. An offline context is never resumed here. */
  async resume(): Promise<WebAudioState> {
    const context = this.ensureContext();
    if (context && context.state === 'suspended' && !isOffline(context) && 'resume' in context) {
      try {
        await (context as AudioContext).resume();
      } catch {
        // Not allowed yet (no user activation): stays suspended.
      }
    }
    if (this.state === 'running') this.removeUnlock();
    return this.state;
  }

  /** A new voice: one clip at a time, independent of other voices. */
  createOutput(): WebAudioVoice {
    const output = new WebAudioOutput(this);
    this.outputs.add(output);
    return output;
  }

  /** @internal */
  get target(): AudioNode | null {
    return this.destination ?? this.context?.destination ?? null;
  }

  /** @internal */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** @internal The decoded buffer of a clip, decoding it if needed (PCM synchronously, MPEG asynchronously). */
  buffer(clip: WaveAudio): AudioBuffer | Promise<AudioBuffer | null> | null {
    const context = this.ensureContext();
    if (!context) return null;
    const hit = this.cached(clip);
    if (hit) return hit;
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

  /**
   * @internal The decoded buffer of encoded speech audio, decoding it with the browser's decoder (`decodeAudioData`, asynchronous; one
   * decode per audio at a time). A failure is a message, remembered for the audio.
   */
  encodedBuffer(audio: EncodedAudio): EncodedBuffer {
    const context = this.ensureContext();
    if (!context) return 'Web Audio is unavailable';
    const hit = this.cached(audio);
    if (hit) return hit;
    const known = this.undecodable.get(audio);
    if (known !== undefined) return known;
    let pending = this.decodingEncoded.get(audio);
    if (!pending) {
      const failed = (e: unknown): string => {
        const message = `the browser could not decode the ${audio.mediaType} audio (${errorText(e)})`;
        this.decodingEncoded.delete(audio);
        if (!this.disposed) this.undecodable.set(audio, message);
        return message;
      };
      try {
        pending = context.decodeAudioData(audio.toArrayBuffer()).then((buffer) => {
          this.decodingEncoded.delete(audio);
          if (!this.disposed) this.keep(audio, buffer);
          return buffer;
        }, failed);
      } catch (e) {
        return failed(e); // older engines throw synchronously for some inputs
      }
      this.decodingEncoded.set(audio, pending);
    }
    return pending;
  }

  private cached(key: WaveAudio | EncodedAudio): AudioBuffer | null {
    const hit = this.buffers.get(key);
    if (!hit) return null;
    this.buffers.delete(key);
    this.buffers.set(key, hit);
    return hit;
  }

  private keep(key: WaveAudio | EncodedAudio, buffer: AudioBuffer): void {
    const bytes = buffer.length * buffer.numberOfChannels * 4;
    if (bytes > this.maxBufferBytes) return;
    const old = this.buffers.get(key);
    if (old) this.bufferBytes -= old.length * old.numberOfChannels * 4;
    this.buffers.delete(key);
    this.buffers.set(key, buffer);
    this.bufferBytes += bytes;
    for (const [k, b] of this.buffers) {
      if (this.buffers.size <= this.maxBuffers && this.bufferBytes <= this.maxBufferBytes) break;
      this.buffers.delete(k);
      this.bufferBytes -= b.length * b.numberOfChannels * 4;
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
    this.bufferBytes = 0;
    this.decoding.clear();
    this.decodingEncoded.clear();
    if (this.ownsContext) void (this.context as AudioContext | null)?.close().catch(() => undefined);
    this.context = null;
  }
}

/**
 * One Web Audio voice. Every start is tied to a generation: `stop()` (and every new start) begins a new one, so a decode, a context
 * resume or an `ended` event of an earlier start never sounds or reports anything.
 */
class WebAudioOutput implements WebAudioVoice {
  private node: AudioBufferSourceNode | null = null;
  private generation = 0;
  private disposed = false;
  private statusValue = 'No sound yet.';
  private pending: Promise<void> | null = null;
  /** Ends a wait for a suspended context to run (stop). */
  private cancelWait: (() => void) | null = null;
  /** Removes the context listeners of the encoded audio playing now. */
  private unwatch: (() => void) | null = null;
  constructor(private readonly engine: WebAudioEngine) {}

  get status(): string {
    return this.statusValue;
  }

  settled(): Promise<void> {
    return this.pending ?? Promise.resolve();
  }

  play(clip: WaveAudio, offsetMs: number): void {
    this.stop();
    const generation = this.generation;
    const requested = this.engine.ensureContext()?.currentTime ?? 0;
    const buffer = this.engine.buffer(clip);
    if (!buffer) return;
    if (buffer instanceof Promise) {
      // MPEG Layer-3 is decoded by the platform: start when it is ready, at the offset the elapsed time gives.
      const chain = buffer.then((decoded) => {
        if (!decoded || generation !== this.generation) return;
        const context = this.engine.ensureContext();
        this.start(decoded, offsetMs / 1000 + Math.max(0, (context?.currentTime ?? requested) - requested));
      });
      const settled = chain.then(() => {
        if (this.pending === settled) this.pending = null;
      }, () => {
        if (this.pending === settled) this.pending = null;
      });
      this.pending = settled;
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

  /**
   * Encoded speech audio (Runtime.md §16.5): decoded by the browser (`decodeAudioData`, cached per {@link EncodedAudio}) and started
   * `offsetMs` into it. A start that waits for decoding, or for a suspended context to run, starts further in by the time that passed
   * meanwhile ({@link WebAudioOptions.now}); one that would start after the declared duration is skipped. Playback ends at the declared
   * duration (scheduled on the audio clock; the runtime also stops the voice there): decoded audio that is shorter ends silently
   * earlier, longer audio is cut. Every condition that keeps the voice silent — Web Audio unavailable or closed, autoplay blocking, a
   * decoder error, a refused start, the context closing during playback — is reported once through `problem`; a superseded or stopped
   * start reports nothing.
   */
  playEncoded(audio: EncodedAudio, offsetMs: number, problem: (message: string) => void): void {
    this.stop();
    const generation = this.generation;
    let reported = false;
    const fail = (message: string): void => {
      if (reported || generation !== this.generation) return;
      reported = true;
      this.stopNode();
      this.statusValue = 'Encoded speech audio not played: ' + message;
      try {
        problem(message);
      } catch {
        // The runtime's callback does not throw; a host callback that does must not break the voice.
      }
    };
    if (!Number.isFinite(offsetMs) || offsetMs < 0) offsetMs = 0;
    if (this.disposed || this.engine.isDisposed) return fail('the Web Audio output was disposed');
    const context = this.engine.ensureContext();
    if (!context) return fail('Web Audio is unavailable');
    if (context.state === 'closed') return fail('the audio context is closed');
    if (context.state === 'suspended' && !isOffline(context) && !pageActivated())
      return fail('audio is waiting for a user gesture (browser autoplay policy)');
    const buffer = this.engine.encodedBuffer(audio);
    if (typeof buffer === 'string') return fail(buffer);
    if (buffer instanceof AudioBuffer && this.isRunnable(context)) {
      this.startEncoded(audio, buffer, offsetMs, generation, fail);
      return;
    }
    const requested = this.engine.now();
    this.statusValue = buffer instanceof AudioBuffer ? 'Encoded speech audio waits for the audio context to run.' : 'Encoded speech audio waits for decoding.';
    const chain = (async () => {
      const decoded = await buffer;
      if (generation !== this.generation) return;
      if (typeof decoded === 'string') return fail(decoded);
      if (!this.isRunnable(context) && !(await this.waitRunning(context))) {
        if (generation === this.generation) fail(context.state === 'closed' ? 'the audio context was closed' : 'the audio context did not run');
        return;
      }
      if (generation !== this.generation) return;
      const offset = offsetMs + Math.max(0, this.engine.now() - requested);
      if (offset >= audio.durationMs) {
        this.statusValue = `Encoded speech audio skipped: ready ${Math.round(offset)} ms into it, after its declared end.`;
        return;
      }
      this.startEncoded(audio, decoded, offset, generation, fail);
    })();
    const settled = chain.then(() => {
      if (this.pending === settled) this.pending = null;
    }, () => {
      if (this.pending === settled) this.pending = null;
    });
    this.pending = settled;
  }

  /** A context a voice can start on now: running, or offline (it renders whatever is scheduled). */
  private isRunnable(context: BaseAudioContext): boolean {
    return context.state === 'running' || (isOffline(context) && context.state !== 'closed');
  }

  /** Resolves true when the context runs, false when it closes or the voice is stopped first. */
  private waitRunning(context: BaseAudioContext): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const changed = () => {
        if (context.state === 'running') done(true);
        else if (context.state === 'closed') done(false);
      };
      const done = (running: boolean) => {
        context.removeEventListener('statechange', changed);
        if (this.cancelWait === cancel) this.cancelWait = null;
        resolve(running);
      };
      const cancel = () => done(false);
      context.addEventListener('statechange', changed);
      this.cancelWait = cancel;
      this.statusValue = 'Encoded speech audio waits for the audio context to run.';
      void this.engine.resume();
    });
  }

  private startEncoded(audio: EncodedAudio, buffer: AudioBuffer, offsetMs: number, generation: number, fail: (message: string) => void): void {
    const context = this.engine.ensureContext(), target = this.engine.target;
    if (!context || !target) return fail('Web Audio is unavailable');
    const offset = offsetMs / 1000;
    if (offset >= buffer.duration) {
      this.statusValue = `Encoded speech audio ended: offset ${Math.round(offsetMs)} ms is past the end of the decoded audio.`;
      return;
    }
    let node: AudioBufferSourceNode;
    try {
      node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(target);
      const at = context.currentTime;
      node.start(at, offset);
      node.stop(at + (audio.durationMs - offsetMs) / 1000);
    } catch (e) {
      return fail('Web Audio refused the start: ' + errorText(e));
    }
    node.onended = () => {
      if (this.node === node) {
        this.node = null;
        this.unwatch?.();
        this.unwatch = null;
      }
      node.disconnect();
    };
    this.node = node;
    // The context closing (or a device error) while the audio plays leaves the speech silent from there: reported once.
    const changed = () => {
      if (context.state === 'closed' && this.node === node && generation === this.generation) fail('the audio context was closed during playback');
    };
    const error = () => {
      if (this.node === node && generation === this.generation) fail('the audio output failed during playback');
    };
    context.addEventListener('statechange', changed);
    context.addEventListener('error', error);
    this.unwatch = () => {
      context.removeEventListener('statechange', changed);
      context.removeEventListener('error', error);
    };
    this.statusValue = `Playing encoded ${audio.mediaType} from ${Math.round(offsetMs)} ms (declared ${audio.durationMs} ms, decoded ${Math.round(buffer.duration * 1000)} ms).`;
  }

  private stopNode(): void {
    this.unwatch?.();
    this.unwatch = null;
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

  stop(): void {
    this.generation++;
    this.cancelWait?.();
    this.stopNode();
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
    this.engine.release(this);
  }
}
