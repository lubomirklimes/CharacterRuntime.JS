// Translated from CharacterRuntime.NET (MIT).

import type { CharacterAgent } from '../core/index.js';
import type { ScriptValue } from '../basic/values/index.js';
import {
  ScriptInstance, type ScriptContextView, type ScriptExecution, type ScriptFiber, type ScriptObject, type ScriptVariableView,
} from '../basic/execution/index.js';
import type { ScriptArray } from '../basic/execution/storage.js';
import { ParallelBlock } from '../basic/syntax/index.js';
import { CharacterHandle, HostObjectHandle, ResourceHandle, type RequestRecord } from './handles.js';
import { InstancePort, mapError } from './instance-port.js';
import { ScriptHostMisuseError } from './script-host-errors.js';
import type { HostInputQueue } from './script-host-object.js';
import type { ScriptHost } from './script-host.js';
import {
  ScriptExecutionResult, ScriptStartResult, sortedDistinct, type ScriptArrayInfo, type ScriptBindings, type ScriptCallFrame,
  type ScriptContextKind, type ScriptContextState, type ScriptContextWait, type ScriptDebugFrame, type ScriptDebugVariable, type ScriptEvent,
  type ScriptExecutionError, type ScriptExecutionState, type ScriptParallelInfo, type ScriptRaisedEvent, type ScriptSuspendReason,
} from './script-host-types.js';
import { mapFrame } from './instance-port.js';

/**
 * The interpreter objects behind the public inspection snapshots, kept outside the snapshots so that they are never reachable from them
 * (§16.6: results never give access to interpreter storage).
 */
const contextFibers = new WeakMap<ScriptExecutionContext, { readonly owner: ScriptHostInstance; readonly fiber: ScriptFiber }>();
const variableArrays = new WeakMap<ScriptDebugVariable, { readonly owner: ScriptHostInstance; readonly array: ScriptArray }>();

/**
 * A script instance on a `ScriptHost` (CharacterScript.md §3.3, §10.1): module state, the event queue, the executions and the debugger.
 * Nothing runs outside the script host's `advance`, except the synchronous unwinding of a cancellation or of `dispose()`. Script events
 * (§16.4) are reported to `onScriptEvent` as they happen and returned by the next `advance`; `RaiseEvent` calls `onEventRaised`
 * synchronously.
 */
export class ScriptHostInstance {
  /** @internal */
  readonly input: HostInputQueue;
  /** @internal */
  readonly port: InstancePort;
  private engineValue: ScriptInstance | null = null;
  private readonly wrappers = new Map<ScriptExecution, ScriptHostExecution>();
  private disposedFlag = false;

  /**
   * Every script event of §16.4 this instance produces, at the moment it is produced. An error the listener throws is rethrown by the
   * public call that was running, after the script host finished its work.
   */
  onScriptEvent: ((event: ScriptEvent) => void) | null = null;
  /**
   * `RaiseEvent` (§9.5): called synchronously inside the statement. The listener may deliver input (queued) or cancel executions;
   * starting an execution of this instance is refused (`instance-busy`).
   */
  onEventRaised: ((event: ScriptRaisedEvent) => void) | null = null;

  /** @internal */
  constructor(private readonly hostValue: ScriptHost, bindings: ScriptBindings) {
    this.input = hostValue.input;
    this.port = new InstancePort(this, bindings);
  }

  /** @internal */
  attach(engine: ScriptInstance): void {
    this.engineValue = engine;
    this.port.bindHostObjects();
  }

  /** @internal */
  get engine(): ScriptInstance {
    return this.engineValue!;
  }

  /** The script host this instance belongs to. */
  get host(): ScriptHost {
    return this.hostValue;
  }
  /** @internal */
  get scriptHost(): ScriptHost {
    return this.hostValue;
  }

  private liveHost(): ScriptHost {
    if (this.disposedFlag) throw ScriptHostMisuseError.disposed('script instance');
    return this.hostValue;
  }

  /** The instance seed (§11.5). */
  get seed(): bigint | number {
    return this.engine.seed;
  }
  /** `dispose()` ran. */
  get isDisposed(): boolean {
    return this.disposedFlag;
  }
  /** `End` ran or the instance was disposed (§9.7): entries are refused with `instance-ended`. */
  get isEnded(): boolean {
    return this.engine.isEnded;
  }
  /** No execution is active (§3.3). */
  get isIdle(): boolean {
    return this.engine.isIdle;
  }
  /** Report `script-statement` events (§16.4; editors highlight the running statement). */
  get tracing(): boolean {
    return this.engine.tracing;
  }
  set tracing(value: boolean) {
    this.engine.tracing = value;
  }
  /** The executions that have not finished, in start order. */
  get executions(): readonly ScriptHostExecution[] {
    return this.engine.executions.map((e) => this.wrap(e));
  }

  // ---- session API (§10.1)

  /**
   * `instance.run(entry, arguments)` (§10.1): creates an execution of the `Public Sub` `entry`; its first statement runs in the next
   * `advance`. Arguments are positional and/or named (names ignoring case) and are converted to the parameter types as for assignment.
   * Refusals: `instance-ended`, `instance-busy`, `unknown-entry`, `argument-missing`, `argument-unknown`, `argument-type`.
   * @throws ScriptHostMisuseError after `dispose()`; a listener's error.
   */
  run(entry = 'Main', args?: readonly ScriptValue[] | null, named?: readonly { readonly name: string; readonly value: ScriptValue }[] | null): ScriptStartResult {
    const host = this.liveHost();
    if (typeof entry !== 'string') throw ScriptHostMisuseError.argument('The entry is a string.');
    const started = host.operation(() => this.engine.run(entry, args ?? undefined, named ?? undefined));
    if (!started.execution) return new ScriptStartResult(null, sortedDistinct(started.refusals));
    return new ScriptStartResult(this.wrap(started.execution), []);
  }

  /** `instance.reportClick(agent)` (§8.3, §10.1): the player reports a click on the character; host input (§9.3). */
  reportClick(agent: CharacterAgent): void {
    this.report(agent, 'Click');
  }

  /** `instance.reportDoubleClick(agent)`. */
  reportDoubleClick(agent: CharacterAgent): void {
    this.report(agent, 'DoubleClick');
  }

  private report(agent: CharacterAgent, name: string): void {
    this.liveHost();
    this.input.enqueue(() => {
      const handle = this.port.handleOf(agent);
      if (handle) this.deliverEvent(handle, name, []);
    });
  }

  /** @internal Queues an event of an object for the instance's subscriptions (moved in at settle). */
  deliverEvent(source: ScriptObject, name: string, args: readonly ScriptValue[]): void {
    if (this.isDisposed) return;
    this.engine.deliverEvent(source, name, args);
  }

  /**
   * `instance.dispose()` (§9.7, §10.1): as `End` — every execution is cancelled, the queue cleared, the script-owned characters unloaded —
   * then the instance's storage is released. Disposing twice is harmless.
   * @throws a listener's error or a host callback's failure raised while unwinding.
   */
  dispose(): void {
    if (this.disposedFlag) return;
    const host = this.hostValue;
    host.operation(() => {
      try {
        this.engine.dispose();
      } finally {
        this.finishDispose(host);
      }
      host.poll();
    });
  }

  private finishDispose(host: ScriptHost): void {
    this.disposedFlag = true;
    this.port.unbindHostObjects();
    host.remove(this);
  }

  // ---- debugger (§16.2, §16.6)

  /** The instance is suspended at a breakpoint, a step or a pause: the script host does not advance (§9.3 "Paused execution"). */
  get isSuspended(): boolean {
    return !this.isDisposed && this.engine.isSuspended;
  }
  /** The statement the instance is suspended before, or null. */
  get suspendedStatement(): number | null {
    return this.isSuspended ? (this.engine.pausedStatement ?? null) : null;
  }
  /** Why the instance is suspended (§16.6 "Reasons"), or null when it is not. */
  get suspendReason(): ScriptSuspendReason | null {
    return this.isSuspended ? (this.engine.pausedReason ?? null) : null;
  }
  /**
   * `suspendPending` (§16.6): a pause was requested with {@link suspend} and has neither taken effect nor been withdrawn. It takes effect
   * before the next statement any execution of the instance runs, also one started later.
   */
  get suspendPending(): boolean {
    return !this.isDisposed && this.engine.isPauseRequested;
  }
  /** `setBreakpoints(statementIds)`: an execution pauses before such a statement or clause (§16.1 ids). */
  setBreakpoints(statementIds: Iterable<number>): void {
    this.liveHost();
    this.engine.setBreakpoints(statementIds);
  }
  /** The breakpoints set. */
  get breakpoints(): ReadonlySet<number> {
    return this.engine.breakpoints;
  }
  /**
   * `suspend` (§16.6): requests a pause before the next statement any execution of the instance runs ({@link suspendPending}); it is
   * reported by `script-paused` with reason `pause`. Nothing happens while the instance is suspended. Withdraw a pending pause with
   * {@link cancelSuspend}.
   * @throws ScriptHostMisuseError after `dispose()`.
   */
  suspend(): void {
    this.liveHost();
    this.engine.requestPause();
  }
  /**
   * `cancelSuspend` (§16.6): withdraws a pending pause; false when none was pending. It never resumes a suspended instance and changes
   * nothing else (breakpoints, an active step, executions, requests, events, time).
   * @throws ScriptHostMisuseError after `dispose()`.
   */
  cancelSuspend(): boolean {
    this.liveHost();
    return this.engine.cancelPause();
  }
  /** `resume`: continues a suspended instance; the next `advance` continues from T. */
  resume(): void {
    this.liveHost();
    this.engine.continueExecution();
  }
  stepInto(): void {
    this.liveHost();
    this.engine.stepInto();
  }
  stepOver(): void {
    this.liveHost();
    this.engine.stepOver();
  }
  stepOut(): void {
    this.liveHost();
    this.engine.stepOut();
  }

  /**
   * `contexts()` (§16.6): a snapshot of the instance's execution contexts — every unfinished execution in start order, each as its implicit
   * branch followed by the branches of its running `Parallel` in source order, each followed by its nested contexts. A finished branch
   * stays listed (completed, failed or cancelled) while its `Parallel` still runs. Read-only: it changes nothing in the instance.
   * @throws ScriptHostMisuseError after disposal.
   */
  executionContexts(): ScriptExecutionContext[] {
    this.liveHost();
    return this.engine.contexts().map((v) => new ScriptExecutionContext(this, v));
  }

  /**
   * `frames(context)` (§16.6): the frames of a live execution context, innermost first, through the frames of its enclosing contexts,
   * with classified variables; arrays give their metadata (`array`) and no elements (`children` is null). Empty when the context has not
   * started, has finished or no longer exists. Reading frames changes nothing.
   *
   * `frames(execution)`: the call stack of the execution (of its suspended context when the instance is suspended in it, else of its
   * implicit branch), innermost first; arrays also list their first 1,000 elements in `children`. Prefer `frames(context)`, which reads
   * arrays in pages.
   * @throws ScriptHostMisuseError after disposal or for an execution or context of another instance.
   */
  frames(context: ScriptExecutionContext): ScriptDebugFrame[];
  frames(execution: ScriptHostExecution): ScriptDebugFrame[];
  frames(target: ScriptHostExecution | ScriptExecutionContext): ScriptDebugFrame[] {
    this.liveHost();
    if (target instanceof ScriptExecutionContext) {
      const entry = contextFibers.get(target);
      if (entry === undefined || entry.owner !== this) throw ScriptHostMisuseError.argument('The context belongs to another instance.');
      return this.framesOf(entry.fiber, false);
    }
    if (!(target instanceof ScriptHostExecution) || target.instance !== this) {
      throw ScriptHostMisuseError.argument('The execution belongs to another instance.');
    }
    let fiber: ScriptFiber = target.engine.root;
    const paused = this.engine.pausedFiber;
    if (paused && paused.execution === target.engine) fiber = paused;
    return this.framesOf(fiber, true);
  }

  private framesOf(fiber: ScriptFiber, eagerElements: boolean): ScriptDebugFrame[] {
    return this.engine.frames(fiber, eagerElements).map((f) => Object.freeze({
      procedure: f.procedure, statement: f.statement, variables: Object.freeze(f.variables.map((v) => this.variable(v))),
    }));
  }

  /**
   * `moduleVariables()` (§16.6): the module variables in declaration order. By default (`elements: true`, the earlier behavior) arrays also
   * list their first 1,000 elements in `children`; with `elements: false` arrays give their metadata only (read their elements with
   * {@link arrayElements}).
   * @throws ScriptHostMisuseError after disposal.
   */
  moduleVariables(options?: { readonly elements?: boolean }): ScriptDebugVariable[] {
    this.liveHost();
    const eager = options?.elements ?? true;
    return this.engine.moduleVariableViews(eager).map((v) => this.variable(v));
  }

  /**
   * `elements(array, start, count)` (§16.6): at most `count` elements (at most 10,000 per call) of an array variable this instance
   * reported, from the 0-based position `start` in index-tuple order with the last index varying fastest, read from the array's current
   * storage. Each element is named by its index tuple (`(1, 2)`); arrays inside elements give metadata only. Empty when `start` is at or
   * after the element count.
   * @throws ScriptHostMisuseError after disposal; when `variable` is not an array variable of this instance; when `start` or `count` is
   * negative or not an integer.
   */
  arrayElements(variable: ScriptDebugVariable, start: number, count: number): ScriptDebugVariable[] {
    const array = this.arrayOf(variable);
    if (!Number.isSafeInteger(start) || start < 0) throw ScriptHostMisuseError.argument('start is a non-negative integer.');
    if (!(Number.isSafeInteger(count) || count === Number.POSITIVE_INFINITY) || count < 0) {
      throw ScriptHostMisuseError.argument('count is a non-negative integer.');
    }
    return ScriptInstance.elements(array, start, count).map((v) => this.variable(v));
  }

  /**
   * The current metadata of an array variable this instance reported (the array may have changed since the variable was read).
   * @throws ScriptHostMisuseError after disposal or when `variable` is not an array variable of this instance.
   */
  arrayInfo(variable: ScriptDebugVariable): ScriptArrayInfo {
    return arrayInfo(this.arrayOf(variable));
  }

  private arrayOf(variable: ScriptDebugVariable): ScriptArray {
    this.liveHost();
    const entry = typeof variable === 'object' && variable !== null ? variableArrays.get(variable) : undefined;
    if (entry === undefined || entry.owner !== this) throw ScriptHostMisuseError.argument('Not an array variable of this instance.');
    return entry.array;
  }

  /** An immutable public copy of an engine variable view. */
  private variable(v: ScriptVariableView): ScriptDebugVariable {
    const object = v.object;
    const result: ScriptDebugVariable = Object.freeze({
      name: v.name, type: v.type, value: v.scalar ?? null, object: object?.sourceName ?? null,
      children: v.children ? Object.freeze(v.children.map((c) => this.variable(c))) : null,
      category: v.category,
      passing: v.passing === undefined ? null : v.passing === 'byVal' ? 'ByVal' : v.passing === 'byRef' ? 'ByRef' : 'array',
      withEvents: v.withEvents,
      declaration: v.declaration ?? null,
      objectKind: object instanceof CharacterHandle ? 'character' : object instanceof ResourceHandle ? 'resource'
        : object instanceof HostObjectHandle ? 'host-object' : null,
      agent: object instanceof CharacterHandle ? object.agent : null,
      array: v.array ? arrayInfo(v.array) : null,
    });
    if (v.array) variableArrays.set(result, { owner: this, array: v.array });
    return result;
  }

  // ---- internals

  /** @internal */
  wrap(execution: ScriptExecution): ScriptHostExecution {
    let w = this.wrappers.get(execution);
    if (!w) {
      w = new ScriptHostExecution(this, execution);
      this.wrappers.set(execution, w);
    }
    return w;
  }

  /** @internal */
  forget(execution: ScriptExecution): void {
    this.wrappers.delete(execution);
  }

  /** @internal */
  emit(e: ScriptEvent): void {
    const host = this.hostValue;
    host.record(e);
    host.notify(this.onScriptEvent, e);
  }

  /** @internal */
  raise(execution: ScriptHostExecution, name: string, args: readonly ScriptValue[]): void {
    this.hostValue.notify(this.onEventRaised, { execution, name, arguments: args });
  }

  /** @internal `script-request-ended` (§16.4) at the request's own end time. */
  requestEnded(r: RequestRecord): void {
    const request = r.request;
    const status = request.status === 'completed' ? 'completed' : request.status === 'failed' ? 'failed' : 'cancelled';
    const code = request.failureCode;
    this.emit({
      type: 'script-request-ended', timeMs: request.endedAtMs ?? this.hostValue.processedTime, instance: this, execution: r.execution,
      agent: r.character.agent, request, status, code: code === '' ? null : code,
    });
  }
}

function arrayInfo(array: ScriptArray): ScriptArrayInfo {
  const bounds: { readonly lower: number; readonly upper: number }[] = [];
  for (let d = 0; d < array.rank; d++) bounds.push(Object.freeze({ lower: array.lower![d]!, upper: array.upper(d) }));
  return Object.freeze({
    elementType: array.element.name, allocated: array.hasStorage, fixed: array.isFixed, rank: array.rank, bounds: Object.freeze(bounds),
    count: ScriptInstance.elementCount(array),
  });
}

/** An execution (§3.3, §10.1): an entry started by `ScriptHostInstance.run` or an event handler. */
export class ScriptHostExecution {
  private finishedResult: ScriptExecutionResult | null = null;
  private completionPromise: Promise<ScriptExecutionResult> | null = null;
  private resolveCompletion: ((result: ScriptExecutionResult) => void) | null = null;
  /** The execution number (1, 2, … per script host in start order, handlers included). */
  readonly id: number;
  /** The entry point or handler, in its declared spelling. */
  readonly entry: string;
  readonly isHandler: boolean;

  /** @internal */
  constructor(readonly instance: ScriptHostInstance, /** @internal */ readonly engine: ScriptExecution) {
    this.id = engine.id;
    this.entry = engine.entry.name;
    this.isHandler = engine.isHandler;
  }

  /** `running` until the execution finished, then its final state (set when it finished, inside the script host's operation). */
  get state(): ScriptExecutionState {
    return this.finishedResult?.state ?? 'running';
  }
  /** The uncaught error of a failed execution (§12.3). */
  get error(): ScriptExecutionError | null {
    return this.finishedResult?.error ?? null;
  }
  /** The result once the execution has finished; null while it runs. */
  get result(): ScriptExecutionResult | null {
    return this.finishedResult;
  }

  /**
   * The result of the execution (§10.1 `completion`): resolves when the execution finishes inside the script host's `advance` (or a
   * cancel or dispose). Never rejects. The script host never waits for it: the Promise is only the asynchronous form of {@link result}.
   */
  get completion(): Promise<ScriptExecutionResult> {
    if (!this.completionPromise) {
      this.completionPromise = this.finishedResult
        ? Promise.resolve(this.finishedResult)
        : new Promise((resolve) => (this.resolveCompletion = resolve));
    }
    return this.completionPromise;
  }

  /**
   * `execution.cancel()` (§9.6): takes effect at once at T — its requests are cancelled through the runtime, its waits and host calls
   * abandoned — and the execution ends `cancelled`. False when it had already finished or the instance was disposed.
   * @throws a listener's error; a host callback's failure.
   */
  cancel(): boolean {
    const instance = this.instance;
    if (instance.isDisposed || this.finishedResult) return false;
    const host = instance.host;
    return host.operation(() => {
      const cancelled = this.engine.cancel();
      host.poll();
      return cancelled;
    });
  }

  /** @internal */
  finished(): void {
    if (this.finishedResult) return;
    const engine = this.engine;
    const r = new ScriptExecutionResult(engine.status as ScriptExecutionState, engine.error ? mapError(engine.error) : null);
    this.finishedResult = r;
    const resolve = this.resolveCompletion;
    this.resolveCompletion = null;
    resolve?.(r);
  }

  toString(): string {
    return `execution ${this.id} (${this.entry}, ${this.state})`;
  }
}

/**
 * An execution context (§16.6): one cooperative thread of an execution — its implicit branch, or one `Branch` of a running `Parallel` —
 * identified by the execution and the branch path (the statement ids of the enclosing `Branch` clauses, outermost first; empty for the
 * implicit branch), the same `branch` as `script-paused`, `script-error` and `script-statement` carry. A snapshot from
 * `ScriptHostInstance.executionContexts()`: its members never change; pass it to `ScriptHostInstance.frames(context)` to read the live
 * context's frames.
 */
export class ScriptExecutionContext {
  readonly instance: ScriptHostInstance;
  readonly execution: ScriptHostExecution;
  /** The branch path (empty for the implicit branch of the execution). */
  readonly branch: readonly number[];
  readonly kind: ScriptContextKind;
  /** For a branch, the branch path of the context that runs its `Parallel`; null for an implicit branch. */
  readonly parent: readonly number[] | null;
  /** For a branch, its `Parallel`; null otherwise. */
  readonly parallel: ScriptParallelInfo | null;
  readonly state: ScriptContextState;
  /** The blocking point of a `waiting` or `runnable` context; null otherwise. */
  readonly wait: ScriptContextWait | null;
  /** For `wait` = `sleep`, the logical time (ms) the `Sleep` ends; null otherwise. */
  readonly wakeTimeMs: number | null;
  /** The procedure of the innermost frame (declared spelling), or null when the context has no frame. */
  readonly procedure: string | null;
  /** The current statement of the innermost frame, or null when the context has no frame. */
  readonly statement: number | null;
  /** The instance is suspended in this context. */
  readonly isSuspension: boolean;
  /** The call stack, innermost first, through the frames of the enclosing contexts (as `script-error`'s). */
  readonly callStack: readonly ScriptCallFrame[];

  /** @internal */
  constructor(instance: ScriptHostInstance, view: ScriptContextView) {
    const f = view.fiber;
    contextFibers.set(this, { owner: instance, fiber: f });
    this.instance = instance;
    this.execution = instance.wrap(f.execution);
    this.branch = Object.freeze([...f.branchPath]);
    this.kind = f.parent !== undefined ? 'branch' : f.execution.isHandler ? 'handler' : 'execution';
    this.parent = f.parent !== undefined ? Object.freeze([...f.parent.branchPath]) : null;
    const branch = f.branch;
    const block = branch?.syntax.parent;
    this.parallel = branch !== undefined && block instanceof ParallelBlock
      ? Object.freeze({ statement: block.statementId, any: block.isAny, position: f.index + 1 }) : null;
    this.state = view.state;
    this.wait = view.wait ?? null;
    this.wakeTimeMs = view.until ?? null;
    this.procedure = view.procedure ?? null;
    this.statement = view.statement ?? null;
    this.isSuspension = view.isSuspension;
    this.callStack = Object.freeze(view.callStack.map(mapFrame));
    Object.freeze(this);
  }

  /**
   * True when `execution` and `branch` identify this context (for example the `execution` and `branch` of `script-paused`; an absent
   * branch is the implicit branch).
   */
  is(execution: ScriptHostExecution | null | undefined, branch?: readonly number[] | null): boolean {
    const path = branch ?? [];
    return execution === this.execution && path.length === this.branch.length && path.every((b, i) => b === this.branch[i]);
  }

  toString(): string {
    return `execution ${this.execution.id} [${this.branch.join(', ')}] ${this.state}`;
  }
}
