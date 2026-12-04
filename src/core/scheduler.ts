import { foldCase } from '../acs/binary.js';
import type { RandomSource } from './random.js';

// The request scheduler (Runtime.md §4–§7): one FIFO queue for every request kind, logical deadlines (anchor + integer offset), branch
// selection, exit paths, named returns, the presentation state machine and the bounded update pump. Activities (movement, speech,
// visibility, waiting) are driven at logical times through RequestActivity. Scheduler records are internal; the agent converts them
// into typed events.

/** @internal */
export interface PlaybackFrame {
  readonly durationMs: number;
  readonly exitFrame: number;
  readonly branches: readonly { readonly target: number; readonly percent: number }[];
  readonly hasImages: boolean;
}

/** @internal */
export interface PlaybackAnimation {
  readonly name: string;
  readonly returnType: number;
  readonly returnName: string;
  readonly frames: readonly PlaybackFrame[];
}

/** The state of a request. */
export type RequestStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
/** Why a request reached its terminal state (`none` while it is not terminal). */
export type RequestEndReason = 'none' | 'completed' | 'cancelled-by-caller' | 'interrupted' | 'stopped' | 'disposed' | 'failed';
/** The kinds of runtime requests. */
export type RequestKind = 'play' | 'state' | 'show' | 'hide' | 'move' | 'gesture' | 'speak' | 'think' | 'wait' | 'idle';
/** Every request kind. */
export const ALL_REQUEST_KINDS: readonly RequestKind[] = ['play', 'state', 'show', 'hide', 'move', 'gesture', 'speak', 'think', 'wait', 'idle'];
/** The kinds `stopAll()` stops by default: everything except visibility transitions. */
export const STOP_ALL_DEFAULT_KINDS: readonly RequestKind[] = ALL_REQUEST_KINDS.filter((k) => k !== 'show' && k !== 'hide');

/** Portable failure codes of requests (Runtime.md §4.2). */
export const RequestFailureCode = {
  unknownAnimation: 'unknown-animation',
  unavailableAnimation: 'unavailable-animation',
  invalidAnimation: 'invalid-animation',
  unknownState: 'unknown-state',
  stateUnusable: 'state-unusable',
  resource: 'resource',
  queueLimit: 'queue-limit',
  updateLimit: 'update-limit',
  transitionLimit: 'transition-limit',
  effectDuration: 'effect-duration',
  randomSample: 'random-sample',
  refused: 'refused',
} as const;

/** @internal A request as the scheduler records it. */
export interface RequestRecord {
  readonly id: number;
  readonly name: string;
  readonly kind: RequestKind;
  readonly stateName: string | null;
  readonly queuedAtMs: number;
  status: RequestStatus;
  reason: RequestEndReason;
  detail: string;
  failureCode: string;
  startedAtMs: number | null;
  endedAtMs: number | null;
}

/** @internal A scheduler record (the internal trace the agent turns into typed events). */
export interface TraceRecord {
  readonly timeMs: number;
  readonly requestId: number;
  readonly kind: string;
  readonly animation: number;
  readonly frame: number;
  readonly detail: string;
}

/** @internal What the scheduler knows when a request starts. */
export interface StartContext {
  readonly timeMs: number;
  readonly shownAnimation: number;
  readonly shownFrame: number;
}

/** @internal Non-animation work of a request, driven at logical times. */
export interface RequestActivity {
  begin(time: number): void;
  /** The logical time at which the activity finished (≤ now), or null while running. */
  poll(now: number, floor: number): number | null;
  end(time: number, status: RequestStatus, reason: RequestEndReason): void;
  shift?(delta: number): void;
  readonly note?: string | null;
  /**
   * The logical time of the activity's next scheduled work once it began (an event it emits, or the time it finishes), or null when that
   * time is not known yet (it waits for something outside this agent: another agent's request, a speech provider). A time not later than
   * the processed time means the work became due asynchronously. Read-only (Runtime.md §4.7).
   */
  nextDue?(): number | null;
}

/** @internal */
export interface RequestPlan {
  readonly kind: RequestKind;
  readonly name: string;
  readonly animation?: string;
  readonly chooseAnimation?: (context: StartContext) => string | null;
  readonly stateName?: string;
  readonly activity?: RequestActivity;
  readonly holdUntilActivityDone?: boolean;
  readonly interruptible?: boolean;
  readonly refusal?: string | null;
  readonly refusalCode?: string;
  readonly tag?: unknown;
}

/** @internal */
export interface IdleSource {
  next(idleSince: number, now: number): { due: number; plan: RequestPlan } | null;
  activity(time: number): void;
  /** The time at which `next` would return an idle request (the same rule, without creating one), or null. Read-only. */
  due?(idleSince: number): number | null;
}

/** Bound of one random exit path in transitions. */
const EXIT_PATH_LIMIT = 256;
const UPDATE_STEP_LIMIT = 2048;
const EVENT_LIMIT = 8192;
const HISTORY_LIMIT = 127;

interface Cursor {
  animation: number;
  frame: number;
  exit: boolean;
}

/** @internal */
export class AnimationScheduler {
  private readonly animations: readonly PlaybackAnimation[];
  private readonly names = new Map<string, number>();
  private readonly queue: number[] = [];
  private readonly requests = new Map<number, RequestRecord>();
  private readonly plans = new Map<number, RequestPlan>();
  private events: TraceRecord[] = [];
  private serial = 0;
  private active = 0;
  private destination = -1;
  private animation = -1;
  private frame = -1;
  private previousAnimation = -1;
  private previousFrame = -1;
  private lastTimed = -1;
  private transitions = 0;
  private anchor = 0;
  private offset = 0;
  private clock = 0;
  private pausedAt = 0;
  private idleSince = 0;
  private lastEmitted = 0;
  private audioUntil = 0;
  private silentExit = false;
  private pendingExit = false;
  private startedFrom: Cursor = { animation: -1, frame: -1, exit: false };
  private presentedOwn = false;
  private exitSteps = 0;
  private readonly exitVisited = new Set<number>();
  private presentedAnimation = -1;
  private presentedFrame = -1;
  private eventAnimation = -1;
  private eventFrame = -1;
  private activePlan: RequestPlan | null = null;
  private activityBegun = false;
  private activityDone = false;
  private released = false;
  private holding = false;
  private returning = false;
  private exitPath = false;
  private entered = false;
  private haveClock = false;
  paused = false;

  effectDurationMs: ((animation: number, frame: number) => number) | null = null;
  requestChanged: ((record: RequestRecord) => void) | null = null;
  prepareAnimation: ((animation: number) => string | null) | null = null;
  idle: IdleSource | null = null;

  constructor(
    source: readonly PlaybackAnimation[],
    readonly random: RandomSource,
    private readonly unavailable: (name: string) => string | null,
    private readonly queueLimit = 32,
    private readonly transitionLimit = 100_000,
  ) {
    this.animations = source;
    source.forEach((a, i) => {
      const key = foldCase(a.name);
      if (this.names.has(key)) throw new Error('Ambiguous animation name: ' + a.name);
      this.names.set(key, i);
    });
  }

  private get deadline(): number {
    return this.anchor + this.offset;
  }
  private set deadline(value: number) {
    this.anchor = value;
    this.offset = 0;
  }

  get isRunning(): boolean {
    return this.active !== 0;
  }
  get activeRequestId(): number {
    return this.active;
  }
  get presentedAnimationIndex(): number {
    return this.presentedAnimation;
  }
  get presentedFrameIndex(): number {
    return this.presentedFrame;
  }
  get queuedIds(): readonly number[] {
    return [...this.queue];
  }
  get clockMs(): number {
    return this.clock;
  }
  get pendingEventCount(): number {
    return this.events.length;
  }
  indexOf(name: string): number {
    return this.names.get(foldCase(name)) ?? -1;
  }
  find(id: number): RequestRecord | null {
    return this.requests.get(id) ?? null;
  }
  planOf(id: number): RequestPlan | null {
    return this.plans.get(id) ?? null;
  }

  private observe(now: number): void {
    if (!Number.isFinite(now) || now < 0 || (this.haveClock && now < this.clock)) throw new RangeError('Supply a finite monotonic timestamp.');
    this.clock = now;
    this.haveClock = true;
  }
  private emit(time: number, kind: string, detail = '', a = -1, f = -1, id?: number): void {
    if (this.events.length >= EVENT_LIMIT) throw new Error('Event buffer full: drain events between operations.');
    this.events.push({ timeMs: time, requestId: id ?? this.active, kind, animation: a, frame: f, detail });
    this.lastEmitted = Math.max(this.lastEmitted, time);
  }
  private changed(record: RequestRecord): void {
    this.requestChanged?.(record);
  }
  private end(id: number, status: RequestStatus, reason: RequestEndReason, time: number, detail: string): void {
    const record = this.requests.get(id)!;
    record.status = status;
    record.detail = detail;
    record.reason = reason;
    record.endedAtMs = time;
    this.changed(record);
    const plan = this.plans.get(id);
    if (plan) {
      this.plans.delete(id);
      plan.activity?.end(time, status, reason);
    }
  }

  submit(plan: RequestPlan, now: number, interrupt = false): number {
    this.update(now);
    if (this.active !== 0 && this.activePlan?.interruptible) interrupt = true;
    const id = ++this.serial;
    this.prune();
    const record: RequestRecord = {
      id, name: plan.name, kind: plan.kind, stateName: plan.stateName ?? null, queuedAtMs: now, status: 'queued', reason: 'none', detail: '',
      failureCode: '', startedAtMs: null, endedAtMs: null,
    };
    this.requests.set(id, record);
    this.plans.set(id, plan);
    this.changed(record);
    if (plan.kind !== 'idle') this.idle?.activity(now);
    if (plan.refusal != null) {
      this.fail(id, now, plan.refusal, plan.refusalCode ?? RequestFailureCode.refused);
      return id;
    }
    if (plan.animation != null) {
      const target = this.indexOf(plan.animation);
      if (target < 0) {
        const why = this.unavailable(plan.animation);
        if (why !== null) this.fail(id, now, why, RequestFailureCode.unavailableAnimation);
        else this.fail(id, now, 'Unknown animation: ' + plan.animation, RequestFailureCode.unknownAnimation);
        return id;
      }
      const problem = this.validate(target);
      if (problem !== null) {
        this.fail(id, now, problem, RequestFailureCode.invalidAnimation);
        return id;
      }
    }
    if (!interrupt && this.queue.length >= this.queueLimit) {
      this.fail(id, now, 'Queue limit reached.', RequestFailureCode.queueLimit);
      return id;
    }
    let fromAnimation = this.previousAnimation, fromFrame = this.previousFrame, fromExit = this.pendingExit;
    const wasActive = this.isRunning;
    if (interrupt) {
      if (wasActive && !this.holding) {
        this.emitRest(now);
        ({ animation: fromAnimation, frame: fromFrame, exit: fromExit } = this.stopCursor());
      } else if (!wasActive) fromExit = this.pendingExit;
      this.cancelRequests(now, 'interrupted');
      this.paused = false;
    }
    this.emit(now, 'queued', '', -1, -1, id);
    if (plan.stateName != null) this.emit(now, 'state', plan.stateName, -1, -1, id);
    this.queue.push(id);
    if (!this.isRunning && !this.paused) this.startNext(now, fromAnimation, fromFrame, interrupt ? fromExit : this.pendingExit);
    return id;
  }

  /** Keeps a bounded terminal history; queued and running requests are never evicted. */
  private prune(): void {
    const excess = this.requests.size - HISTORY_LIMIT;
    if (excess <= 0) return;
    const terminal = [...this.requests.values()].filter((r) => r.status !== 'queued' && r.status !== 'running').sort((a, b) => a.id - b.id);
    for (const r of terminal.slice(0, excess)) this.requests.delete(r.id);
  }

  /** Null when the animation can be played; otherwise why it is refused (`invalid-animation`). */
  private validate(index: number): string | null {
    const a = this.animations[index]!;
    if (a.returnType > 2) return 'Unsupported return type in ' + a.name;
    if (a.frames.some((f) => f.branches.length > 3)) return 'Unsupported branch count in ' + a.name;
    return null;
  }

  /** The first frame of the exit path that leaves `frame` of `a`, or −1. */
  private exitStart(a: PlaybackAnimation, frame: number): number {
    const f = a.frames[frame]!;
    if (f.exitFrame >= 0) return f.exitFrame < a.frames.length ? f.exitFrame : -1;
    if (f.exitFrame !== -2) return -1;
    let next = frame + 1;
    if (f.branches.length > 0) {
      const sample = this.random.nextPercent();
      if (sample >= 0 && sample < 100) next = branchNext(f.branches, sample, frame, a.frames.length);
    }
    return next < a.frames.length ? next : -1;
  }

  private fail(id: number, now: number, reason: string, code: string): void {
    this.requests.get(id)!.failureCode = code;
    this.end(id, 'failed', 'failed', now, reason);
    this.emit(now, 'failed', reason, -1, -1, id);
  }

  private cancelRequests(now: number, reason: RequestEndReason): void {
    const ids = [this.active, ...this.queue].filter((id) => id !== 0);
    for (const id of ids) {
      this.end(id, 'cancelled', reason, now, 'Cancelled by caller.');
      this.emit(now, 'cancelled', '', -1, -1, id);
    }
    this.queue.length = 0;
    if (this.active !== 0) this.idleSince = now;
    this.active = 0;
    this.entered = false;
    this.activePlan = null;
    this.holding = false;
  }

  /** Cancels every request immediately: no exit path, no return; the pending return and the presentation are forgotten. */
  cancelAll(now: number, reason: RequestEndReason): void {
    this.update(now);
    this.cancelRequests(now, reason);
    this.previousAnimation = this.previousFrame = this.animation = this.frame = this.lastTimed = -1;
    this.paused = false;
    this.pendingExit = false;
    this.idleSince = now;
    this.presentedAnimation = this.presentedFrame = this.eventAnimation = this.eventFrame = -1;
  }

  /** Cancels one request: a queued one is removed, the running one stops gracefully. False when unknown or terminal. */
  cancel(id: number, now: number, reason: RequestEndReason = 'cancelled-by-caller'): boolean {
    this.update(now);
    const request = this.requests.get(id);
    if (!request || request.endedAtMs !== null || isTerminal(request.status)) return false;
    if (request.status === 'queued') {
      const index = this.queue.indexOf(id);
      if (index >= 0) this.queue.splice(index, 1);
      this.end(id, 'cancelled', reason, now, 'Cancelled by caller.');
      this.emit(now, 'cancelled', '', -1, -1, id);
      return true;
    }
    this.stopActive(now, reason);
    if (!this.paused && this.queue.length > 0) this.startNext(now, this.previousAnimation, this.previousFrame, this.pendingExit);
    return true;
  }

  /** Gracefully cancels queued and running requests of the given kinds. Returns the number cancelled. */
  stopAll(now: number, kinds: ReadonlySet<RequestKind>): number {
    this.update(now);
    let count = 0;
    const keep: number[] = [];
    for (const id of this.queue) {
      if (kinds.has(this.requests.get(id)!.kind)) {
        this.end(id, 'cancelled', 'stopped', now, 'Cancelled by caller.');
        this.emit(now, 'cancelled', '', -1, -1, id);
        count++;
      } else keep.push(id);
    }
    this.queue.length = 0;
    this.queue.push(...keep);
    if (this.active !== 0 && kinds.has(this.requests.get(this.active)!.kind)) {
      this.stopActive(now, 'stopped');
      count++;
    }
    if (!this.isRunning && !this.paused && this.queue.length > 0) this.startNext(now, this.previousAnimation, this.previousFrame, this.pendingExit);
    return count;
  }

  private stopActive(now: number, reason: RequestEndReason): void {
    const hold = this.holding, id = this.active;
    this.emitRest(now);
    const cursor = hold ? null : this.stopCursor();
    this.end(id, 'cancelled', reason, now, 'Cancelled by caller.');
    this.emit(now, 'cancelled', '', -1, -1, id);
    this.active = 0;
    this.entered = false;
    this.activePlan = null;
    this.holding = false;
    this.idleSince = now;
    // A request without an animation of its own leaves the pending exit cursor / return untouched.
    if (cursor) {
      this.previousAnimation = cursor.animation;
      this.previousFrame = cursor.frame;
      this.pendingExit = cursor.exit;
    }
  }

  /** What a stop or interrupt of the running request leaves pending (Runtime.md §6). */
  private stopCursor(): Cursor {
    if (!this.presentedOwn) return this.startedFrom.exit ? { ...this.startedFrom } : { animation: -1, frame: -1, exit: false };
    if (!this.returning && this.animation >= 0 && this.frame >= this.animations[this.animation]!.frames.length)
      return { animation: this.animation, frame: this.lastTimed, exit: false };
    if (this.lastTimed >= 0) return { animation: this.animation, frame: this.lastTimed, exit: true };
    return this.eventFrame >= 0 ? { animation: this.eventAnimation, frame: this.eventFrame, exit: true } : { animation: -1, frame: -1, exit: false };
  }

  /** A zero-duration frame with images that ends the reached path is the resting image (`rest` record). */
  private emitRest(time: number): void {
    if (this.presentedFrame >= 0 && (this.presentedAnimation !== this.eventAnimation || this.presentedFrame !== this.eventFrame)) {
      this.emit(time, 'rest', '', this.presentedAnimation, this.presentedFrame);
      this.eventAnimation = this.presentedAnimation;
      this.eventFrame = this.presentedFrame;
    }
  }

  /** Show without a usable Showing animation: nothing is presented until an animation draws. */
  clearPresentation(time: number): void {
    const had = this.presentedFrame >= 0 || this.eventFrame >= 0;
    this.presentedAnimation = this.presentedFrame = this.eventAnimation = this.eventFrame = -1;
    if (had) this.emit(time, 'clear');
  }

  /** Fast Show: the resting presentation of an animation without playing it. */
  presentResting(index: number, time: number): void {
    this.presentedAnimation = this.presentedFrame = -1;
    if (index >= 0 && index < this.animations.length) {
      const frames = this.animations[index]!.frames;
      for (let i = 0; i < frames.length; i++)
        if (frames[i]!.durationMs > 0 || frames[i]!.hasImages) {
          this.presentedAnimation = index;
          this.presentedFrame = i;
        }
    }
    if (this.presentedFrame >= 0) this.emitRest(time);
    else this.clearPresentation(time);
  }

  /**
   * Sets the idle reference of a scheduler that has processed nothing yet: its owner's creation time, from which the first idle delay of
   * an agent that never had a request counts (Runtime.md §12).
   */
  startIdleReference(time: number): void {
    if (!this.haveClock) this.idleSince = time;
  }

  pause(now: number): void {
    this.update(now);
    if (!this.paused) {
      this.paused = true;
      this.pausedAt = now;
      this.emit(now, 'paused');
    }
  }

  resume(now: number): void {
    this.observe(now);
    if (this.paused) {
      const delta = now - this.pausedAt;
      if (this.isRunning) {
        this.anchor += delta;
        this.audioUntil += delta;
        this.activePlan?.activity?.shift?.(delta);
      }
      this.idleSince += delta;
      this.paused = false;
      this.emit(now, 'resumed');
    }
    if (!this.isRunning && this.queue.length > 0) this.startNext(now, this.previousAnimation, this.previousFrame, this.pendingExit);
  }

  private startNext(now: number, fromAnimation: number, fromFrame: number, interrupted: boolean): void {
    for (;;) {
      if (this.queue.length === 0) return;
      this.active = this.queue.shift()!;
      const plan = this.plans.get(this.active)!;
      if (plan.interruptible && this.queue.length > 0) {
        // Skipped: an interruptible request never delays requests submitted after it.
        const skipped = this.active;
        this.active = 0;
        this.end(skipped, 'cancelled', 'interrupted', now, 'Superseded by a later request.');
        this.emit(now, 'cancelled', '', -1, -1, skipped);
        continue;
      }
      this.startPlan(plan, now, fromAnimation, fromFrame, interrupted);
      return;
    }
  }

  private startPlan(plan: RequestPlan, now: number, fromAnimation: number, fromFrame: number, interrupted: boolean): void {
    this.activePlan = plan;
    this.activityBegun = this.activityDone = this.released = this.holding = this.presentedOwn = false;
    this.startedFrom = { animation: fromAnimation, frame: fromFrame, exit: interrupted };
    let target = plan.animation != null ? this.indexOf(plan.animation) : -1;
    this.transitions = 0;
    this.audioUntil = now;
    this.silentExit = interrupted;
    const record = this.requests.get(this.active)!;
    record.status = 'running';
    record.startedAtMs = now;
    this.changed(record);
    let refusal: string | null = null, refusalCode: string | null = null;
    if (plan.animation == null && plan.chooseAnimation) {
      const chosen = plan.chooseAnimation({ timeMs: now, shownAnimation: this.presentedAnimation, shownFrame: this.presentedFrame });
      if (chosen !== null) {
        target = this.indexOf(chosen);
        if (target < 0) {
          const why = this.unavailable(chosen);
          refusal = why ?? 'Unknown animation: ' + chosen;
          refusalCode = why !== null ? RequestFailureCode.unavailableAnimation : RequestFailureCode.unknownAnimation;
        } else {
          refusal = this.validate(target);
          if (refusal !== null) refusalCode = RequestFailureCode.invalidAnimation;
        }
      }
    }
    if (refusal === null && target >= 0) {
      refusal = this.prepareAnimation?.(target) ?? null;
      refusalCode = RequestFailureCode.resource;
    }
    this.destination = target;
    this.emit(now, 'started', '', this.destination);
    if (refusal !== null) {
      this.failActive(now, refusal, refusalCode ?? RequestFailureCode.refused);
      return;
    }
    if (target < 0) {
      // No animation of its own: keep showing the current frame and keep the pending return for the next animation request.
      this.previousAnimation = fromAnimation;
      this.previousFrame = fromFrame;
      this.pendingExit = interrupted;
      this.holding = true;
      this.deadline = now;
      this.beginActivity(now);
      return;
    }
    this.previousAnimation = this.previousFrame = -1;
    this.pendingExit = false;
    let returnAnimation = -1, returnFrame = -1, useExit = false;
    if (fromAnimation >= 0) {
      const prior = this.animations[fromAnimation]!;
      // Exit paths follow a stop or interrupt only; return type 0 plays its named return after natural completion.
      if (interrupted && fromFrame >= 0) {
        returnFrame = this.exitStart(prior, fromFrame);
        useExit = returnFrame >= 0;
        returnAnimation = useExit ? fromAnimation : -1;
      } else if (prior.returnType === 0) {
        returnAnimation = this.indexOf(prior.returnName);
        if (returnAnimation >= 0) returnFrame = 0;
        else {
          const why = this.unavailable(prior.returnName);
          this.emit(now, 'return-skipped', why !== null ? `Named return ${prior.returnName} of ${prior.name} is unavailable: ${why}`
            : `Named return ${prior.returnName} of ${prior.name} does not exist.`, fromAnimation);
        }
      }
    }
    let returnProblem: string | null = returnAnimation >= 0 ? this.validate(returnAnimation) : null;
    if (returnProblem === null && returnAnimation >= 0) returnProblem = this.prepareAnimation?.(returnAnimation) ?? null;
    if (returnProblem !== null) {
      // A return that cannot play is skipped, never a reason to fail the request that follows it.
      this.emit(now, 'return-skipped', returnProblem, returnAnimation);
      returnAnimation = -1;
    }
    this.returning = returnAnimation >= 0;
    this.exitPath = this.returning && useExit;
    this.exitSteps = 0;
    this.exitVisited.clear();
    if (this.exitPath) this.exitVisited.add(returnFrame);
    this.begin(this.returning ? returnAnimation : this.destination, this.returning ? returnFrame : 0, now,
      this.returning ? (useExit ? (interrupted ? 'interrupt-exit' : 'exit-return') : 'named-return') : 'animation');
  }

  private begin(a: number, f: number, time: number, cause: string): void {
    this.animation = a;
    this.frame = f;
    this.lastTimed = -1;
    this.deadline = time;
    this.entered = false;
    this.emit(time, 'transition', cause, a, f);
    if (cause === 'animation') this.beginActivity(time);
  }

  private beginActivity(time: number): void {
    if (this.activityBegun || this.activePlan === null) return;
    this.activityBegun = true;
    this.activePlan.activity?.begin(time);
    if (!this.activePlan?.activity) this.activityDone = true;
  }

  private failActive(time: number, reason: string, code: string): void {
    this.fail(this.active, time, reason, code);
    this.active = 0;
    this.activePlan = null;
    this.holding = false;
    this.idleSince = time;
    // A request that failed before it reached a frame of its own leaves the inherited cursor pending.
    if (this.presentedOwn) {
      this.previousAnimation = this.previousFrame = -1;
      this.pendingExit = false;
    } else {
      this.previousAnimation = this.startedFrom.animation;
      this.previousFrame = this.startedFrom.frame;
      this.pendingExit = this.startedFrom.exit;
    }
  }

  private complete(time: number, a: number): void {
    this.emitRest(time);
    this.end(this.active, 'completed', 'completed', time, this.activePlan?.activity?.note ?? '');
    this.emit(time, 'completed', '', a);
    this.active = 0;
    this.activePlan = null;
    this.holding = false;
    this.idleSince = time;
  }

  /** Leaves a held animation when its activity finished: through the current frame's explicit exit target, or at once. */
  private release(time: number): void {
    this.released = true;
    this.activityDone = true;
    const a = this.animations[this.animation]!;
    const from = this.lastTimed >= 0 ? this.lastTimed : Math.min(this.frame, a.frames.length - 1);
    const e = from >= 0 && from < a.frames.length ? a.frames[from]!.exitFrame : -1;
    const exit = e >= 0 && e < a.frames.length ? e : -1;
    this.deadline = time;
    this.entered = false;
    if (exit >= 0) {
      this.frame = exit;
      this.exitPath = true;
      this.exitSteps = 0;
      this.exitVisited.clear();
      this.exitVisited.add(exit);
      this.emit(time, 'transition', 'release-exit', this.animation, this.frame);
    } else this.frame = a.frames.length;
  }

  update(now: number): void {
    const floor = this.haveClock ? Math.max(this.clock, this.lastEmitted) : now;
    this.observe(now);
    if (this.paused) return;
    const steps = { count: 0 };
    for (;;) {
      if (this.run(now, floor, steps) || this.paused || this.isRunning || this.queue.length > 0) break;
      const idle = this.idle?.next(this.idleSince, now);
      if (!idle) break;
      const due = Math.max(idle.due, Math.max(this.idleSince, this.lastEmitted));
      if (due > now) break;
      const id = ++this.serial;
      this.prune();
      const record: RequestRecord = {
        id, name: idle.plan.name, kind: 'idle', stateName: idle.plan.stateName ?? null, queuedAtMs: due, status: 'queued', reason: 'none',
        detail: '', failureCode: '', startedAtMs: null, endedAtMs: null,
      };
      this.requests.set(id, record);
      this.plans.set(id, idle.plan);
      this.changed(record);
      this.emit(due, 'queued', '', -1, -1, id);
      if (idle.plan.stateName != null) this.emit(due, 'state', idle.plan.stateName, -1, -1, id);
      this.queue.push(id);
      this.startNext(due, this.previousAnimation, this.previousFrame, this.pendingExit);
      if (++steps.count > UPDATE_STEP_LIMIT) break;
    }
  }

  /** Releases a held animation whose activity finished no later than the current deadline. */
  private releaseDue(a: PlaybackAnimation, now: number, floor: number): boolean {
    const plan = this.activePlan;
    if (this.returning || this.released || !this.activityBegun || !plan?.holdUntilActivityDone || !plan.activity || this.frame >= a.frames.length) return false;
    const r = plan.activity.poll(now, floor);
    if (r === null || r > this.deadline) return false;
    this.release(Math.max(r, this.lastEmitted));
    return true;
  }

  /** The bounded update pump. Returns true when it stopped while a request waits for a later time. */
  private run(now: number, floor: number, steps: { count: number }): boolean {
    while (this.isRunning || this.queue.length > 0) {
      if (++steps.count > UPDATE_STEP_LIMIT) {
        if (this.isRunning) this.failActive(now, 'Per-update transition limit.', RequestFailureCode.updateLimit);
        this.cancelRequests(now, 'failed');
        break;
      }
      if (!this.isRunning) {
        this.startNext(this.deadline, this.previousAnimation, this.previousFrame, this.pendingExit);
        if (!this.isRunning) continue;
      }
      if (this.holding) {
        const activity = this.activePlan?.activity;
        const done = activity ? activity.poll(now, floor) : this.deadline;
        if (done === null) return true;
        const end = Math.max(done, this.deadline);
        if (end > now) {
          this.deadline = end;
          return true;
        }
        this.activityDone = true;
        this.complete(end, -1);
        this.deadline = end;
        continue;
      }
      const a = this.animations[this.animation]!;
      if (this.releaseDue(a, now, floor)) continue;
      if (this.deadline > now) return true;
      const time = this.deadline;
      if (!this.entered) {
        if (++this.transitions > this.transitionLimit) {
          this.failActive(time, 'Total transition limit.', RequestFailureCode.transitionLimit);
          continue;
        }
        if (this.frame >= a.frames.length) {
          if (this.returning) {
            this.returning = this.exitPath = false;
            this.begin(this.destination, 0, time, 'animation');
            continue;
          }
          const activity = this.activePlan?.activity;
          if (!this.activityDone && this.activityBegun && activity) {
            const finished = activity.poll(now, floor);
            if (finished === null) return true;
            if (finished > time) {
              this.deadline = finished;
              continue;
            }
            this.activityDone = true;
          }
          if (this.audioUntil > time) {
            this.deadline = this.audioUntil;
            continue;
          }
          this.previousAnimation = this.animation;
          this.previousFrame = this.lastTimed;
          this.complete(time, this.animation);
          continue;
        }
        const f = a.frames[this.frame]!;
        this.entered = true;
        this.presentedOwn = true;
        if (f.durationMs > 0 || f.hasImages) {
          this.presentedAnimation = this.animation;
          this.presentedFrame = this.frame;
        }
        if (f.durationMs > 0) {
          this.lastTimed = this.frame;
          this.eventAnimation = this.animation;
          this.eventFrame = this.frame;
          this.emit(time, 'frame', this.returning ? 'return' : 'animation', this.animation, this.frame);
          if (!(this.returning && this.silentExit) && this.effectDurationMs) {
            const duration = this.effectDurationMs(this.animation, this.frame);
            if (!Number.isFinite(duration) || duration < 0 || duration > 60_000) {
              this.failActive(time, 'Invalid effect duration.', RequestFailureCode.effectDuration);
              continue;
            }
            this.audioUntil = Math.max(this.audioUntil, time + duration);
          }
        } else this.emit(time, 'control', this.returning ? 'return' : 'animation', this.animation, this.frame);
        this.offset += f.durationMs;
        if (this.deadline > now) return true;
        if (this.releaseDue(a, now, floor)) continue;
      }
      // Leaving the frame (branch draw, exit transition, exit-cycle) happens at its end, also when it was entered in this same pass (RT §2).
      const leave = this.deadline;
      const current = a.frames[this.frame]!;
      let next = this.frame + 1, drew = false;
      if (this.exitPath && current.exitFrame >= 0 && current.exitFrame < a.frames.length) next = current.exitFrame;
      else if (this.exitPath && current.exitFrame !== -2) next = a.frames.length;
      else if (current.branches.length > 0) {
        const sample = this.random.nextPercent();
        drew = true;
        if (!(sample >= 0 && sample < 100)) {
          this.failActive(leave, 'Invalid random sample.', RequestFailureCode.randomSample);
          continue;
        }
        next = branchNext(current.branches, sample, this.frame, a.frames.length);
      }
      if (this.exitPath && next < a.frames.length) {
        if (drew) this.exitVisited.clear();
        const repeated = this.exitVisited.has(next);
        this.exitVisited.add(next);
        if (repeated || ++this.exitSteps > EXIT_PATH_LIMIT) {
          // The native exit-cycle hang is never reproduced: the path ends here and is reported.
          this.emit(leave, 'exit-cycle', `Exit path of ${a.name} ended at frame ${this.frame + 1}.`, this.animation, this.frame);
          next = a.frames.length;
        }
      }
      this.frame = next;
      this.entered = false;
    }
    return false;
  }

  /**
   * The earliest logical time at which `update` has work it has not processed yet, or null (paused, or nothing scheduled): the end of the
   * frame being shown (also on exit paths, returns and held animations), the end of the sound-effect clips a finished animation waits for,
   * the activity's next work while the request holds no animation, while a held animation waits for its activity or after an animation
   * that waits for its activity, and the due time of the next idle request. A value not later than the processed time is work that
   * became due asynchronously. Read-only (Runtime.md §4.7).
   */
  nextDue(): number | null {
    if (this.paused) return null;
    let due: number | null = null;
    const min = (t: number | null | undefined) => {
      if (t != null && (due === null || t < due)) due = t;
    };
    if (this.active !== 0) {
      const activity = this.activePlan?.activity;
      const animationOver = !this.holding && !this.returning && this.animation >= 0 && this.frame >= this.animations[this.animation]!.frames.length;
      const waitsForActivity = !!activity && this.activityBegun && !this.activityDone;
      // A deadline at or before the processed time is pending work (a request started by a call that did not run the pump), unless the
      // pump stopped there because the activity has not finished yet.
      if (this.deadline > this.clock || (!this.holding && !(animationOver && waitsForActivity))) min(this.deadline);
      if (waitsForActivity) {
        const heldAndWaiting = !this.holding && !this.returning && !this.released && !!this.activePlan!.holdUntilActivityDone && this.animation >= 0
          && this.frame < this.animations[this.animation]!.frames.length;
        if (this.holding || animationOver || heldAndWaiting) min(activity!.nextDue?.() ?? null);
      }
    } else if (this.queue.length > 0) min(this.clock);
    else {
      const idle = this.idle?.due?.(this.idleSince) ?? null;
      if (idle !== null) min(Math.max(idle, Math.max(this.idleSince, this.lastEmitted)));
    }
    return due;
  }

  /** Records emitted since the last drain. */
  drainEvents(): TraceRecord[] {
    const result = this.events;
    this.events = [];
    return result;
  }
}

function isTerminal(status: RequestStatus): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
}

/**
 * The branch rule (Runtime.md §5): the first record whose interval contains the sample wins; a winner outside the animation, or no
 * winner, continues with the next frame.
 * @internal
 */
export function branchNext(branches: readonly { readonly target: number; readonly percent: number }[], sample: number, frame: number, frameCount: number): number {
  let s = sample;
  for (const b of branches) {
    if (s < b.percent) return b.target >= 0 && b.target < frameCount ? b.target : frame + 1;
    s -= b.percent;
  }
  return frame + 1;
}
