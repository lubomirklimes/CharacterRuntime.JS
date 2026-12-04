// Translated from CharacterRuntime.NET (MIT).

import { ManualClock, type AgentEvent, type AgentHost, type AgentOptions, type AgentRequest } from '../core/index.js';
import { CharacterScript, type ScriptInterfaceDescription } from '../basic/binding/index.js';
import { ScriptLimits, type ScriptSyntaxTree } from '../basic/syntax/index.js';
import { ScriptErrors } from '../basic/values/index.js';
import { ScriptInstance, ScriptStatementBudget, type ScriptFiber } from '../basic/execution/index.js';
import { RequestRecord, type CharacterHandle } from './handles.js';
import { ScriptHostMisuseError } from './script-host-errors.js';
import { HostInputQueue } from './script-host-object.js';
import { ScriptHostInstance, type ScriptHostExecution } from './script-host-instance.js';
import {
  ScriptBindings, ScriptCreateResult, equalsIgnoringAsciiCase, sortedDistinct, type ScriptAdvanceResult, type ScriptCharacterEvent,
  type ScriptEvent, type ScriptInstanceOptions, type ScriptTraceItem,
} from './script-host-types.js';

/** A settle pass the per-advance budget stopped: its round, the stopped instance's position, the progress, and whether it followed a step. */
interface StoppedPass {
  readonly round: readonly ScriptHostInstance[];
  readonly index: number;
  readonly progressed: boolean;
  readonly any: boolean;
  readonly afterStep: boolean;
}

/**
 * The script host (CharacterScript.md §9.3, §10.1 `createScriptHost`): it owns the `AgentHost`'s manual clock and is advanced by the
 * application instead of the agent host. Its state is the processed time T, the instances in creation order and a queue of pending host
 * input. `advance(target)` implements the clock algorithm of §9.3 exactly: it steps the clock to the next `Sleep` deadline, the target,
 * or — only while some execution waits for a request — the agent host's `nextDueTime()` (runtime extension R2, RT §4.7); it never polls
 * in fixed steps. Interpretation is synchronous, statement by statement, inside `advance`; a waiting script never blocks.
 *
 * Determinism: everything the scripts observe is decided inside `advance` from the processed time and the input queue. Request outcomes
 * are read synchronously from the request handles after each runtime call (never from `AgentRequest.completion` Promises), and every
 * asynchronous completion (an `asyncMethod` host call, a click reported from a DOM handler) is host input stamped with the T at which the
 * next `advance` takes it.
 *
 * Ownership: `dispose()` cancels every execution and unloads the characters scripts loaded; the agent host and its other agents are
 * untouched.
 */
export class ScriptHost {
  private instanceList: ScriptHostInstance[] = [];
  /** @internal */
  readonly input = new HostInputQueue();
  private requests: RequestRecord[] = [];
  private runtimeEvents: AgentEvent[] = [];
  private scriptEvents: ScriptEvent[] = [];
  private trace: ScriptTraceItem[] = [];
  private readonly budget = new ScriptStatementBudget(ScriptStatementBudget.defaultLimit);
  /** The settle pass the per-advance budget stopped, continued first by the next `advance`. */
  private stopped: StoppedPass | null = null;
  private executionIds = 0;
  private callIds = 0;
  private operations = 0;
  private listenerFailure: { error: unknown } | null = null;
  private requestSequence = 0;
  private disposed = false;
  private advancing = false;
  private polling = false;
  private runtimeCalled = false;
  private delivered = false;
  private processed: number;

  /** The default per-advance budget in work units (CharacterScript.md §9.3 *Partial advance*, §17). */
  static readonly defaultAdvanceBudget = ScriptStatementBudget.defaultLimit;

  /**
   * Agent options for the characters scripts load with `LoadCharacter` (by id); the script host then makes them start hidden at (0, 0)
   * under the id as name, on the agent host's clock (§8.1). Null: the runtime defaults.
   */
  characterOptions: ((id: string) => Omit<AgentOptions, 'clock'>) | null = null;
  /**
   * A script loaded a character (`LoadCharacter`, §8.1): its agent is now on the agent host. An error the listener throws is rethrown by
   * the public call that was running, after the script host finished its work.
   */
  onCharacterLoaded: ((event: ScriptCharacterEvent) => void) | null = null;
  /** A script-owned character was unloaded (`Unload`, end or disposal of its instance) and removed from the agent host. */
  onCharacterUnloaded: ((event: ScriptCharacterEvent) => void) | null = null;

  /** @internal Test mode of conformance runners (Conformance.md §13.6 `oracle`): the R2 candidate is replaced by T + 1 ms. */
  oracleMode = false;
  /** @internal Called with the events of every `AgentHost.advance` the loop makes (conformance frame sampling). */
  afterRuntimeAdvance: ((events: readonly AgentEvent[]) => void) | null = null;
  /** @internal Called with the runtime events delivered at T between two steps, without a step of the clock. */
  afterRuntimeEvents: ((events: readonly AgentEvent[]) => void) | null = null;
  /** @internal Called after a settle round in which scripts called the runtime, once its events were delivered (frame sampling at T). */
  afterSettleRound: (() => void) | null = null;

  /**
   * Creates the script host of `agentHost`, whose clock must be `clock` (CharacterScript.md §10.1 `createScriptHost(agentHost,
   * manualClock)`). T starts at the clock's time. The script host does not own the agent host.
   * @throws ScriptHostMisuseError when the agent host runs on another clock.
   */
  constructor(readonly agentHost: AgentHost, readonly clock: ManualClock) {
    if (!(clock instanceof ManualClock) || agentHost?.clock !== clock)
      throw ScriptHostMisuseError.argument('The agent host must run on the given manual clock.');
    this.processed = clock.nowMs;
  }

  /** The processed logical time T in milliseconds (§9.3). */
  get processedTime(): number {
    return this.processed;
  }

  /**
   * The work units one `advance` may run over all executions of the script host (§9.3 *Partial advance*, §17; default 1,000,000). Running
   * out fails nothing: the advance returns early with `reachedTarget` false, and the next one continues exactly where it stopped.
   */
  get advanceBudget(): number {
    return this.budget.limit;
  }

  /**
   * Sets `advanceBudget`.
   * @throws ScriptHostMisuseError for a value below 1 (or not an integer) or a change during an advance.
   */
  setAdvanceBudget(value: number): void {
    if (!Number.isInteger(value) || value < 1) throw ScriptHostMisuseError.argument('The advance budget is an integer of at least 1.');
    if (this.advancing) throw ScriptHostMisuseError.operation('The advance budget cannot change during an advance.');
    this.budget.limit = value;
  }

  /** The live instances in creation order. */
  get instances(): readonly ScriptHostInstance[] {
    return [...this.instanceList];
  }
  /** An instance is suspended by the debugger: `advance` does not move T (§9.3 "Paused execution"). */
  get isSuspended(): boolean {
    return this.instanceList.some((i) => i.isSuspended);
  }
  get isDisposed(): boolean {
    return this.disposed;
  }

  // ---- createInstance (§10.1)

  /**
   * `scriptHost.createInstance(tree, bindings, {seed, limits})` (§10.1): validates the script against the bound characters, host objects
   * and interfaces, then creates the instance (module variables and `Static` locals, §17.1). A script with errors, or with members the
   * environment cannot check, is refused with its diagnostics; storage beyond the limits is refused with `limit-exceeded`.
   * @throws ScriptHostMisuseError: the script host is disposed, invalid limits, a bound agent of another agent host, a host object missing a
   *   required member.
   */
  createInstance(tree: ScriptSyntaxTree, bindings: ScriptBindings = new ScriptBindings(), options: ScriptInstanceOptions = {}): ScriptCreateResult {
    if (this.disposed) throw ScriptHostMisuseError.disposed('script host');
    if (!tree || typeof tree !== 'object') throw ScriptHostMisuseError.argument('createInstance needs a syntax tree.');
    if (!(bindings instanceof ScriptBindings)) throw ScriptHostMisuseError.argument('The bindings must be a ScriptBindings.');
    const limits = options.limits ?? null;
    if (limits !== null && !(limits instanceof ScriptLimits)) throw ScriptHostMisuseError.argument('The limits must be ScriptLimits.');
    try {
      (limits ?? ScriptLimits.default).validate();
    } catch (error) {
      throw ScriptHostMisuseError.argument(String((error as Error).message ?? error));
    }
    const snapshot = bindings.clone();
    const agents = this.agentHost.agents;
    for (const { name, agent } of snapshot.characters) {
      if (!agents.includes(agent)) throw ScriptHostMisuseError.argument(`The character bound as '${name}' is not an agent of this script host's agent host.`);
    }
    for (const { name, object } of snapshot.hostObjects) object.checkImplemented(name);
    const interfaces: ScriptInterfaceDescription[] = [];
    for (const d of [...snapshot.interfaces, ...snapshot.hostObjects.map((o) => o.object.interfaceDescription)]) {
      if (!interfaces.some((i) => equalsIgnoringAsciiCase(i.name, d.name))) interfaces.push(d);
    }
    const environment = {
      ...(snapshot.characterDescriptions ? { characters: snapshot.characterDescriptions } : {}),
      ...(snapshot.resourceDescriptions ? { resources: snapshot.resourceDescriptions } : {}),
      interfaces,
      hostCharacters: snapshot.characters.map((c) => c.name),
      hostObjects: snapshot.hostObjects.map((o) => ({ name: o.name, interface: o.object.interfaceDescription.name })),
    };
    const { program, diagnostics } = CharacterScript.bind(tree, environment);
    if (!program.isExecutable) {
      let refusing = diagnostics.filter((d) => d.isError);
      if (refusing.length === 0) refusing = diagnostics.filter((d) => d.code.startsWith('unchecked'));
      return new ScriptCreateResult(null, diagnostics, sortedDistinct(refusing.map((d) => d.code)));
    }
    const instance = new ScriptHostInstance(this, snapshot);
    let created: { readonly instance: ScriptInstance | null | undefined; readonly refusals: readonly string[] };
    try {
      created = ScriptInstance.create(program, instance.port, options.seed ?? 0, limits ?? undefined);
    } catch (error) {
      throw ScriptHostMisuseError.argument(String((error as Error).message ?? error));
    }
    if (!created.instance) return new ScriptCreateResult(null, diagnostics, sortedDistinct(created.refusals));
    created.instance.budget = this.budget;
    instance.attach(created.instance);
    this.instanceList.push(instance);
    return new ScriptCreateResult(instance, diagnostics, []);
  }

  // ---- advance (§9.3)

  /**
   * `scriptHost.advance(target)` (§9.3): settles at T, then, while T < target, moves the clock to the earliest of the target, every `Sleep`
   * deadline after T and — while an execution or branch waits for a request — the agent host's next due time, advances the agent host
   * there and settles. Returns the runtime events and script events in trace order (with the script events produced since the previous
   * call first). While an instance is suspended by the debugger nothing runs, T does not move and `reachedTarget` is false.
   *
   * Host input: the advance takes the input delivered before it began, and the input its own callbacks deliver while it runs.
   *
   * Disposal during the advance (from a listener or host callback): the advance stops at once — the clock and the agent host are not moved
   * further — and returns the events so far with `reachedTarget` false.
   *
   * Partial advance: when the per-advance budget runs out, the advance returns at once — without settling the other instances, taking
   * input or moving the clock — with T ≤ target and `reachedTarget` false. The next advance resets the budget and continues the same settle
   * pass from the stopped instance, so outcomes never depend on how the host splits time into advances.
   * @throws ScriptHostMisuseError for a target before T or not finite, a call from inside an `advance`, a clock moved by someone else, a
   *   disposed script host; a listener's error; a host callback's failure.
   */
  advance(target: number): ScriptAdvanceResult {
    if (this.disposed) throw ScriptHostMisuseError.disposed('script host');
    if (this.advancing) throw ScriptHostMisuseError.operation('advance is not reentrant: host callbacks deliver input instead (CharacterScript.md §9.3).');
    if (typeof target !== 'number' || !Number.isFinite(target) || target < this.processed)
      throw ScriptHostMisuseError.argument('The target must be finite and not before the processed time.');
    if (this.clock.nowMs !== this.processed)
      throw ScriptHostMisuseError.operation('The script host owns the agent host\'s clock: only advance moves it (CharacterScript.md §9.3).');
    this.advancing = true;
    this.operations++;
    this.input.begin();
    let early: boolean;
    try {
      early = this.advanceLoop(target);
    } catch (error) {
      this.input.end();
      this.advancing = false;
      this.endOperation(false);
      throw error;
    }
    this.input.end();
    this.advancing = false;
    if (early || this.disposed) {
      const result = this.drain(false);
      this.endOperationRethrowing();
      return result;
    }
    this.endOperationRethrowing();
    return this.drain(this.processed === target && !this.isSuspended);
  }

  /** The loop of `advance`; true when the budget stopped it (a partial advance). */
  private advanceLoop(target: number): boolean {
    if (this.isSuspended) return false;
    this.budget.reset();
    let lastStep = Number.NaN;
    let progressed = true;
    const afterStep = this.stopped?.afterStep ?? false;
    const settled = this.settle(afterStep);
    if (settled === null) return true;
    if (afterStep) {
      lastStep = this.processed;
      progressed = settled;
    }
    while (this.processed < target && !this.isSuspended && !this.disposed) {
      let t = target;
      for (const instance of this.instanceList) {
        const deadline = instance.engine.nextSleepDeadline(this.processed);
        if (deadline !== null && deadline !== undefined && deadline < t) t = deadline;
      }
      if (this.awaitsRequest) {
        let due = this.oracleMode ? this.oracleCandidate() : this.agentHost.nextDueTime();
        if (due !== null) {
          due = Math.max(due, this.processed);
          // R2 never names T again right after an advance at T unless something was called in between (RT §4.7); asynchronously due
          // work that keeps naming T without any progress is left to the next step.
          const stale = due === this.processed && lastStep === this.processed && !progressed;
          if (!stale && due < t) t = due;
        }
      }
      this.step(t);
      lastStep = t;
      const next = this.settle(true);
      if (next === null) return true;
      progressed = next;
    }
    return false;
  }

  /**
   * The oracle's candidate (Conformance.md §13.6): T + 1 ms instead of R2's future times; work already due at T is still processed at T,
   * as the R2 loop does, so the oracle never delays it.
   */
  private oracleCandidate(): number {
    const due = this.agentHost.nextDueTime();
    if (due !== null && due <= this.processed) return this.processed;
    return this.processed + 1;
  }

  /** One step of the loop: the clock to `t`, the agent host's work due by then, then the requests that became terminal. */
  private step(t: number): void {
    if (t > this.clock.nowMs) this.clock.set(t);
    this.processed = t;
    const events = this.agentHost.advance(t);
    for (const e of events) {
      this.runtimeEvents.push(e);
      this.trace.push({ kind: 'runtime', event: e });
    }
    this.afterRuntimeAdvance?.(events);
    this.poll();
  }

  /**
   * `settle()` at T (§9.3): host input into the instances, then every instance in creation order runs what is runnable, in rounds until
   * nothing is runnable and no input is pending. Returns true when anything happened, or null when the per-advance budget stopped an
   * instance (the pass is kept in `stopped`; a pending stopped pass is continued instead of starting a new one).
   */
  private settle(initial: boolean): boolean | null {
    let afterStep = initial;
    let any = false;
    for (;;) {
      let progressed = false;
      let round: readonly ScriptHostInstance[];
      let from = 0;
      const resume = this.stopped;
      if (resume) {
        // continue the stopped pass exactly: no input is taken and no other instance settles before the stopped one
        this.stopped = null;
        round = resume.round;
        from = resume.index;
        progressed = resume.progressed;
        any = resume.any;
        afterStep = resume.afterStep;
      } else {
        this.poll(); // requests the host or the agent host ended between two calls are observed at T
        for (let action = this.input.take(); action; action = this.input.take()) {
          action();
          progressed = true;
        }
        round = [...this.instanceList];
      }
      for (let i = from; i < round.length; i++) {
        const instance = round[i]!;
        if (instance.isDisposed) continue;
        if (instance.engine.settle()) progressed = true;
        if (instance.engine.isStoppedByBudget) {
          this.stopped = { round, index: i, progressed, any, afterStep };
          return null;
        }
        this.poll();
      }
      if (this.runtimeCalled) {
        this.deliver();
        this.poll();
        this.runtimeCalled = false;
      }
      any = any || progressed;
      if (this.disposed) return any;
      if (!progressed && !this.input.hasItems) {
        // Where the loop used to make a step at T (work due at T while a statement waits for a request), the conformance observer
        // samples now (CF §6.2 frames).
        if (this.delivered && this.awaitsRequest) this.afterSettleRound?.();
        this.delivered = false;
        return any;
      }
    }
  }

  // ---- requests

  /** @internal */
  nextExecutionId(): number {
    return ++this.executionIds;
  }
  /** @internal */
  nextCallNumber(): number {
    return ++this.callIds;
  }

  /** Some execution or branch waits for a request (§9.3: R2 is consulted only then). */
  private get awaitsRequest(): boolean {
    return this.requests.some((r) => r.operation?.isPending ?? false);
  }

  /** @internal */
  track(request: AgentRequest, character: CharacterHandle, instance: ScriptHostInstance, execution: ScriptHostExecution, branch: ScriptFiber,
    statement: number, waitsForStart: boolean): RequestRecord {
    const record = new RequestRecord(++this.requestSequence, request, character, instance, execution, branch, statement, waitsForStart);
    this.requests.push(record);
    return record;
  }

  /** @internal The script's live requests (not yet observed terminal), in submission order. */
  get liveRequests(): readonly RequestRecord[] {
    return [...this.requests];
  }

  /**
   * @internal Observes the script's requests (§8.3): a `PlayState` that started resumes its statement; every request that became terminal
   * is reported (`script-request-ended`, at its own end time, in end-time then submission order) and resolves the statement waiting for it
   * — completed; failed with the error of §12.3; cancelled without error when the cancellation was the owner's own, else 1020. Called
   * after every runtime call the script host makes, so the waits are satisfied in the settle round in which they end. Reads the request
   * handles synchronously; never depends on Promise resolution.
   */
  poll(): void {
    if (this.polling) return;
    this.polling = true;
    try {
      for (;;) {
        const ended: { record: RequestRecord; end: number }[] = [];
        for (const r of this.requests) {
          const end = r.request.endedAtMs;
          if (end !== null) ended.push({ record: r, end });
          else if (r.waitsForStart && r.operation?.isPending && r.request.startedAtMs !== null) r.operation.complete();
        }
        if (ended.length === 0) return;
        ended.sort((a, b) => (a.end !== b.end ? a.end - b.end : a.record.sequence - b.record.sequence));
        for (const { record } of ended) {
          this.requests = this.requests.filter((r) => r !== record);
          ScriptHost.resolve(record);
          record.instance.requestEnded(record);
        }
      }
    } finally {
      this.polling = false;
    }
  }

  /**
   * The runtime events recorded since the last delivery are taken from the agent host (`advance(T)`, which processes only work due at T)
   * after every runtime call and every settle round, so script activity at one logical time can never fill the runtime's bounded event
   * buffer, and the trace keeps execution order.
   */
  private deliver(): void {
    if (this.disposed || this.clock.nowMs !== this.processed) return;
    const events = this.agentHost.advance(this.processed);
    if (events.length === 0) return;
    this.delivered = true;
    for (const e of events) {
      this.runtimeEvents.push(e);
      this.trace.push({ kind: 'runtime', event: e });
    }
    this.afterRuntimeEvents?.(events);
  }

  /** @internal After a runtime call of a script: the call's events are delivered at once, then the script's requests are observed. */
  afterRuntimeCall(): void {
    this.runtimeCalled = true;
    if (!this.polling) this.deliver();
    this.poll();
  }

  private static resolve(r: RequestRecord): void {
    const op = r.operation;
    if (!op || !op.isPending) return;
    const request = r.request;
    switch (request.status) {
      case 'completed':
        op.complete();
        break;
      case 'failed':
        op.fail(ScriptHost.failureNumber(request.failureCode), r.character.sourceName, request.failureCode);
        break;
      default:
        if (r.ownCancel) op.complete();
        else op.fail(ScriptErrors.requestCancelled, r.character.sourceName);
    }
  }

  /** Request failure codes and their errors (§12.3). */
  static failureNumber(code: string): number {
    switch (code) {
      case 'unknown-animation': return 1001;
      case 'unavailable-animation': return 1002;
      case 'invalid-animation': return 1003;
      case 'unknown-state': return 1004;
      case 'state-unusable': return 1005;
      case 'resource': return 1006;
      case 'queue-limit': return 1007;
      case 'update-limit': return 1008;
      case 'transition-limit': return 1009;
      case 'effect-duration': return 1010;
      case 'random-sample': return 1011;
      default: return 1012;
    }
  }

  /** @internal Cancels requests through the runtime as the owner's own cancellation (§9.6), then observes them. */
  cancelOwned(records: readonly RequestRecord[]): void {
    for (const r of records) {
      if (r.request.isTerminal) continue;
      r.ownCancel = true;
      r.request.cancel();
    }
    this.poll();
  }

  // ---- events

  /** @internal */
  record(e: ScriptEvent): void {
    this.scriptEvents.push(e);
    this.trace.push({ kind: 'script', event: e });
  }

  private drain(reachedTarget: boolean): ScriptAdvanceResult {
    const result: ScriptAdvanceResult = {
      runtimeEvents: this.runtimeEvents, scriptEvents: this.scriptEvents, trace: this.trace, processedTime: this.processed,
      reachedTarget: reachedTarget && this.stopped === null,
    };
    this.runtimeEvents = [];
    this.scriptEvents = [];
    this.trace = [];
    return result;
  }

  /** @internal */
  characterLoaded(e: ScriptCharacterEvent): void {
    this.notify(this.onCharacterLoaded, e);
  }
  /** @internal */
  characterUnloaded(e: ScriptCharacterEvent): void {
    this.notify(this.onCharacterUnloaded, e);
  }

  // ---- listeners

  /**
   * @internal Calls the application's listener of a script host or instance event. Host state (request resolution, execution completion,
   * cancellations, completions) is updated before listeners run, and a listener error does not interrupt the script host: the work in
   * progress finishes, then the first such error is rethrown by the public call that was running (`advance`, a dispose, a cancel, a run).
   * Script events not yet returned stay for the next `advance`.
   */
  notify<T>(handler: ((argument: T) => void) | null, argument: T): void {
    if (!handler) return;
    try {
      handler(argument);
    } catch (error) {
      if (!this.listenerFailure) this.listenerFailure = { error };
    }
  }

  /** @internal Runs a public operation of the script host or an instance; a listener error it caused is rethrown at its end. */
  operation<T>(body: () => T): T {
    this.operations++;
    let value: T;
    try {
      value = body();
    } catch (error) {
      this.endOperation(false);
      throw error;
    }
    this.endOperationRethrowing();
    return value;
  }

  private endOperation(normal: boolean): void {
    this.operations--;
    if (this.operations > 0) return;
    if (!normal) this.listenerFailure = null; // the operation's own error propagates instead
  }

  private endOperationRethrowing(): void {
    this.operations--;
    if (this.operations > 0) return;
    const failure = this.listenerFailure;
    if (failure) {
      this.listenerFailure = null;
      throw failure.error;
    }
  }

  /** @internal */
  remove(instance: ScriptHostInstance): void {
    this.instanceList = this.instanceList.filter((i) => i !== instance);
  }

  /**
   * Disposes every instance (§9.7: their executions are cancelled and their script-owned characters unloaded). The agent host and its
   * other agents are untouched. Pending host input is dropped, and input delivered later is ignored. Disposing twice is harmless.
   * @throws a listener's error or a host callback's failure raised while unwinding.
   */
  dispose(): void {
    if (this.disposed) return;
    this.operation(() => {
      try {
        for (const instance of [...this.instanceList]) instance.dispose();
      } finally {
        this.disposed = true;
        this.stopped = null;
        this.input.clear(true);
      }
    });
  }
}
