import { DisposedError, InvalidArgumentError, CharacterRuntimeError } from '../acs/errors.js';
import type { RgbaImage } from '../acs/image.js';
import type { Character } from '../acs/model.js';
import { CharacterStyle } from '../acs/model.js';
import { checkMouth } from '../acs/mouth.js';
import type { WaveAudio } from '../acs/wave.js';
import { IdleBehavior, MoveActivity, SpeakActivity, TimedWaitActivity, VisibilityActivity, WaitActivity, type IdleOptions } from './activities.js';
import { AgentAudio, isEncodedAudioOutput, NULL_OUTPUT, type AudioLimits, type AudioOutput } from './audio.js';
import { BalloonController, balloonStyleFor, type BalloonKind, type BalloonState, type BalloonStyle, type Point } from './balloon.js';
import { SystemClock, type Clock } from './clock.js';
import type { AgentEvent, AgentVisibility, AnimationCause, PendingEvent } from './events.js';
import type { LipSyncSource } from './lipsync.js';
import { AgentRandom, type RandomSource } from './random.js';
import { AgentRequest } from './request.js';
import { CharacterResources, type ResourceBudget } from './resources.js';
import {
  AnimationScheduler, ALL_REQUEST_KINDS, RequestFailureCode, STOP_ALL_DEFAULT_KINDS, type PlaybackAnimation, type RequestKind, type RequestPlan,
  type RequestRecord, type TraceRecord,
} from './scheduler.js';
import type { CharacterSource } from './source.js';
import { EncodedAudio, selectVoice, type SpeechContent, type SpeechProvider, type SpeechVoiceDecision } from './speech.js';
import { foldCase } from '../acs/binary.js';

/** Balloon pacing and dismissal settings (Runtime.md §14). */
export interface BalloonOptions {
  /** Reading time per text element without speech timing (default 45 ms). */
  readonly characterMs?: number;
  /** Additional reading time per word (default 120 ms). */
  readonly wordMs?: number;
  /** Shortest paced duration of one Speak/Think without audio (default 1,200 ms). */
  readonly minimumMs?: number;
  /** How long an auto-hiding balloon stays after its request completed (default 1,500 ms). */
  readonly hideDelayMs?: number;
  /** Longest accepted text in UTF-16 code units (default 4,096). */
  readonly maxTextLength?: number;
}

/** Session settings of a {@link CharacterAgent}. Nothing here is written into the character file. */
export interface AgentOptions {
  /** The time source (default: a new {@link SystemClock}; agents of a host use the host's clock). */
  readonly clock?: Clock;
  /** Seed of the agent's random generator (ignored when `random` is set). Default 0. */
  readonly seed?: number | bigint;
  readonly random?: RandomSource;
  /** Creates the sound-effect output. Default: effects are timed but not heard. */
  readonly audio?: () => AudioOutput;
  /** Creates the speech output (a second voice). Default: `audio`. */
  readonly speechAudio?: () => AudioOutput;
  /** Frame sound effects play and extend requests (default true). */
  readonly soundEffects?: boolean;
  readonly speech?: SpeechProvider | null;
  /** Explicit voice id for this session (default: chosen by the character's TTS language and gender). */
  readonly voiceId?: string | null;
  /** Speak synthesizes audio; unset follows the character's Style TTS bit. */
  readonly speechEnabled?: boolean | null;
  /** Speaking rate in percent (default 100). */
  readonly speechRatePercent?: number;
  /** Idle scheduling: `true`/`false`, or options (default enabled). */
  readonly idle?: boolean | IdleOptions;
  readonly balloon?: BalloonOptions;
  /** Word balloons on or off for the session (default: the character's Style balloon bit). */
  readonly balloonEnabled?: boolean;
  /** Movement speed in logical units per second (default 400) and the longest move (default 60,000 ms). */
  readonly movement?: { readonly speed?: number; readonly maxDurationMs?: number };
  /** Initial visibility (default hidden). */
  readonly visibility?: 'hidden' | 'visible';
  readonly position?: Point;
  /** Logical units per character pixel (default 1). */
  readonly scale?: number;
  /** Explicitly shared resources of the same source, or the budget of the agent's own resources. */
  readonly resources?: CharacterResources | ResourceBudget;
  readonly audioLimits?: AudioLimits;
  /** Display name (default: the character's name). */
  readonly name?: string;
}

/** Per-call Speak settings. */
export interface SpeakOptions {
  /** Show the word balloon for this call (default: the session setting). */
  readonly balloon?: boolean;
  readonly interrupt?: boolean;
}

/** What a host presents for an agent now (Runtime.md §7). */
export interface PresentedFrame {
  /** Animation index of the presented frame, or −1 when nothing is presented. */
  readonly animation: number;
  readonly frame: number;
  /** The mouth overlay to apply (speech lip-sync), or null. */
  readonly mouth: number | null;
  /** The presented frame has no image layers: nothing is drawn. */
  readonly blank: boolean;
  /** False while hidden: nothing is drawn. */
  readonly visible: boolean;
  /** Top-left corner in logical surface units. */
  readonly position: Point;
  readonly scale: number;
  readonly width: number;
  readonly height: number;
  /** True when there is something to draw. */
  readonly hasImage: boolean;
}

/** The speech an agent presents now. */
export interface SpeechState {
  readonly requestId: number;
  readonly text: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly voice: string | null;
  readonly lipSync: LipSyncSource;
  readonly mouth: number | null;
  readonly hasAudio: boolean;
}

/** The kinds `stopAll` accepts. */
export type StopKinds = readonly RequestKind[] | 'all';

let nextAgentId = 0;

function playbackAnimations(character: Character): PlaybackAnimation[] {
  if (character.animations.some((a) => a.trailingBytes.length > 0)) throw new CharacterRuntimeError('not-supported', 'Request playback refuses uninterpreted animation tails.');
  return character.animations.map((a) => ({
    name: a.name, returnType: a.returnType, returnName: a.returnName,
    frames: a.frames.map((f) => ({ durationMs: f.durationTicks * 10, exitFrame: f.exitFrame, branches: f.branches, hasImages: f.layers.length > 0 })),
  }));
}

/**
 * One running character (Runtime.md): the request queue, random stream, visibility, position, scale, idle, speech, lip-sync, word balloon
 * and typed events. It has no timers or threads: a host calls {@link advance} from its render loop and presents {@link currentFrame}.
 */
export class CharacterAgent {
  /** The longest timed wait ({@link wait} with a duration), in milliseconds (Runtime.md §4.6). */
  static readonly maxWaitMs = 600_000;
  readonly id: number;
  readonly name: string;
  readonly clock: Clock;
  readonly resources: CharacterResources;
  /** @internal */
  readonly scheduler: AnimationScheduler;
  /** @internal */
  readonly balloonController: BalloonController;
  /** @internal */
  move: MoveActivity | null = null;
  /** @internal */
  speech: SpeakActivity | null = null;
  private readonly ownsResources: boolean;
  private readonly audio: AgentAudio;
  private readonly idle: IdleBehavior;
  private readonly pending: { event: AgentEvent; position: number }[] = [];
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly pacing: { characterMs: number; wordMs: number; minimumMs: number; hideDelayMs: number };
  private readonly maxTextLength: number;
  private readonly movementSpeed: number;
  private readonly maxMoveMs: number;
  private speechRate: number;
  private readonly hasAudioOption: boolean;
  private readonly createSpeechOutput: (() => AudioOutput) | null;
  private speechOutput: AudioOutput | null = null;
  private visibilityValue: AgentVisibility;
  private positionValue: Point;
  private scaleValue: number;
  private now = 0;
  private pausedAt = 0;
  private disposed = false;
  private paused = false;
  private frame: PresentedFrame;
  private provider: SpeechProvider | null;
  private decision: SpeechVoiceDecision | null = null;
  private voice: string | null;
  private speechEnabledValue: boolean | null;
  private balloonEnabledValue: boolean;
  private speechAudioStatusValue = 'No speech audio yet.';
  private animationNames: readonly string[] | null = null;

  constructor(readonly source: CharacterSource, options: AgentOptions = {}) {
    const scale = options.scale ?? 1;
    if (!Number.isFinite(scale) || scale <= 0) throw new InvalidArgumentError('Scale must be positive.');
    this.clock = options.clock ?? new SystemClock();
    const character = source.character;
    this.name = options.name ?? character.names[0]?.name ?? source.name;
    const shared = options.resources instanceof CharacterResources ? options.resources : null;
    if (shared && shared.source !== source) throw new InvalidArgumentError('The resources belong to another source.');
    this.ownsResources = !shared;
    this.resources = shared ?? new CharacterResources(source, options.resources as ResourceBudget | undefined);
    this.audio = new AgentAudio(source, options.audio ?? (() => NULL_OUTPUT), options.soundEffects ?? true, options.audioLimits);
    let animations: PlaybackAnimation[];
    try {
      animations = playbackAnimations(character);
      this.scheduler = new AnimationScheduler(animations, options.random ?? new AgentRandom(options.seed ?? 0), (name) => this.unavailableReason(name));
    } catch (e) {
      if (e instanceof CharacterRuntimeError) throw e;
      throw new InvalidArgumentError((e as Error).message);
    }
    this.id = ++nextAgentId;
    this.scheduler.effectDurationMs = (a, f) => this.audio.effectDuration(a, f);
    this.scheduler.requestChanged = (record) => this.onRequestChanged(record);
    this.scheduler.prepareAnimation = (index) => this.prepareForStart(index);
    this.balloonController = new BalloonController((time, state) => this.raise({ type: 'balloon', timeMs: time, balloon: state }));
    const idle = options.idle;
    this.idle = new IdleBehavior(this, typeof idle === 'object' ? { enabled: true, ...idle } : { enabled: idle ?? true });
    this.scheduler.idle = this.idle;
    this.visibilityValue = options.visibility ?? 'hidden';
    this.positionValue = options.position ?? { x: 0, y: 0 };
    this.scaleValue = scale;
    this.provider = options.speech ?? null;
    this.voice = options.voiceId ?? null;
    this.speechEnabledValue = options.speechEnabled ?? null;
    this.speechRate = options.speechRatePercent ?? 100;
    this.balloonEnabledValue = options.balloonEnabled ?? (character.style & CharacterStyle.balloonOn) !== 0;
    const b = options.balloon ?? {};
    this.pacing = { characterMs: b.characterMs ?? 45, wordMs: b.wordMs ?? 120, minimumMs: b.minimumMs ?? 1200, hideDelayMs: b.hideDelayMs ?? 1500 };
    this.maxTextLength = b.maxTextLength ?? 4096;
    this.movementSpeed = options.movement?.speed ?? 400;
    this.maxMoveMs = options.movement?.maxDurationMs ?? 60_000;
    this.hasAudioOption = !!(options.speechAudio ?? options.audio);
    this.createSpeechOutput = options.speechAudio ?? options.audio ?? null;
    this.now = this.clock.nowMs;
    // Idle counts from the agent's creation, not from time 0 (Runtime.md §12).
    this.scheduler.startIdleReference(this.now);
    this.frame = this.computeFrame();
  }

  /** The character this agent plays. */
  get character(): Character {
    return this.source.character;
  }
  /** Animation names in file order. */
  get animations(): readonly string[] {
    return (this.animationNames ??= this.character.animations.map((a) => a.name));
  }
  /** State names in file order. */
  get states(): readonly string[] {
    return [...this.character.states.keys()];
  }
  get visibility(): AgentVisibility {
    return this.visibilityValue;
  }
  get position(): Point {
    return this.move?.positionAt(this.shown) ?? this.positionValue;
  }
  get scale(): number {
    return this.scaleValue;
  }
  set scale(value: number) {
    if (!Number.isFinite(value) || value <= 0) throw new InvalidArgumentError('Scale must be positive.');
    if (this.scaleValue === value) return;
    this.scaleValue = value;
    this.raise({ type: 'scale', timeMs: this.now, scale: value });
    this.updateFrame();
  }
  get isPaused(): boolean {
    return this.paused;
  }
  get isDisposed(): boolean {
    return this.disposed;
  }
  get balloon(): BalloonState {
    return this.balloonController.state;
  }
  /** What to present now. */
  get currentFrame(): PresentedFrame {
    return this.frame;
  }
  /** The level the next idle animation uses (1–3), or 0 when the character has no idle states. */
  get idleLevel(): number {
    return this.idle.level;
  }
  /** The running request (also idle requests the runtime created). */
  get activeRequest(): AgentRequest | null {
    return (this.scheduler.planOf(this.scheduler.activeRequestId)?.tag as AgentRequest | undefined) ?? null;
  }
  /** Queued requests in start order. */
  get queuedRequests(): readonly AgentRequest[] {
    return this.scheduler.queuedIds.map((id) => this.scheduler.planOf(id)?.tag).filter((t): t is AgentRequest => t instanceof AgentRequest);
  }
  /** The speech presented now, or null. */
  get speechState(): SpeechState | null {
    const state = this.speech?.state(this.shown);
    return state ? (this.paused ? { ...state, mouth: null } : state) : null;
  }
  /** Frame sound effects (session setting). */
  get soundEffects(): boolean {
    return this.audio.enabled;
  }
  set soundEffects(value: boolean) {
    this.audio.enabled = value;
  }
  get idleEnabled(): boolean {
    return this.idle.enabled;
  }
  set idleEnabled(value: boolean) {
    this.idle.setEnabled(value, this.now);
  }
  get balloonEnabled(): boolean {
    return this.balloonEnabledValue;
  }
  set balloonEnabled(value: boolean) {
    this.balloonEnabledValue = value;
  }
  get speechProvider(): SpeechProvider | null {
    return this.provider;
  }
  set speechProvider(value: SpeechProvider | null) {
    this.provider = value;
    this.decision = null;
  }
  get voiceId(): string | null {
    return this.voice;
  }
  set voiceId(value: string | null) {
    this.voice = value;
    this.decision = null;
  }
  /** Speak synthesizes audio (null follows the character's Style TTS bit). */
  get speechEnabled(): boolean | null {
    return this.speechEnabledValue;
  }
  set speechEnabled(value: boolean | null) {
    this.speechEnabledValue = value;
  }
  /** Speaking rate in percent for speech synthesized from now on (100 = the voice's normal rate). */
  get speechRatePercent(): number {
    return this.speechRate;
  }
  set speechRatePercent(value: number) {
    this.speechRate = checkRate(value);
  }
  /** The voice Speak uses now, and why. */
  get voiceDecision(): SpeechVoiceDecision {
    return this.decide();
  }
  /** What happened to the latest speech audio (diagnostic). */
  get speechAudioStatus(): string {
    return this.speechAudioStatusValue;
  }
  /** The latest sound-effect status (diagnostic). */
  get soundEffectStatus(): string {
    return this.audio.status;
  }

  /** Subscribes to every event (raised in time order inside {@link advance}). Returns the unsubscribe function. */
  on(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- requests

  /** Plays an animation by name (ignoring case). */
  play(animation: string, options: { interrupt?: boolean } = {}): AgentRequest {
    requireString(animation, 'animation');
    return this.submit('play', animation, () => ({ kind: 'play', name: animation, animation, refusal: this.checkAnimation(animation), refusalCode: RequestFailureCode.resource }), !!options.interrupt);
  }

  /** Plays one animation of a state, chosen when the request starts. State requests are interruptible. */
  playState(state: string, options: { interrupt?: boolean } = {}): AgentRequest {
    requireString(state, 'state');
    const key = this.stateKey(state);
    return this.submit('state', state, () => ({
      kind: 'state', name: state, stateName: key ?? state, interruptible: true,
      refusal: key === null ? 'Unknown state: ' + state : this.usableAnimations(key).length === 0 ? `State ${key} has no usable animation.` : null,
      refusalCode: key === null ? RequestFailureCode.unknownState : RequestFailureCode.stateUnusable,
      chooseAnimation: () => this.chooseState(key!),
    }), !!options.interrupt);
  }

  /** Shows the character: the Showing state animation (unless `fast` or missing), then visible. */
  show(options: { fast?: boolean } = {}): AgentRequest {
    return this.submitVisibility(true, !!options.fast);
  }

  /** Hides the character: the Hiding state animation (unless `fast` or missing), then hidden. */
  hide(options: { fast?: boolean } = {}): AgentRequest {
    return this.submitVisibility(false, !!options.fast);
  }

  private submitVisibility(show: boolean, fast: boolean): AgentRequest {
    const activity = new VisibilityActivity(this, show);
    const name = show ? 'Show' : 'Hide';
    return this.submit(show ? 'show' : 'hide', name, () => ({ kind: show ? 'show' : 'hide', name, activity, chooseAnimation: () => activity.choose(fast) }), false);
  }

  /** Moves the top-left corner to (x, y) at `speed` units per second (default the session speed; ≤ 0 moves instantly). */
  moveTo(x: number, y: number, options: { speed?: number } = {}): AgentRequest {
    requireFinite(x, y);
    const speed = options.speed ?? this.movementSpeed;
    if (Number.isNaN(speed)) throw new InvalidArgumentError('The speed is not a number.');
    const activity = new MoveActivity(this, { x, y }, speed, this.maxMoveMs);
    const name = `MoveTo ${x},${y}`;
    return this.submit('move', name, () => ({ kind: 'move', name, activity, holdUntilActivityDone: true, chooseAnimation: (ctx) => activity.choose(ctx.timeMs) }), false);
  }

  /** Gestures toward (x, y), measured from the character's centre, with the character-relative Gesturing state. */
  gestureAt(x: number, y: number): AgentRequest {
    requireFinite(x, y);
    const name = `GestureAt ${x},${y}`;
    return this.submit('gesture', name, () => ({
      kind: 'gesture', name,
      chooseAnimation: (ctx) => {
        const state = this.gestureState({ x, y }, ctx.timeMs);
        return state === null || this.visibilityValue === 'hidden' ? null : this.chooseState(state);
      },
    }), false);
  }

  /** Speaks text: synthesized audio when speech is enabled and a provider is set, lip-sync, the speech balloon and the Speaking state. */
  speak(text: string | SpeechContent, options?: SpeakOptions): AgentRequest;
  /**
   * Speaks recorded speech from encoded audio with a declared duration (Runtime.md §16.5): the speech is timed by
   * {@link EncodedAudio.durationMs} only (balloon, completion, the held Speaking animation, idle), without word marks; the mouth follows the
   * spelling approximation, and the encoded audio goes to the speech output ({@link EncodedAudioOutput}). An output that cannot decode or
   * play it changes nothing logical: the speech is silent and one `speech-audio` runtime error is raised.
   */
  speak(text: string, audio: EncodedAudio, options?: SpeakOptions): AgentRequest;
  speak(text: string | SpeechContent, audioOrOptions?: EncodedAudio | SpeakOptions, maybeOptions?: SpeakOptions): AgentRequest {
    if (audioOrOptions instanceof EncodedAudio) {
      requireString(text, 'text');
      this.checkText(text);
      return this.speakCore(text, null, maybeOptions ?? {}, 'speech', audioOrOptions);
    }
    const options = audioOrOptions ?? {};
    const content = typeof text === 'string' ? null : text;
    const value = typeof text === 'string' ? text : text?.text;
    requireString(value, 'text');
    this.checkText(value);
    return this.speakCore(value, content, options, 'speech');
  }

  /** Shows text in a thought balloon (no audio, no lip-sync), paced by reading time. */
  think(text: string, options: { interrupt?: boolean } = {}): AgentRequest {
    requireString(text, 'text');
    this.checkText(text);
    return this.speakCore(text, null, { interrupt: !!options.interrupt }, 'thought');
  }

  private speakCore(text: string, content: SpeechContent | null, options: SpeakOptions, kind: BalloonKind, encoded: EncodedAudio | null = null): AgentRequest {
    const requestKind: RequestKind = kind === 'thought' ? 'think' : 'speak';
    const name = (kind === 'thought' ? 'Think: ' : 'Speak: ') + (text.length > 40 ? text.substring(0, 40) + '…' : text);
    return this.submit(requestKind, name, (handle) => {
      const activity = new SpeakActivity(this, handle, text, kind, content, options.balloon ?? this.balloonEnabledValue, this.pacing, encoded);
      if (kind === 'speech' && content === null && encoded === null) activity.startSynthesis(this.usesSpeech() ? this.provider : null, this.decide().voice, this.speechRate);
      return {
        kind: requestKind, name, activity, holdUntilActivityDone: true,
        chooseAnimation: (ctx) => {
          if (kind === 'thought' || this.visibilityValue === 'hidden' || this.canSpeakOn(ctx.shownAnimation, ctx.shownFrame)) return null;
          const s = this.stateKey('Speaking');
          return s === null ? null : this.chooseState(s);
        },
      };
    }, !!options.interrupt);
  }

  /** Holds this agent's queue until `request` (of any agent) is terminal. */
  wait(request: AgentRequest): AgentRequest;
  /**
   * A timed Wait request (Runtime.md §4.6): occupies this agent's queue for `milliseconds` from its start, then completes (kind `wait`, no
   * animation). `wait(0)` on an empty queue completes inside this call. Like every request it can be cancelled, interrupted, stopped and
   * paused; the agent does not idle while it waits. Its completion is the asynchronous form (`agent.wait(ms).completion`).
   * @param milliseconds An integer of 0 … {@link CharacterAgent.maxWaitMs}; another value is misuse (throws, submits nothing).
   */
  wait(milliseconds: number, options?: { interrupt?: boolean }): AgentRequest;
  wait(request: AgentRequest | number, options: { interrupt?: boolean } = {}): AgentRequest {
    if (typeof request === 'number') {
      if (!Number.isInteger(request) || request < 0 || request > CharacterAgent.maxWaitMs)
        throw new InvalidArgumentError(`A timed wait lasts an integer of 0 to ${CharacterAgent.maxWaitMs} ms.`);
      const ms = request, name = `Wait ${ms} ms`;
      return this.submit('wait', name, () => ({ kind: 'wait', name, activity: new TimedWaitActivity(ms) }), !!options.interrupt);
    }
    if (!(request instanceof AgentRequest)) throw new InvalidArgumentError('Wait needs a request handle.');
    const activity = new WaitActivity(request);
    const name = `Wait #${request.id} (${request.agent.name})`;
    return this.submit('wait', name, () => ({ kind: 'wait', name, activity }), false, request);
  }

  /** Cancels one request of this agent. False when it is already terminal. */
  cancel(request: AgentRequest): boolean {
    if (request.agent !== this) throw new InvalidArgumentError('The request belongs to another agent.');
    if (this.disposed || request.id === 0) return false;
    const done = this.scheduler.cancel(request.id, this.nowTime());
    this.updateFrame();
    return done;
  }

  /** Gracefully cancels queued and running requests of the given kinds (default: all but show and hide). Returns the count. */
  stopAll(kinds: StopKinds = STOP_ALL_DEFAULT_KINDS): number {
    if (this.disposed) return 0;
    const set = new Set<RequestKind>(kinds === 'all' ? ALL_REQUEST_KINDS : kinds);
    const count = this.scheduler.stopAll(this.nowTime(), set);
    this.updateFrame();
    return count;
  }

  pause(): void {
    if (this.disposed || this.paused) return;
    const t = this.nowTime();
    this.scheduler.pause(t);
    this.paused = true;
    this.pausedAt = t;
    this.speech?.pause();
    this.updateFrame();
  }

  resume(): void {
    if (this.disposed || !this.paused) return;
    const t = this.nowTime();
    this.scheduler.resume(t);
    this.paused = false;
    this.balloonController.shift(t - this.pausedAt);
    this.speech?.resume(t);
    this.updateFrame();
  }

  /** Cancels every request immediately (no exit path, no return), stops speech and sounds and hides the balloon. */
  reset(): void {
    if (!this.disposed) this.resetCore(this.nowTime(), 'cancelled-by-caller');
  }

  private resetCore(t: number, reason: 'cancelled-by-caller' | 'disposed'): void {
    this.now = t;
    this.scheduler.cancelAll(t, reason);
    this.paused = false;
    try {
      this.audio.stop();
    } catch {
      // A platform output that cannot stop does not stop a reset.
    }
    this.stopSpeechAudio();
    this.balloonController.hide(t);
    this.updateFrame();
  }

  /** Sets the position immediately (not queued). A running move continues from here to its target. */
  setPosition(x: number, y: number): void {
    requireFinite(x, y);
    if (this.disposed) throw new DisposedError();
    const t = this.nowTime();
    this.positionValue = { x, y };
    this.move?.restart(t, this.positionValue);
    this.raise({ type: 'position', timeMs: t, position: this.positionValue });
    this.updateFrame();
  }

  /** Hides the balloon now. */
  dismissBalloon(): void {
    if (!this.disposed) this.balloonController.hide(this.nowTime());
  }

  // ---- time

  /** Advances the agent to `time` (default: its clock) and returns the events since the previous call, in time order. */
  advance(time: number = this.clock.nowMs): AgentEvent[] {
    if (this.disposed) return [];
    this.now = Math.max(time, this.scheduler.clockMs);
    this.scheduler.update(this.now);
    const trace = this.scheduler.drainEvents();
    if (trace.length > 0) this.audio.process(trace, this.now);
    if (!this.paused) {
      this.speech?.tick(this.now);
      this.balloonController.tick(this.now);
    }
    this.balloonController.move(this.anchor);
    // Causal order: a service event follows the scheduler records emitted before it; then a stable sort by logical time.
    const batch: AgentEvent[] = [];
    let next = 0;
    for (let i = 0; i <= trace.length; i++) {
      while (next < this.pending.length && this.pending[next]!.position <= i) batch.push(this.pending[next++]!.event);
      if (i < trace.length) this.fromTrace(trace[i]!, batch);
    }
    while (next < this.pending.length) batch.push(this.pending[next++]!.event);
    this.pending.length = 0;
    const ordered = batch.map((e, i) => ({ e, i })).sort((a, b) => a.e.timeMs - b.e.timeMs || a.i - b.i).map((x) => x.e);
    this.updateFrame();
    for (const e of ordered) for (const listener of [...this.listeners]) listener(e);
    return ordered;
  }

  /**
   * The earliest logical time at which this agent has scheduled work that it has not processed, or null when it has none (Runtime.md §4.7).
   * Work is the end of the frame being shown (also on exit paths, returns and held animations), the end of the sound-effect clips a
   * finished animation waits for, a request's activity (a movement's end, a timed wait's end, a speech word, mouth change or end, a speech
   * whose synthesis finished), the next idle request and the balloon's hide time; and, at the processed time itself, events a call or an
   * asynchronous completion recorded that only {@link advance} delivers. A paused agent reports only the latter; a disposed agent null.
   * The result is never before the processed time and equals it only for work that became due without time passing. Read-only: it changes
   * nothing, so it may be called any number of times.
   */
  nextDueTime(): number | null {
    if (this.disposed) return null;
    if (this.pending.length > 0 || this.scheduler.pendingEventCount > 0) return this.now;
    let due = this.scheduler.nextDue();
    if (!this.paused) {
      const speech = this.speech?.nextDue() ?? null;
      if (speech !== null && (due === null || speech < due)) due = speech;
      const hide = this.balloonController.hideTime;
      if (hide !== null && (due === null || hide < due)) due = hide;
    }
    return due === null ? null : Math.max(due, this.now);
  }

  private nowTime(): number {
    const t = this.clock.nowMs;
    return (this.now = Math.max(Math.max(t, this.now), this.scheduler.clockMs));
  }
  /** @internal */
  get hostNow(): number {
    return this.now;
  }
  private get shown(): number {
    return this.paused ? this.pausedAt : this.now;
  }
  /** @internal The time an activity that ends now is evaluated at (the pause time while paused). */
  frozen(time: number): number {
    return this.paused ? Math.min(time, this.pausedAt) : time;
  }

  // ---- presentation

  private updateFrame(): void {
    this.frame = this.computeFrame();
  }
  private computeFrame(): PresentedFrame {
    const a = this.scheduler.presentedAnimationIndex, f = this.scheduler.presentedFrameIndex;
    const animations = this.character.animations;
    const valid = a >= 0 && a < animations.length && f >= 0 && f < animations[a]!.frames.length;
    const blank = valid && animations[a]!.frames[f]!.layers.length === 0;
    const shape = valid && !blank && !this.paused ? this.speech?.mouthAt(this.now) ?? null : null;
    const mouth = shape !== null && this.canDrawMouth(a, f, shape) ? shape : null;
    const visible = this.visibilityValue !== 'hidden';
    return {
      animation: valid ? a : -1, frame: valid ? f : -1, mouth, blank, visible, position: this.move?.positionAt(this.shown) ?? this.positionValue,
      scale: this.scaleValue, width: this.character.width, height: this.character.height, hasImage: visible && !blank && valid,
    };
  }

  /** Composes {@link currentFrame} to RGBA (null when nothing is shown). */
  composeFrame(): RgbaImage | null {
    const f = this.frame;
    if (!f.hasImage) return null;
    return f.mouth !== null ? this.resources.composeMouthFrame(f.animation, f.frame, f.mouth) : this.resources.composeFrame(f.animation, f.frame);
  }

  /** @internal Top centre of the character in logical units. */
  get anchor(): Point {
    const p = this.move?.positionAt(this.shown) ?? this.positionValue;
    return { x: p.x + (this.character.width * this.scaleValue) / 2, y: p.y };
  }

  // ---- services used by activities

  /** @internal */
  raise(event: PendingEvent): void {
    this.pending.push({ event: { ...event, agentId: this.id } as AgentEvent, position: this.scheduler.pendingEventCount });
  }
  /** @internal */
  setVisibility(time: number, value: AgentVisibility): void {
    if (this.visibilityValue === value) return;
    this.visibilityValue = value;
    this.raise({ type: 'visibility', timeMs: time, visibility: value });
    if (value === 'hidden') this.balloonController.hide(time);
  }
  /** @internal */
  positionAt(time: number): Point {
    return this.move?.positionAt(time) ?? this.positionValue;
  }
  /** @internal */
  endMove(move: MoveActivity, at: Point): void {
    if (this.move === move) this.move = null;
    this.positionValue = at;
  }
  /** @internal */
  get balloonStyle(): BalloonStyle {
    return balloonStyleFor(this.character.style, this.source.document.metadata.balloon);
  }
  /** @internal The state name as stored that matches `state` ignoring case (first in file order), or null. */
  stateKey(state: string): string | null {
    const key = foldCase(state);
    for (const name of this.character.states.keys()) if (name.length === state.length && foldCase(name) === key) return name;
    return null;
  }
  /** @internal The playable animations a state lists, duplicates removed, in listed order. */
  usableAnimations(stateKey: string): string[] {
    const list = this.character.states.get(stateKey);
    if (!list) return [];
    const seen = new Set<number>(), result: string[] = [];
    for (const n of list) {
      const i = this.scheduler.indexOf(n);
      if (i >= 0 && !seen.has(i)) {
        seen.add(i);
        result.push(this.character.animations[i]!.name);
      }
    }
    return result;
  }
  /** @internal One animation of a state: the only usable one, or one draw among several. */
  chooseState(stateKey: string): string | null {
    const usable = this.usableAnimations(stateKey);
    return usable.length === 0 ? null : usable.length === 1 ? usable[0]! : usable[this.scheduler.random.nextInt(usable.length)]!;
  }
  private gestureState(target: Point, time: number): string | null {
    const p = this.positionAt(time);
    const dx = target.x - (p.x + (this.character.width * this.scaleValue) / 2), dy = target.y - (p.y + (this.character.height * this.scaleValue) / 2);
    if (dx === 0 && dy === 0) return null;
    const direction = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'Left' : 'Right') : dy < 0 ? 'Up' : 'Down';
    return this.stateKey('Gesturing' + direction) ?? this.stateKey('Gesture' + direction);
  }
  /** @internal The resource refusal of an animation by name (null when it can play or is unknown). */
  checkAnimation(animation: string): string | null {
    const index = this.scheduler.indexOf(animation);
    return index < 0 ? null : this.prepareForStart(index);
  }
  private prepareForStart(animation: number): string | null {
    try {
      this.resources.checkAnimation(animation);
      this.audio.prepare(animation);
      return null;
    } catch (e) {
      if (e instanceof CharacterRuntimeError) return `Cannot prepare ${this.character.animations[animation]!.name}: ${e.message}`;
      throw e;
    }
  }
  private unavailableReason(name: string): string | null {
    const u = this.source.document.unavailableAnimations.find((x) => foldCase(x.name) === foldCase(name));
    return u ? `Animation '${u.name}' is unavailable: stream ${u.streamName} is damaged (${u.category}: ${u.message})` : null;
  }
  private canSpeakOn(animation: number, frame: number): boolean {
    if (animation < 0 || frame < 0) return false;
    for (let s = 0; s <= 6; s++) if (this.canDrawMouth(animation, frame, s)) return true;
    return false;
  }
  private canDrawMouth(animation: number, frameIndex: number, shape: number): boolean {
    const f = this.character.animations[animation]?.frames[frameIndex];
    if (!f || f.mouths.length === 0) return false;
    return checkMouth(f.mouths, shape, f.layers.length, this.character.imageCount).canDraw;
  }
  private usesSpeech(): boolean {
    return this.provider !== null && (this.speechEnabledValue ?? (this.character.style & CharacterStyle.voiceTts) !== 0);
  }
  private decide(): SpeechVoiceDecision {
    if (this.decision) return this.decision;
    if (!this.provider) return (this.decision = { voice: null, reason: 'No speech provider is configured; Speak shows the balloon and approximate mouth movement without audio.' });
    let voices;
    try {
      voices = this.provider.getVoices();
    } catch (e) {
      return (this.decision = { voice: null, reason: `Speech provider ${this.provider.name} failed to list voices: ${(e as Error).message}` });
    }
    return (this.decision = selectVoice(voices, this.source.document.metadata.tts, this.voice));
  }
  /** @internal Why Speak would present speech without audio now (null when it synthesizes audio and has an output). */
  get speechAudioProblem(): string | null {
    if (!this.provider) return 'No speech provider is configured (speech audio off); paced without audio.';
    if (this.speechEnabledValue === false) return 'Speech audio off for this session; paced without audio.';
    if (this.speechEnabledValue === null && (this.character.style & CharacterStyle.voiceTts) === 0)
      return "Speech audio off: the character's Style has TTS off and speech is not enabled; paced without audio.";
    if (!this.hasAudioOption) return 'Speech audio off: no speech audio output is configured.';
    return null;
  }
  /** @internal A Speak started without audio: causes the host did not choose are runtime errors, so silence is never reported as success. */
  reportNoSpeechAudio(time: number, requestId: number, note: string): void {
    this.speechAudioStatusValue = `No speech audio for #${requestId}: ${note}`;
    const styleTts = (this.character.style & CharacterStyle.voiceTts) !== 0;
    if (this.speechEnabledValue !== false && (this.provider === null || (this.speechEnabledValue === null && !styleTts)))
      this.raise({ type: 'runtime-error', timeMs: time, source: 'speech-audio', message: this.speechAudioStatusValue });
  }
  private checkText(text: string): void {
    if (text.length > this.maxTextLength) throw new InvalidArgumentError(`Text exceeds ${this.maxTextLength} characters.`);
  }
  /** @internal */
  playSpeech(clip: WaveAudio, start: number): void {
    try {
      this.speechOutput ??= this.createSpeechOutput?.() ?? null;
      if (!this.speechOutput) {
        this.speechAudioStatusValue = 'Speech audio not played: no speech audio output is configured.';
        this.raise({ type: 'runtime-error', timeMs: start, source: 'speech-audio', message: this.speechAudioStatusValue });
        return;
      }
      const offset = Math.max(0, this.now - start);
      if (offset < clip.durationMs) {
        this.speechOutput.stop();
        this.speechOutput.play(clip, offset);
        this.speechAudioStatusValue = `Speech audio sent to the output from ${Math.round(offset)} ms.`;
      } else {
        this.speechAudioStatusValue = `Speech audio skipped: it started ${Math.round(offset)} ms late, after its end.`;
        this.raise({ type: 'runtime-error', timeMs: start, source: 'speech-audio', message: this.speechAudioStatusValue });
      }
    } catch (e) {
      this.speechAudioStatusValue = 'Speech audio failed: ' + (e as Error).message;
      this.raise({ type: 'runtime-error', timeMs: start, source: 'speech-audio', message: this.speechAudioStatusValue });
    }
  }
  /** @internal Stops the speech voice. A failure is a `speech-audio` runtime error; for encoded speech at most one per speech. */
  stopSpeechAudio(encoded: SpeakActivity | null = null): void {
    try {
      this.speechOutput?.stop();
    } catch (e) {
      if (encoded) this.reportEncodedProblem(encoded, this.now, 'stopping the speech audio failed: ' + errorText(e));
      else this.raise({ type: 'runtime-error', timeMs: this.now, source: 'speech-audio', message: errorText(e) });
    }
  }
  /**
   * @internal Sends encoded speech audio to the speech output at the offset of the logical time. `time` is the logical time of this start
   * (the speech start or the resume time). Nothing here changes logical behavior: a problem only makes the speech silent and raises at
   * most one `speech-audio` runtime error per speech.
   */
  playEncodedSpeech(speech: SpeakActivity, audio: EncodedAudio, start: number, time: number): void {
    if (speech.durationMs <= 0) return; // a declared duration of 0 sends nothing and reports nothing
    let problem: string | null = null;
    try {
      this.speechOutput ??= this.createSpeechOutput?.() ?? null;
      const output = this.speechOutput, offset = Math.max(0, this.now - start);
      if (!output) problem = 'no speech audio output is configured';
      else if (offset >= speech.durationMs) problem = `it would start ${Math.round(offset)} ms late, after the end of the speech; skipped`;
      else if (!isEncodedAudioOutput(output)) problem = `the speech output cannot play encoded ${audio.mediaType} audio`;
      else {
        // A report during the call belongs to the call's logical time; a later one (asynchronous decoding or playback) to the time this
        // agent has processed when it arrives.
        const call = { inCall: true, immediate: null as string | null };
        const report = (message: string): void => {
          const text = typeof message === 'string' && message.length > 0 ? message : 'the speech output reported a problem';
          if (call.inCall) call.immediate ??= text;
          else this.reportEncodedProblemLater(speech, text);
        };
        output.stop();
        try {
          output.playEncoded(audio, offset, report);
        } finally {
          call.inCall = false;
        }
        problem = call.immediate;
        if (problem === null) this.speechAudioStatusValue = `Encoded ${audio.mediaType} speech audio sent to the output from ${Math.round(offset)} ms (declared ${audio.durationMs} ms).`;
      }
    } catch (e) {
      problem = errorText(e);
    }
    if (problem !== null) this.reportEncodedProblem(speech, time, problem);
  }
  private reportEncodedProblem(speech: SpeakActivity, time: number, problem: string): void {
    this.speechAudioStatusValue = 'Encoded speech audio not played: ' + problem;
    if (speech.audioProblemReported) return;
    speech.audioProblemReported = true;
    this.raise({ type: 'runtime-error', timeMs: time, source: 'speech-audio', message: this.speechAudioStatusValue });
  }
  /** A problem the output reported after its play call returned: raised at the processed time, once per speech, while it is presented. */
  private reportEncodedProblemLater(speech: SpeakActivity, problem: string): void {
    if (!this.disposed && speech.isPresenting) this.reportEncodedProblem(speech, this.now, problem);
  }
  /** @internal */
  createHandle(kind: RequestKind, name: string, waitTarget: AgentRequest | null): AgentRequest {
    return new AgentRequest(this, kind, name, waitTarget);
  }

  private submit(kind: RequestKind, name: string, build: (handle: AgentRequest) => Omit<RequestPlan, 'tag'>, interrupt: boolean, waitTarget: AgentRequest | null = null): AgentRequest {
    if (this.disposed) throw new DisposedError('The agent has been disposed.');
    const t = this.nowTime();
    const handle = new AgentRequest(this, kind, name, waitTarget);
    this.scheduler.submit({ ...build(handle), tag: handle }, t, interrupt);
    this.scheduler.update(t);
    this.updateFrame();
    return handle;
  }

  private onRequestChanged(record: RequestRecord): void {
    const handle = this.scheduler.planOf(record.id)?.tag;
    if (handle instanceof AgentRequest) handle.update(record);
  }

  private fromTrace(e: TraceRecord, batch: AgentEvent[]): void {
    const request = this.scheduler.find(e.requestId);
    const kind: RequestKind = request?.kind ?? 'play', name = request?.name ?? '';
    const base = { timeMs: e.timeMs, agentId: this.id };
    const animations = this.character.animations;
    switch (e.kind) {
      case 'queued': batch.push({ ...base, type: 'request-queued', requestId: e.requestId, kind, name }); break;
      case 'started': batch.push({ ...base, type: 'request-started', requestId: e.requestId, kind, name, animation: e.animation }); break;
      case 'completed': batch.push({ ...base, type: 'request-completed', requestId: e.requestId, kind, name }); break;
      case 'cancelled': batch.push({ ...base, type: 'request-cancelled', requestId: e.requestId, kind, name, reason: request?.reason ?? 'cancelled-by-caller' }); break;
      case 'failed': batch.push({ ...base, type: 'request-failed', requestId: e.requestId, kind, name, code: request?.failureCode ?? '', detail: e.detail }); break;
      case 'transition':
        batch.push({ ...base, type: 'animation-started', requestId: e.requestId, animation: e.animation, animationName: animations[e.animation]?.name ?? '', frame: e.frame, cause: e.detail as AnimationCause });
        break;
      case 'frame': batch.push({ ...base, type: 'frame', requestId: e.requestId, animation: e.animation, frame: e.frame, isReturn: e.detail === 'return', resting: false }); break;
      case 'rest': batch.push({ ...base, type: 'frame', requestId: e.requestId, animation: e.animation, frame: e.frame, isReturn: false, resting: true }); break;
      case 'exit-cycle': case 'return-skipped': batch.push({ ...base, type: 'runtime-error', source: e.kind, message: e.detail }); break;
      case 'state': batch.push({ ...base, type: 'state-requested', requestId: e.requestId, state: e.detail }); break;
      case 'paused': batch.push({ ...base, type: 'paused' }); break;
      case 'resumed': batch.push({ ...base, type: 'resumed' }); break;
    }
    if (e.kind === 'frame') {
      const sound = animations[e.animation]?.frames[e.frame]?.sound ?? -1;
      if (sound >= 0) batch.push({ ...base, type: 'sound-cue', requestId: e.requestId, animation: e.animation, frame: e.frame, sound });
    }
  }

  /**
   * Cancels every request (reason `disposed`), completes every handle, stops speech and sounds, removes listeners and releases what the
   * agent owns. Idempotent.
   */
  dispose(): void {
    if (this.disposed) return;
    this.resetCore(this.nowTime(), 'disposed');
    this.disposed = true;
    try {
      this.speechOutput?.dispose();
    } catch {
      // Disposal problems of a platform output are not runtime errors.
    }
    this.speechOutput = null;
    this.audio.dispose();
    if (this.ownsResources) this.resources.dispose();
    this.listeners.clear();
    this.pending.length = 0;
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
function requireString(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string') throw new InvalidArgumentError(`The ${what} must be a string.`);
}
function checkRate(value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new InvalidArgumentError('The speech rate must be a positive number.');
  return value;
}
function requireFinite(x: number, y: number): void {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new InvalidArgumentError('Coordinates must be finite numbers.');
}
