import { InvalidArgumentError } from '../acs/errors.js';
import type { AgentEvent } from '../core/events.js';
import type { SpeechAudio, SpeechProvider, SpeechSynthesisRequest, SpeechVoice } from '../core/speech.js';
import { pacedSpeech, textLength, textWords, type PacingOptions } from '../core/text.js';

/** How a {@link WebSpeechProvider} times speech for the runtime. */
export type WebSpeechTiming = 'paced' | 'measured';

/** Options of a {@link WebSpeechProvider}. */
export interface WebSpeechOptions {
  /** The synthesis interface (default `globalThis.speechSynthesis`). */
  readonly synthesis?: SpeechSynthesis | null;
  /** Reading-time pacing (default: the runtime defaults). */
  readonly pacing?: PacingOptions;
  /**
   * `paced` always uses the runtime's reading-time pacing; `measured` (default) uses the speaking rate measured from earlier utterances
   * of the same voice once one has been measured.
   */
  readonly timing?: WebSpeechTiming;
  /** Utterance pitch 0–2 (default 1). */
  readonly pitch?: number;
  /** Utterance volume 0–1 (default 1). */
  readonly volume?: number;
}

/** Counters of a {@link WebSpeechProvider}. */
export interface WebSpeechStatistics {
  readonly voices: number;
  /** Speeches prepared by `synthesize` (timing returned to the runtime). */
  readonly prepared: number;
  /**
   * Utterances submitted to `speechSynthesis.speak()`. Submission does not mean speech was produced: the browser may report an error
   * (for example without a usable voice or audio output), or never start it. An empty voice list does not prevent submission, because
   * browsers may still speak with a platform default voice.
   */
  readonly submitted: number;
  /** Utterances the browser reported as started (its `start` event). */
  readonly started: number;
  /** Utterances the browser reported as finished (its `end` event). Neither event proves audible output. */
  readonly ended: number;
  /** Speeches cancelled by the runtime (stop, interrupt, pause, removal) or by other code calling `cancel()`. */
  readonly cancelled: number;
  /** Speeches whose runtime speech was over before the browser was free to speak them. */
  readonly skipped: number;
  /** Utterances the browser reported as failed (its `error` event other than a cancellation). */
  readonly errors: number;
  readonly boundaries: number;
  /** Speeches waiting for the browser. */
  readonly queued: number;
  readonly status: string;
}

/** What happened to the browser speech of one runtime speech (reported to its owner). */
export interface WebSpeechOutcome {
  readonly agentId: number;
  readonly requestId: number;
  readonly outcome: 'started' | 'ended' | 'cancelled' | 'skipped' | 'error';
  /** The browser's error code for `error`. */
  readonly error?: string;
}

interface Prepared {
  readonly request: SpeechSynthesisRequest;
  readonly elements: number;
}

/** One runtime speech owned by an agent and its request. */
interface Entry {
  readonly agentId: number;
  readonly requestId: number;
  readonly prepared: Prepared;
  utterance: SpeechSynthesisUtterance | null;
  startedAt: number | null;
}

const DEFAULT_PACING: PacingOptions = { characterMs: 45, wordMs: 120, minimumMs: 1200 };
const MAX_PREPARED = 64;
const MAX_QUEUED = 32;
const MEASUREMENTS = 5;

/**
 * The browser's speech synthesis (Web Speech API) as a speech provider (Runtime.md §16.4), shared by every character of a page.
 *
 * The browser speaks directly and cannot render audio data, so synthesis returns speech without audio, timed by the reading-time pacing
 * or by a rate measured from earlier utterances of the voice, and with no visemes or phonemes: lip-sync is the runtime's labelled
 * approximation. Word boundaries arrive only while the browser speaks, after the runtime fixed the speech timeline; they are counted and
 * used for measurement only. The runtime's request lifecycle never depends on the browser.
 *
 * Ownership: pass every advance's events to {@link process} (the browser host does). Each speech that starts in the runtime becomes an
 * entry owned by its agent and request. The page has one synthesis queue and `speechSynthesis.cancel()` empties all of it, so the provider
 * hands the browser one utterance at a time and keeps the others in its own queue: browser speech of several characters is serialized,
 * never simultaneous. Cancelling a speech removes only its own entry; `cancel()` is called only while the browser speaks the entry being
 * cancelled (it then also cancels utterances that other code on the page queued directly). A speech that is over in the runtime before
 * the browser is free is skipped instead of being spoken late. Callbacks of an utterance that is no longer current are ignored.
 */
export class WebSpeechProvider implements SpeechProvider {
  readonly name = 'Web Speech API';
  private readonly synthesis: SpeechSynthesis | null;
  private readonly pacing: PacingOptions;
  private readonly timing: WebSpeechTiming;
  private pitchValue = 1;
  private volumeValue = 1;
  private readonly prepared = new Map<string, Prepared>();
  private readonly measured = new Map<string, number[]>();
  private readonly voiceListeners = new Set<() => void>();
  private readonly outcomeListeners = new Set<(outcome: WebSpeechOutcome) => void>();
  private readonly queue: Entry[] = [];
  private active: Entry | null = null;
  private voices: SpeechVoice[] = [];
  private native = new Map<string, SpeechSynthesisVoice>();
  private next = 0;
  private pumpScheduled = false;
  private counters = { prepared: 0, submitted: 0, started: 0, ended: 0, cancelled: 0, skipped: 0, errors: 0, boundaries: 0 };
  private statusText: string;
  private disposed = false;
  private readonly onVoices = () => {
    this.refreshVoices();
    for (const listener of [...this.voiceListeners]) listener();
  };

  constructor(options: WebSpeechOptions = {}) {
    this.synthesis = options.synthesis !== undefined ? options.synthesis : typeof speechSynthesis !== 'undefined' ? speechSynthesis : null;
    this.pacing = options.pacing ?? DEFAULT_PACING;
    this.timing = options.timing ?? 'measured';
    this.pitchValue = options.pitch ?? 1;
    this.volumeValue = options.volume ?? 1;
    this.statusText = this.synthesis ? 'Browser speech ready.' : 'This browser has no speech synthesis; speech is paced without audio.';
    this.synthesis?.addEventListener('voiceschanged', this.onVoices);
    this.refreshVoices();
  }

  /** Utterance pitch 0–2 for speech the browser starts from now on. */
  get pitch(): number {
    return this.pitchValue;
  }
  set pitch(value: number) {
    this.pitchValue = inRange(value, 0, 2, 'pitch');
  }
  /** Utterance volume 0–1 for speech the browser starts from now on. */
  get volume(): number {
    return this.volumeValue;
  }
  set volume(value: number) {
    this.volumeValue = inRange(value, 0, 1, 'volume');
  }

  /** True when the browser has speech synthesis and the provider is not disposed. */
  get available(): boolean {
    return this.synthesis !== null && !this.disposed;
  }
  get statistics(): WebSpeechStatistics {
    return { voices: this.voices.length, ...this.counters, queued: this.queue.length, status: this.statusText };
  }

  /** Calls `listener` when the browser's voice list changes (browsers load voices asynchronously). Returns the unsubscribe function. */
  onVoicesChanged(listener: () => void): () => void {
    this.voiceListeners.add(listener);
    return () => this.voiceListeners.delete(listener);
  }

  /** Calls `listener` with what happens to the browser speech of each runtime speech. Returns the unsubscribe function. */
  onUtterance(listener: (outcome: WebSpeechOutcome) => void): () => void {
    this.outcomeListeners.add(listener);
    return () => this.outcomeListeners.delete(listener);
  }

  /** Reads the voice list again (the default voice first). */
  refreshVoices(): readonly SpeechVoice[] {
    const list = this.synthesis?.getVoices() ?? [];
    const ordered = [...list.filter((v) => v.default), ...list.filter((v) => !v.default)];
    this.native = new Map(ordered.map((v) => [v.voiceURI, v]));
    this.voices = ordered.map((v) => ({ id: v.voiceURI, name: v.name, language: v.lang, gender: 'unknown', provider: this.name }));
    return this.voices;
  }

  getVoices(): readonly SpeechVoice[] {
    return this.voices;
  }

  /** Returns the speech's timing at once (no audio). The browser speaks later, when the runtime starts the speech. */
  synthesize(request: SpeechSynthesisRequest): SpeechAudio {
    if (!this.available) throw new Error('This browser has no speech synthesis.');
    const id = ++this.next;
    const elements = Math.max(1, textLength(request.text));
    const { durationMs, words, how } = this.time(request, elements);
    const note = `Browser speech #${id}: the browser speaks directly (no audio data); ${how}.`;
    this.prepared.set(note, { request, elements });
    this.counters.prepared++;
    for (const key of this.prepared.keys()) {
      if (this.prepared.size <= MAX_PREPARED) break;
      this.prepared.delete(key);
    }
    return { audio: null, durationMs, words, visemes: [], phonemes: [], voice: request.voice, note };
  }

  private time(request: SpeechSynthesisRequest, elements: number) {
    const samples = this.measured.get(request.voice?.id ?? '');
    if (this.timing === 'measured' && samples && samples.length > 0) {
      const perElement = (samples.reduce((a, b) => a + b, 0) / samples.length) * (100 / clampRate(request.ratePercent));
      const words = textWords(request.text).map((w) => ({ offsetMs: textLength(request.text.substring(0, w.start)) * perElement, textStart: w.start, textLength: w.length }));
      return { durationMs: Math.max(perElement, elements * perElement), words, how: `timing measured from ${samples.length} earlier utterance(s) of this voice` };
    }
    const paced = pacedSpeech(request.text, this.pacing);
    return { durationMs: paced.durationMs, words: paced.words, how: 'timing paced by the reading-time rule' };
  }

  /** Starts, queues and cancels browser speech from the runtime's events (call with every advance's events, in order). */
  process(events: readonly AgentEvent[]): void {
    for (const e of events) {
      if (e.type === 'speech-started') this.enqueue(e.agentId, e.requestId, e.note);
      else if (e.type === 'speech-ended') this.endSpeech(e.agentId, e.requestId, e.completed);
      else if (e.type === 'paused') this.cancelAgent(e.agentId); // the browser cannot resume where the runtime resumes
    }
  }

  /** Cancels the browser speech (active or queued) of one agent, for example when it is removed. Other agents' speech continues. */
  cancelAgent(agentId: number): void {
    this.cancelWhere((e) => e.agentId === agentId);
  }

  private enqueue(agentId: number, requestId: number, note: string): void {
    const prepared = this.prepared.get(note);
    if (!prepared || !this.available) return;
    this.prepared.delete(note);
    this.queue.push({ agentId, requestId, prepared, utterance: null, startedAt: null });
    while (this.queue.length > MAX_QUEUED) this.finish(this.queue.shift()!, 'skipped');
    this.pump();
  }

  private endSpeech(agentId: number, requestId: number, completed: boolean): void {
    const owned = (e: Entry) => e.agentId === agentId && e.requestId === requestId;
    if (!completed) {
      this.cancelWhere(owned);
      return;
    }
    // The runtime speech is over: a speech the browser has not started yet is not spoken late; a speaking one finishes.
    const index = this.queue.findIndex(owned);
    if (index >= 0) this.finish(this.queue.splice(index, 1)[0]!, 'skipped');
  }

  private cancelWhere(match: (entry: Entry) => boolean): void {
    for (let i = this.queue.length - 1; i >= 0; i--) if (match(this.queue[i]!)) this.finish(this.queue.splice(i, 1)[0]!, 'cancelled');
    const active = this.active;
    if (active && match(active)) {
      this.active = null;
      this.detach(active);
      // The browser speaks only this provider's current utterance, so the global cancel stops exactly the owned speech.
      this.synthesis?.cancel();
      this.finish(active, 'cancelled');
      this.schedulePump();
    }
  }

  /** Hands the next queued speech to the browser when it is free. */
  private pump(): void {
    if (this.active || this.disposed || !this.synthesis) return;
    const entry = this.queue.shift();
    if (!entry) return;
    const { request, elements } = entry.prepared;
    const utterance = new SpeechSynthesisUtterance(request.text);
    const voice = request.voice ? this.native.get(request.voice.id) : undefined;
    if (voice) {
      utterance.voice = voice;
      utterance.lang = voice.lang;
    }
    utterance.rate = Math.min(10, Math.max(0.1, request.ratePercent / 100));
    utterance.pitch = this.pitch;
    utterance.volume = this.volume;
    utterance.onstart = () => {
      if (this.active !== entry) return;
      entry.startedAt = performance.now();
      this.counters.started++;
      this.report(entry, 'started');
    };
    utterance.onboundary = () => {
      if (this.active === entry) this.counters.boundaries++;
    };
    utterance.onend = () => {
      if (this.active !== entry) return;
      if (entry.startedAt !== null) this.measure(request, elements, performance.now() - entry.startedAt);
      this.complete(entry, 'ended');
    };
    utterance.onerror = (event) => {
      if (this.active !== entry) return;
      // An `interrupted` or `canceled` error of the current utterance comes from outside this provider (another script cancelled).
      if (event.error === 'interrupted' || event.error === 'canceled') this.complete(entry, 'cancelled');
      else {
        this.statusText = `Browser speech error: ${event.error}.`;
        this.complete(entry, 'error', event.error);
      }
    };
    entry.utterance = utterance;
    this.active = entry;
    this.counters.submitted++;
    this.synthesis.speak(utterance);
  }

  private complete(entry: Entry, outcome: 'ended' | 'cancelled' | 'error', error?: string): void {
    this.active = null;
    this.detach(entry);
    this.finish(entry, outcome, error);
    this.pump();
  }

  private finish(entry: Entry, outcome: 'ended' | 'cancelled' | 'skipped' | 'error', error?: string): void {
    if (outcome === 'ended') this.counters.ended++;
    else if (outcome === 'cancelled') this.counters.cancelled++;
    else if (outcome === 'skipped') this.counters.skipped++;
    else this.counters.errors++;
    this.report(entry, outcome, error);
  }

  private report(entry: Entry, outcome: WebSpeechOutcome['outcome'], error?: string): void {
    const value: WebSpeechOutcome = error === undefined ? { agentId: entry.agentId, requestId: entry.requestId, outcome }
      : { agentId: entry.agentId, requestId: entry.requestId, outcome, error };
    for (const listener of [...this.outcomeListeners]) listener(value);
  }

  /** Releases an utterance's handlers, so late callbacks reach nothing and the entry can be collected. */
  private detach(entry: Entry): void {
    const u = entry.utterance;
    if (u) u.onstart = u.onboundary = u.onend = u.onerror = null;
    entry.utterance = null;
  }

  /** After `cancel()`, browsers deliver the cancelled utterance's events asynchronously; the next one is spoken after them. */
  private schedulePump(): void {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    setTimeout(() => {
      this.pumpScheduled = false;
      this.pump();
    }, 0);
  }

  private measure(request: SpeechSynthesisRequest, elements: number, ms: number): void {
    const key = request.voice?.id ?? '';
    const list = this.measured.get(key) ?? [];
    list.push((ms / elements) * (clampRate(request.ratePercent) / 100));
    if (list.length > MEASUREMENTS) list.shift();
    this.measured.set(key, list);
  }

  /** Cancels this provider's browser speech, drops queued speech and removes the provider's listeners. */
  dispose(): void {
    if (this.disposed) return;
    for (const entry of this.queue.splice(0)) this.finish(entry, 'cancelled');
    const active = this.active;
    this.active = null;
    if (active) {
      this.detach(active);
      this.synthesis?.cancel();
      this.finish(active, 'cancelled');
    }
    this.disposed = true;
    this.synthesis?.removeEventListener('voiceschanged', this.onVoices);
    this.voiceListeners.clear();
    this.outcomeListeners.clear();
    this.prepared.clear();
  }
}

function inRange(value: number, min: number, max: number, what: string): number {
  if (!Number.isFinite(value) || value < min || value > max) throw new InvalidArgumentError(`The ${what} must be between ${min} and ${max}.`);
  return value;
}

function clampRate(ratePercent: number): number {
  return Math.min(1000, Math.max(10, ratePercent));
}
