// The non-animation parts of runtime requests, driven by the scheduler at logical times (Runtime.md §10–§16).
import type { WaveAudio } from '../acs/wave.js';
import type { BalloonKind, Point } from './balloon.js';
import type { CharacterAgent } from './agent.js';
import { buildLipSync, MouthTimeline, type LipSyncSource } from './lipsync.js';
import type { AgentRequest } from './request.js';
import type { RequestActivity, RequestEndReason, RequestPlan, RequestStatus, IdleSource } from './scheduler.js';
import type { EncodedAudio, SpeechAudio, SpeechContent, SpeechProvider, SpeechVoice } from './speech.js';
import { pacedSpeech, type PacingOptions } from './text.js';

/** @internal Show/Hide: Showing/Hiding while the state animation plays, then Visible/Hidden. */
export class VisibilityActivity implements RequestActivity {
  private began = false;
  private animated = false;
  private beganAt = 0;
  private fastRest: string | null = null;
  note: string | null = null;
  constructor(private readonly agent: CharacterAgent, private readonly show: boolean) {}

  /** The state animation, or null (already there, fast, or the state is missing, empty or unusable). */
  choose(fast: boolean): string | null {
    const agent = this.agent, show = this.show;
    const current = agent.visibility;
    if (show ? current === 'visible' : current === 'hidden') return null;
    const stateName = show ? 'Showing' : 'Hiding';
    const state = agent.stateKey(stateName);
    if (state === null) {
      if (!fast) this.note = `No ${stateName} state; ${show ? 'shown' : 'hidden'} without an animation.`;
      return null;
    }
    const usable = agent.usableAnimations(state).filter((n) => this.frameCount(n) > 0);
    const verb = show ? 'shown' : 'hidden';
    if (usable.length === 0) {
      this.note = `${stateName} state has no usable animation; ${verb} without an animation.`;
      return null;
    }
    if (fast) {
      if (show) this.fastRest = usable[0]!;
      return null;
    }
    const chosen = usable.length === 1 ? usable[0]! : usable[agent.scheduler.random.nextInt(usable.length)]!;
    const refusal = agent.checkAnimation(chosen);
    if (refusal !== null) {
      this.note = `${stateName} animation ${chosen} cannot play (${refusal}); ${verb} without an animation.`;
      return null;
    }
    this.animated = true;
    return chosen;
  }
  private frameCount(name: string): number {
    const i = this.agent.scheduler.indexOf(name);
    return i >= 0 ? this.agent.character.animations[i]!.frames.length : 0;
  }
  begin(time: number): void {
    this.began = true;
    this.beganAt = time;
    const agent = this.agent, show = this.show, current = agent.visibility;
    if (show ? current === 'visible' : current === 'hidden') return;
    if (show && !this.animated) {
      if (this.fastRest !== null) agent.scheduler.presentResting(agent.scheduler.indexOf(this.fastRest), time);
      else agent.scheduler.clearPresentation(time);
    }
    agent.setVisibility(time, this.animated ? (show ? 'showing' : 'hiding') : show ? 'visible' : 'hidden');
  }
  poll(): number | null {
    return this.began ? this.beganAt : null;
  }
  nextDue(): number | null {
    return this.began ? this.beganAt : null;
  }
  end(time: number, status: RequestStatus): void {
    if (!this.began) return;
    // Cancelled or failed after it began: a Show leaves the character visible, and a Hide did not happen.
    this.agent.setVisibility(time, status === 'completed' && !this.show ? 'hidden' : 'visible');
  }
}

/** @internal MoveTo: linear movement over a duration from distance and speed (Runtime.md §13.2). */
export class MoveActivity implements RequestActivity {
  private from: Point = { x: 0, y: 0 };
  private start = 0;
  private duration = 0;
  private began = false;
  private ended = false;
  constructor(private readonly agent: CharacterAgent, private readonly target: Point, private readonly speed: number, private readonly maxDurationMs: number) {}

  /** The directional Moving state (character-relative), or null when hidden, instant or missing. */
  choose(time: number): string | null {
    const p = this.agent.positionAt(time);
    const dx = this.target.x - p.x, dy = this.target.y - p.y;
    if (this.agent.visibility === 'hidden' || this.speed <= 0 || (dx === 0 && dy === 0)) return null;
    const direction = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'Left' : 'Right') : dy > 0 ? 'Down' : 'Up';
    const state = this.agent.stateKey('Moving' + direction);
    return state === null ? null : this.agent.chooseState(state);
  }
  begin(time: number): void {
    this.began = true;
    this.start = time;
    this.from = this.agent.positionAt(time);
    const dx = this.target.x - this.from.x, dy = this.target.y - this.from.y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    this.duration = this.agent.visibility === 'hidden' || this.speed <= 0 ? 0 : Math.min(this.maxDurationMs, (distance / this.speed) * 1000);
    this.agent.move = this;
    this.agent.raise({ type: 'move-started', timeMs: time, requestId: this.agent.scheduler.activeRequestId, from: this.from, to: this.target, durationMs: this.duration });
  }
  /** The host moved the character during the movement: continue from there for the remaining time. */
  restart(time: number, at: Point): void {
    if (!this.began || this.ended) return;
    const remaining = Math.max(0, this.start + this.duration - time);
    this.from = at;
    this.start = time;
    this.duration = remaining;
  }
  positionAt(time: number): Point {
    if (!this.began || this.duration <= 0) return this.began ? this.target : this.from;
    const k = Math.min(1, Math.max(0, (time - this.start) / this.duration));
    return { x: this.from.x + (this.target.x - this.from.x) * k, y: this.from.y + (this.target.y - this.from.y) * k };
  }
  poll(now: number): number | null {
    return this.began && this.start + this.duration <= now ? this.start + this.duration : null;
  }
  /** The end of the movement (the only time it emits an event). */
  nextDue(): number | null {
    return this.began && !this.ended ? this.start + this.duration : null;
  }
  shift(delta: number): void {
    this.start += delta;
  }
  end(time: number, status: RequestStatus): void {
    if (!this.began || this.ended) return;
    this.ended = true;
    // A move cancelled while the agent is paused ends where it was paused.
    const at = status === 'completed' ? this.target : this.positionAt(this.agent.frozen(time));
    const id = this.agent.scheduler.activeRequestId;
    this.agent.endMove(this, at);
    this.agent.raise({ type: 'move-ended', timeMs: time, requestId: id, position: at, completed: status === 'completed' });
  }
}

/** @internal Wait: holds the queue until another request (of any agent) is terminal (Runtime.md §4.4). */
export class WaitActivity implements RequestActivity {
  private beganAt = 0;
  constructor(private readonly target: AgentRequest) {}
  begin(time: number): void {
    this.beganAt = time;
  }
  poll(now: number, floor: number): number | null {
    const end = this.target.endedAtMs;
    if (end === null) return null;
    const at = Math.max(Math.max(this.beganAt, end), Math.min(floor, now));
    return at <= now ? at : null;
  }
  /**
   * Known once the target is terminal (the later of its end and this wait's start; the agent raises it to the time it already processed);
   * unknown while the target runs: its own agent's schedule covers that.
   */
  nextDue(): number | null {
    const end = this.target.endedAtMs;
    return end === null ? null : Math.max(this.beganAt, end);
  }
  end(): void {}
  shift(delta: number): void {
    this.beganAt += delta;
  }
}

/**
 * @internal Timed Wait (Runtime.md §4.6): holds the queue for a whole number of milliseconds from the request's start, then completes.
 * It has no animation; a pause moves its end by the paused duration.
 */
export class TimedWaitActivity implements RequestActivity {
  private endAt: number | null = null;
  constructor(private readonly milliseconds: number) {}
  begin(time: number): void {
    this.endAt = time + this.milliseconds;
  }
  poll(now: number): number | null {
    return this.endAt !== null && this.endAt <= now ? this.endAt : null;
  }
  nextDue(): number | null {
    return this.endAt;
  }
  shift(delta: number): void {
    if (this.endAt !== null) this.endAt += delta;
  }
  end(): void {}
}

type Synthesis = { state: 'pending' } | { state: 'done'; value: SpeechAudio } | { state: 'failed'; error: unknown };

/** @internal Speak and Think: speech audio, word timing, lip-sync and the balloon under the runtime clock (Runtime.md §14–§16). */
export class SpeakActivity implements RequestActivity {
  private readonly abort = new AbortController();
  private synthesis: Synthesis | null = null;
  private ready: SpeechAudio | null = null;
  private lipSource: LipSyncSource = 'none';
  private readonly mouth = new MouthTimeline();
  private began = false;
  private started = false;
  private ended = false;
  private speechDone = false;
  private readonly recorded: boolean;
  private beganAt = 0;
  private start = 0;
  private duration = 0;
  private wordIndex = 0;
  private nextCue = 0;
  private cueTimes: number[] = [];
  private cueShapes: (number | null)[] = [];
  private lastMouth: number | null = null;
  /** A `speech-audio` runtime error was raised for this speech's encoded audio (at most one per speech). */
  audioProblemReported = false;

  constructor(private readonly agent: CharacterAgent, private readonly handle: AgentRequest, private readonly text: string, private readonly kind: BalloonKind,
    content: SpeechContent | null, private readonly showBalloon: boolean, private readonly pacing: PacingOptions & { hideDelayMs: number },
    private readonly encoded: EncodedAudio | null = null) {
    this.recorded = content !== null || encoded !== null;
    if (encoded) {
      // Recorded speech from encoded audio: timed by the declared duration only, without word marks or cues (approximate lip-sync). The
      // audio itself is a platform service.
      this.ready = { audio: null, durationMs: encoded.durationMs, words: [], visemes: [], phonemes: [], voice: null, note: `Recorded speech from encoded ${encoded.mediaType} audio (declared duration).` };
    } else if (content) {
      const paced = pacedSpeech(text, pacing);
      const duration = content.durationMs ?? content.audio?.durationMs ?? paced.durationMs;
      this.ready = { audio: content.audio ?? null, durationMs: duration, words: content.words ?? (content.audio ? [] : paced.words), visemes: content.mouth ?? [], phonemes: [], voice: null, note: 'Recorded speech.' };
    } else if (kind === 'thought') this.ready = this.silent('Thought balloon (no speech).');
    if (this.ready) this.progress('ready');
  }

  private progress(p: 'synthesizing' | 'ready' | 'speaking' | 'ended'): void {
    this.handle.setSpeech(p, this.ready ? this.hasAudio : null, this.ready?.durationMs ?? null, this.ready?.note ?? null);
  }
  private get hasAudio(): boolean {
    return !!this.ready?.audio || this.encoded !== null;
  }
  /** The speech duration once it started (the declared duration for encoded audio, capped as every speech). */
  get durationMs(): number {
    return this.duration;
  }
  /** The speech is being presented (started and neither stopped nor finished). */
  get isPresenting(): boolean {
    return this.started && !this.ended && !this.speechDone;
  }
  private silent(reason: string): SpeechAudio {
    const p = pacedSpeech(this.text, this.pacing);
    return { audio: null, durationMs: p.durationMs, words: p.words, visemes: [], phonemes: [], voice: null, note: reason };
  }

  /** Starts synthesis at submission (it overlaps the wait in the queue). Without a provider the speech is paced from the text. */
  startSynthesis(provider: SpeechProvider | null, voice: SpeechVoice | null, ratePercent: number): void {
    if (!provider) {
      this.ready = this.silent(this.agent.speechAudioProblem ?? 'Speech disabled; paced without audio.');
      this.progress('ready');
      return;
    }
    try {
      const result = provider.synthesize({ text: this.text, voice, ratePercent }, this.abort.signal);
      if (isThenable(result)) {
        const pending: Synthesis = { state: 'pending' };
        this.synthesis = pending;
        Promise.resolve(result).then(
          (value) => { if (this.synthesis === pending) this.synthesis = { state: 'done', value }; },
          (error: unknown) => { if (this.synthesis === pending) this.synthesis = { state: 'failed', error }; });
      } else this.synthesis = { state: 'done', value: result };
    } catch (error) {
      this.synthesis = { state: 'failed', error };
    }
    this.progress('synthesizing');
  }

  private tryReady(): boolean {
    if (this.ready) return true;
    const s = this.synthesis;
    if (!s || s.state === 'pending') return false;
    const audio = s.state === 'done' ? s.value : null;
    if (audio && Number.isFinite(audio.durationMs) && audio.durationMs >= 0) this.ready = audio;
    else {
      const why = s.state === 'failed' ? (s.error instanceof Error ? s.error.message : String(s.error)) : 'invalid result';
      this.ready = this.silent(`Speech synthesis failed (${why}); paced without audio.`);
      this.agent.raise({ type: 'runtime-error', timeMs: Math.max(this.beganAt, this.agent.hostNow), source: 'speech', message: this.ready.note ?? '' });
    }
    this.progress('ready');
    return true;
  }

  begin(time: number): void {
    this.began = true;
    this.beganAt = time;
    this.agent.speech = this;
    if (this.tryReady()) this.startSpeech(time);
  }

  private startSpeech(time: number): void {
    this.started = true;
    this.start = time;
    const speech = this.ready!;
    this.duration = Math.min(Math.max(0, speech.durationMs), 600_000);
    const { cues, source } = this.kind === 'thought' ? { cues: [], source: 'none' as const } : buildLipSync(speech, this.text, this.recorded);
    this.mouth.load(cues);
    this.cueTimes = [...new Set(cues.map((c) => c.timeMs))];
    this.cueShapes = this.cueTimes.map((c) => this.mouth.at(c));
    this.lipSource = source;
    const note = speech.note ?? '';
    this.agent.raise({ type: 'speech-started', timeMs: time, requestId: this.handle.id, text: this.text, voice: speech.voice?.name ?? null, lipSync: source, durationMs: this.duration, note });
    if (this.showBalloon && this.agent.visibility !== 'hidden') {
      const style = this.agent.balloonStyle;
      this.agent.balloonController.show(time, this.handle.id, this.kind, this.text, style, this.agent.anchor, !style.autoPace);
    }
    this.progress('speaking');
    if (this.encoded) this.agent.playEncodedSpeech(this, this.encoded, time, time);
    else if (speech.audio) this.agent.playSpeech(speech.audio, time);
    else if (this.kind === 'speech') this.agent.reportNoSpeechAudio(time, this.handle.id, note);
  }

  poll(now: number, floor: number): number | null {
    if (!this.began) return null;
    if (!this.started) {
      if (!this.tryReady()) return null;
      this.startSpeech(Math.min(now, Math.max(this.beganAt, floor)));
    }
    this.tick(now);
    return this.start + this.duration <= now ? this.start + this.duration : null;
  }

  /** Emits word, mouth and balloon progression up to `now`. */
  tick(now: number): void {
    if (!this.started || this.ended || this.speechDone) return;
    const until = Math.min(now, this.start + this.duration);
    const words = this.ready!.words;
    while (this.wordIndex < words.length && this.start + words[this.wordIndex]!.offsetMs <= until) {
      const w = words[this.wordIndex]!;
      const at = this.start + Math.max(0, w.offsetMs);
      this.agent.raise({ type: 'speech-word', timeMs: at, requestId: this.handle.id, word: this.wordIndex, textStart: w.textStart, textLength: w.textLength });
      this.agent.balloonController.reveal(at, this.handle.id, w.textStart + w.textLength);
      this.wordIndex++;
    }
    if (this.kind === 'speech') {
      while (this.nextCue < this.cueTimes.length && this.start + this.cueTimes[this.nextCue]! <= until) {
        const at = this.start + this.cueTimes[this.nextCue++]!;
        const shape = this.shapeAt(at);
        if (shape !== this.lastMouth) {
          this.lastMouth = shape;
          this.agent.raise({ type: 'mouth', timeMs: at, requestId: this.handle.id, shape });
        }
      }
    }
    if (now >= this.start + this.duration) this.finishSpeech(this.start + this.duration, true);
  }

  private finishSpeech(time: number, completed: boolean): void {
    if (this.speechDone) return;
    this.speechDone = true;
    this.progress('ended');
    // Encoded audio is also stopped at a completed end: its decoded length may exceed the declared duration.
    if (this.encoded) this.agent.stopSpeechAudio(this);
    else if (this.ready?.audio && !completed) this.agent.stopSpeechAudio();
    if (this.kind === 'speech' && this.lastMouth !== null) {
      this.lastMouth = null;
      this.agent.raise({ type: 'mouth', timeMs: time, requestId: this.handle.id, shape: null });
    }
    this.agent.raise({ type: 'speech-ended', timeMs: time, requestId: this.handle.id, completed });
    this.agent.balloonController.finish(time, this.handle.id, completed, this.pacing.hideDelayMs);
  }

  mouthAt(now: number): number | null {
    return this.started && !this.ended && !this.speechDone && this.kind === 'speech' && now >= this.start && now < this.start + this.duration ? this.shapeAt(now) : null;
  }
  /**
   * The shape of the last cue whose logical time (start + offset) is not after `time`. Cue times are compared as logical times, exactly as
   * `tick` and `nextDue` reach them; subtracting the start again could round below the offset (Runtime.md §15.3).
   */
  private shapeAt(time: number): number | null {
    let lo = 0, hi = this.cueTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.start + this.cueTimes[mid]! <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo === 0 ? null : this.cueShapes[lo - 1]!;
  }
  /** The presented speech. */
  state(now: number): { requestId: number; text: string; startedAtMs: number; durationMs: number; voice: string | null; lipSync: LipSyncSource; mouth: number | null; hasAudio: boolean } {
    return { requestId: this.handle.id, text: this.text, startedAtMs: this.start, durationMs: this.duration, voice: this.ready?.voice?.name ?? null, lipSync: this.lipSource, mouth: this.mouthAt(now), hasAudio: this.hasAudio };
  }
  pause(): void {
    if (this.started && !this.ended && !this.speechDone) this.agent.stopSpeechAudio(this.encoded ? this : null);
  }
  resume(time: number): void {
    if (!this.started || this.ended || this.speechDone || time - this.start >= this.duration) return;
    const audio: WaveAudio | null | undefined = this.ready?.audio;
    if (this.encoded) this.agent.playEncodedSpeech(this, this.encoded, this.start, time);
    else if (audio) this.agent.playSpeech(audio, this.start);
  }
  /**
   * The next word, mouth change or end of the speech; for a speech waiting for its synthesis, its start once the provider has finished
   * (unknown before: the provider is outside logical time). Read-only.
   */
  nextDue(): number | null {
    if (!this.began || this.ended) return null;
    if (!this.started) return this.ready !== null || (this.synthesis !== null && this.synthesis.state !== 'pending') ? this.beganAt : null;
    if (this.speechDone) return null;
    let due = this.start + this.duration;
    const words = this.ready!.words;
    if (this.wordIndex < words.length) due = Math.min(due, this.start + words[this.wordIndex]!.offsetMs);
    if (this.kind === 'speech') {
      // The first cue that changes the shape, as `tick` evaluates it.
      for (let j = this.nextCue; j < this.cueTimes.length && this.start + this.cueTimes[j]! < due; j++) {
        const at = this.start + this.cueTimes[j]!;
        if (this.shapeAt(at) !== this.lastMouth) {
          due = at;
          break;
        }
      }
    }
    return due;
  }
  shift(delta: number): void {
    this.beganAt += delta;
    if (this.started) this.start += delta;
  }
  end(time: number, status: RequestStatus, _reason: RequestEndReason): void {
    if (this.ended) return;
    this.abort.abort();
    const completed = status === 'completed';
    if (this.started && completed) this.tick(time);
    if (this.started) this.finishSpeech(time, completed);
    this.ended = true;
    if (this.agent.speech === this) this.agent.speech = null;
  }
}

function isThenable(value: unknown): value is PromiseLike<SpeechAudio> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/** Idle scheduling settings (Runtime.md §12). */
export interface IdleOptions {
  readonly enabled?: boolean;
  /** Quiet time after the last request before the first idle animation (default 4,000 ms). */
  readonly firstDelayMs?: number;
  /** Quiet time between the end of one idle animation and the next (default 4,000 ms). */
  readonly intervalMs?: number;
  /** Idle animations at levels 1 and 2 before the next level (default 10). */
  readonly playsBeforeNextLevel?: number;
}

const IDLE_STATES = ['IdlingLevel1', 'IdlingLevel2', 'IdlingLevel3'];

/** @internal Idle scheduling: IdlingLevel1 → 2 → 3, level 3 persists. */
export class IdleBehavior implements IdleSource {
  private levelIndex = -1;
  private plays = 0;
  private lastWasIdle = false;
  private lastActivity = 0;
  enabled: boolean;
  firstDelayMs: number;
  intervalMs: number;
  playsBeforeNextLevel: number;
  constructor(private readonly agent: CharacterAgent, options: IdleOptions) {
    this.enabled = options.enabled ?? true;
    this.firstDelayMs = options.firstDelayMs ?? 4000;
    this.intervalMs = options.intervalMs ?? 4000;
    this.playsBeforeNextLevel = options.playsBeforeNextLevel ?? 10;
    if (!(Number.isFinite(this.firstDelayMs) && this.firstDelayMs >= 0 && Number.isFinite(this.intervalMs) && this.intervalMs >= 0 && this.playsBeforeNextLevel >= 1))
      throw new RangeError('Invalid idle options.');
  }
  /** 1–3, or 0 when the character has no usable idle state. */
  get level(): number {
    const i = this.first();
    return this.levelIndex >= 0 ? this.levelIndex + 1 : i >= 0 ? i + 1 : 0;
  }
  private first(): number {
    for (let i = 0; i < IDLE_STATES.length; i++) if (this.usable(i)) return i;
    return -1;
  }
  private usable(i: number): boolean {
    const key = this.agent.stateKey(IDLE_STATES[i]!);
    return key !== null && this.agent.usableAnimations(key).length > 0;
  }
  setEnabled(value: boolean, time: number): void {
    if (this.enabled === value) return;
    this.enabled = value;
    this.activity(time);
  }
  next(idleSince: number, now: number): { due: number; plan: RequestPlan } | null {
    if (!this.enabled || this.agent.visibility !== 'visible') return null;
    if (this.levelIndex < 0) this.levelIndex = this.first();
    if (this.levelIndex < 0) return null;
    const due = this.dueAfter(idleSince);
    if (due > now) return null;
    const key = this.agent.stateKey(IDLE_STATES[this.levelIndex]!)!;
    const handle = this.agent.createHandle('idle', key, null);
    return {
      due,
      plan: { kind: 'idle', name: key, stateName: key, tag: handle, interruptible: true, chooseAnimation: () => this.agent.chooseState(key), activity: new IdleCounter(this) },
    };
  }
  /** The due time `next` uses, without its side effects. */
  due(idleSince: number): number | null {
    return this.enabled && this.agent.visibility === 'visible' && (this.levelIndex >= 0 || this.first() >= 0) ? this.dueAfter(idleSince) : null;
  }
  private dueAfter(idleSince: number): number {
    return Math.max(idleSince, this.lastActivity) + (this.lastWasIdle ? this.intervalMs : this.firstDelayMs);
  }
  activity(time: number): void {
    this.lastActivity = Math.max(this.lastActivity, time);
    this.lastWasIdle = false;
    this.plays = 0;
    const first = this.first();
    if (this.levelIndex !== first && first >= 0 && this.levelIndex >= 0) {
      this.levelIndex = first;
      this.agent.raise({ type: 'idle-level', timeMs: time, level: first + 1 });
    } else this.levelIndex = first;
  }
  /** @internal */
  played(time: number): void {
    this.lastWasIdle = true;
    if (++this.plays < this.playsBeforeNextLevel) return;
    for (let next = this.levelIndex + 1; next < IDLE_STATES.length; next++) {
      if (this.usable(next)) {
        this.levelIndex = next;
        this.plays = 0;
        this.agent.raise({ type: 'idle-level', timeMs: time, level: next + 1 });
        return;
      }
    }
    this.plays = 0;
  }
}

class IdleCounter implements RequestActivity {
  private began: number | null = null;
  constructor(private readonly idle: IdleBehavior) {}
  begin(time: number): void {
    this.began = time;
  }
  poll(): number | null {
    return this.began;
  }
  nextDue(): number | null {
    return this.began;
  }
  end(time: number, status: RequestStatus): void {
    if (status === 'completed') this.idle.played(time);
  }
}
