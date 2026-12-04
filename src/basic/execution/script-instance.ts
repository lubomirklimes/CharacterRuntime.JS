// Translated from CharacterRuntime.NET (MIT).

import {
  BoundAssignment, BoundBinary, BoundBuiltinCall, BoundCallStatement, BoundConversion, BoundDo, BoundDoEvents, BoundElementReference,
  BoundEnd, BoundErase, BoundExit, BoundFieldReference, BoundFor, BoundIf, BoundIntrinsicCall, BoundIs, BoundLiteral, BoundMemberCall,
  BoundNothing, BoundOnError, BoundParallel, BoundProcedureCall, BoundPropertyAssignment, BoundPropertyRead, BoundRaiseEvent,
  BoundReDim, BoundReference, BoundResume, BoundSelect, BoundSet, BoundSleep, BoundUnary, BoundUnload, BoundVariableReference,
  BoundWaitFor, BoundWith, BoundWithReference, type BoundExpression, type BoundExit as BoundExitNode, type BoundProgram,
  type BoundStatement,
} from '../binding/bound-nodes.js';
import { ArrayType, RecordType, ScalarType, type BoundType } from '../binding/bound-types.js';
import type { ObjectMember } from '../binding/members.js';
import type { EventKind, ParameterPassing, ProcedureSymbol, VariableSymbol } from '../binding/symbols.js';
import { ScriptDiagnosticCodes, ScriptLimits } from '../syntax/script-diagnostic.js';
import { ASCII, type SourceSpan } from '../syntax/source-text.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import { ScriptRandom } from '../values/random.js';
import { ScriptScalarType, ScriptValue } from '../values/script-value.js';
import {
  Builtins, ScriptConversions, ScriptOperators, type ScriptBinaryOperator,
} from '../values/value-contracts.js';
import { ScriptStatementBudget, type ScriptEngineHost, type ScriptObject } from './host-port.js';
import { ScriptErrorInfo, type ScriptStackEntry, type ScriptSuspendReason } from './observations.js';
import {
  Activation, BudgetWait, EventWait, ExecutionWait, Flow, Frame, HoldWait, Next, OperationWait, ParallelWait, PauseWait, QueuedEvent,
  ScriptAbort, ScriptEngineMisuse, ScriptExecution, ScriptFiber, ScriptRaisedError, SleepWait, type Resumable, type Wait,
} from './runtime.js';
import {
  Location, Reference, ScriptArray, ScriptRecord, SlotStore, StorageAccount, StorageOps, StorageUnit, slotArray,
  slotObject, slotRecord, slotValue, temporaryCells, type Slot,
} from './storage.js';
import {
  ScriptBranchView, ScriptContextView, ScriptFrameView, ScriptVariableView, type ScriptContextState, type ScriptContextWait,
  type ScriptStepKind, type ScriptVariableCategory,
} from './script-instance-debugger.js';
import { GatherTask, MemberCallTask, PrepareTask, isOrdinary } from './script-instance-expressions.js';
import { CallTask, RootTask, type CallArgument } from './script-instance-calls.js';
import { EraseTask, ReDimTask } from './script-instance-arrays.js';
import { ParallelTask } from './script-instance-parallel.js';
import {
  AssignTask, DoEventsTask, DoTask, ForTask, IfTask, PropertyAssignTask, RaiseEventTask, SelectTask, SetTask, SleepTask, UnloadTask,
  WaitForTask, WithTask,
} from './statement-tasks.js';

/** A designator resolved to its location and the storage unit it belongs to (§9.4). @internal */
export interface Resolved {
  readonly location: Location;
  readonly unit: StorageUnit;
}

/** A position in a prepared designator path (resolution walks it left to right). @internal */
export interface Cursor {
  i: number;
}

/** A named entry argument of `ScriptInstance.run`. */
export interface ScriptNamedArgument {
  readonly name: string;
  readonly value: ScriptValue;
}

/** The result of `ScriptInstance.create`: the instance, or the runtime diagnostics that refused it. */
export interface ScriptInstanceCreation {
  readonly instance: ScriptInstance | undefined;
  readonly refusals: readonly string[];
}

/** The result of `ScriptInstance.run`: the execution, or the sorted refusal codes. */
export interface ScriptRunResult {
  readonly execution: ScriptExecution | undefined;
  readonly refusals: readonly string[];
}

/** Text from the host as a sequence of Unicode scalar values (an unpaired surrogate becomes U+FFFD). */
export function wellFormedText(s: string): string {
  let result: string | undefined;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { i++; continue; }
    }
    result = (result ?? '') + s.substring(from, i) + '�';
    from = i + 1;
  }
  return result === undefined ? s : result + s.substring(from);
}

const MAX_RANK = 8;
const MAX_INSPECTED_ELEMENTS = 1000;
const MAX_ELEMENT_PAGE = 10_000;

/**
 * A script instance (CharacterScript.md §3.3): module variables, the `Static` locals of every procedure, the random generator, the
 * event queue and subscriptions, the executions and their scheduler, the storage accounting of §17.1 and the debugger state. It is the
 * portable engine: it knows the host only through `ScriptEngineHost`. Nothing runs except inside `settle()` (and the synchronous
 * unwinding of `ScriptExecution.cancel()` and `dispose()`), which the host calls from its `advance` (§9.3). There are no timers,
 * Promises or asynchronous callbacks: logical execution is driven only by the host.
 *
 * Execution model: the interpreter walks the bound tree. Every fiber keeps its continuation stack on the heap (`ScriptFiber.tasks`, see
 * `Resumable`); a flat driver loop (`drive`) steps the top task. Expressions and statements that cannot block are evaluated directly
 * (their JavaScript stack depth is bounded by the parser's expression limits); anything that can block — a procedure call, a member
 * call, a blocking statement, a debugger or budget stop — continues as heap tasks. Script recursion, error unwinding and suspension
 * therefore never grow the JavaScript stack, whatever the script; only `Parallel` nests a driver (bounded by the Parallel nesting
 * limit).
 */
export class ScriptInstance {
  /** Elements given eagerly by the legacy views (`frames(fiber)` with eager elements, `moduleVariableViews()`). */
  static readonly maxInspectedElements = MAX_INSPECTED_ELEMENTS;
  /** The largest page `elements` returns (§16.6: at least 1,000). */
  static readonly maxElementPage = MAX_ELEMENT_PAGE;

  /** @internal */ executionList: ScriptExecution[] = [];
  /** @internal */ queue: QueuedEvent[] = [];
  /** The current subscription of every `WithEvents` variable (null: subscribed to nothing). @internal */
  readonly subscriptions = new Map<VariableSymbol, ScriptObject | null>();
  /** The live frames as an intrusive doubly linked list (O(1) per call). @internal */
  liveFramesHead: Frame | undefined;
  /** A host failure (or engine bug) to rethrow from `settle()`. @internal */
  fault: { readonly error: unknown } | undefined;
  /** Bulk work units not yet counted (`work`). @internal */
  pendingWork = 0;
  /** Fibers stopped by the exhausted advance budget, in the order they stopped (innermost first). @internal */
  budgetStopped: ScriptFiber[] = [];
  /** The scheduling round the budget interrupted, and the position of its next fiber; undefined between rounds. */
  private round: ScriptFiber[] | undefined;
  private roundNext = 0;
  private stoppedByBudget = false;
  /** @internal */ endingExecution: ScriptExecution | undefined;
  /** The prepared designator paths of synchronous evaluation (a stack: evaluation is last in, first out). @internal */
  scratch: Slot[] = [];
  /** Expressions that may block (contain a procedure or member call), by node. */
  private readonly blockingCache = new Map<BoundExpression, boolean>();
  private moduleBySlot: (VariableSymbol | undefined)[] | undefined;
  /** @internal */ readonly maxStringLength: number;
  private readonly maxStatementsPerTime: number;

  // debugger state
  /** @internal */ breakpointSet = new Set<number>();
  /** @internal */ pausedFiberStorage: ScriptFiber | undefined;
  /** @internal */ pause: PauseWait | undefined;
  /** @internal */ pauseRequested = false;
  /** @internal */ stepKind: ScriptStepKind = 'none';
  /** @internal */ stepFiber: ScriptFiber | undefined;
  /** @internal */ stepDepth = 0;
  /** The statement the paused fiber is at, or -1. */
  pausedStatement = -1;
  private pausedReasonValue: ScriptSuspendReason = 'breakpoint';
  /** `Parallel` statements that stopped starting their branches because of a suspension (§16.6). */
  private held: ScriptFiber[] = [];

  readonly random: ScriptRandom;
  readonly account: StorageAccount;
  /**
   * The statement budget of the current `advance` (§9.3); the script host replaces it by one budget shared by its instances and resets
   * it at every `advance`.
   */
  budget: ScriptStatementBudget;
  /** Report `script-statement` events (§16.4; editors). */
  tracing = false;
  /** @internal */ readonly moduleSlots: SlotStore;
  /** @internal */ readonly staticSlots: SlotStore;
  private activeExecution: ScriptExecution | undefined;
  private ended = false;
  private disposed = false;

  private constructor(
    readonly program: BoundProgram,
    readonly host: ScriptEngineHost,
    readonly seed: number | bigint,
    readonly limits: ScriptLimits,
  ) {
    this.random = new ScriptRandom(seed);
    this.account = new StorageAccount(limits);
    this.budget = new ScriptStatementBudget(ScriptStatementBudget.defaultLimit);
    this.maxStringLength = limits.maxStringLength;
    this.maxStatementsPerTime = limits.maxStatementsPerTime;
    this.moduleSlots = SlotStore.ofCount(program.moduleVariables.length);
    for (const v of program.moduleVariables) this.moduleSlots.slots[v.slot] = StorageOps.defaultSlot(v.type);
    this.staticSlots = SlotStore.ofCount(program.staticVariables.length);
    for (const v of program.staticVariables) this.staticSlots.slots[v.slot] = StorageOps.defaultSlot(v.type);
    for (const v of program.moduleVariables) if (v.isWithEvents) this.subscriptions.set(v, null);
    this.account.allocate(program.moduleCells, 0);
  }

  /**
   * `createInstance` (§10.1, §17.1): allocates the module variables and every procedure's `Static` locals. Returns no instance with the
   * runtime diagnostic `limit-exceeded` when they need more storage cells than `limits` allow. The program must be executable
   * (`BoundProgram.isExecutable`) and the limits valid: anything else is misuse (thrown).
   */
  static create(program: BoundProgram, host: ScriptEngineHost, seed: number | bigint = 0, limits?: ScriptLimits): ScriptInstanceCreation {
    if (!program.isExecutable) {
      throw new ScriptEngineMisuse('The script has errors or unchecked host members and cannot run (CharacterScript.md §16.3).');
    }
    const checked = limits ?? ScriptLimits.default;
    checked.validate();
    if (program.moduleCells > checked.maxStorageCells) return { instance: undefined, refusals: [ScriptDiagnosticCodes.limitExceeded] };
    return { instance: new ScriptInstance(program, host, seed, checked), refusals: [] };
  }

  /** The execution started by the host or at idle (§3.3: at most one is active), or undefined when the instance is idle. */
  get active(): ScriptExecution | undefined { return this.activeExecution; }
  get isIdle(): boolean { return this.activeExecution === undefined; }
  /** `End` ran or the host disposed the instance (§9.7): entries are refused with `instance-ended`. */
  get isEnded(): boolean { return this.ended; }
  get isDisposed(): boolean { return this.disposed; }
  /** The executions that have not finished, in start order (the active one and the handlers its `DoEvents` runs). */
  get executions(): readonly ScriptExecution[] { return this.executionList; }
  /** The events in the queue (§9.5), oldest first. */
  get queuedEvents(): readonly QueuedEvent[] { return this.queue; }

  // ─────────────────────────────────────────── run ───────────────────────────────────────────

  /**
   * `instance.run(entry, arguments)` (§3.2, §10.1): creates an execution of a `Public Sub`; its first statement runs in the next
   * `settle()`. Arguments are positional and/or named (names ignoring case) and are converted to the parameter types as for assignment
   * (§6.2). Refusals (sorted): `instance-ended`, `instance-busy`, `unknown-entry`, `argument-missing`, `argument-unknown`,
   * `argument-type`.
   */
  run(entry: string, positional?: readonly ScriptValue[], named?: readonly ScriptNamedArgument[]): ScriptRunResult {
    if (this.disposed) throw new ScriptEngineMisuse('The script instance is disposed.');
    if (this.ended) return { execution: undefined, refusals: ['instance-ended'] };
    if (this.activeExecution !== undefined) return { execution: undefined, refusals: ['instance-busy'] };
    const procedure = this.program.entry(entry);
    if (procedure === undefined) return { execution: undefined, refusals: ['unknown-entry'] };
    const codes = new Set<string>();
    const parameters = procedure.parameters;
    const given: (ScriptValue | undefined)[] = new Array<ScriptValue | undefined>(parameters.length).fill(undefined);
    const pos = positional ?? [];
    for (let i = 0; i < pos.length; i++) {
      if (i >= parameters.length) { codes.add('argument-unknown'); break; }
      given[i] = pos[i];
    }
    for (const { name, value } of named ?? []) {
      const index = parameters.findIndex((p) => ASCII.equalsIgnoringCase(p.name, name));
      if (index < 0 || given[index] !== undefined) { codes.add('argument-unknown'); continue; }
      given[index] = value;
    }
    const values: ScriptValue[] = [];
    for (let i = 0; i < parameters.length; i++) {
      const p = parameters[i];
      const value = given[i];
      if (value === undefined) {
        if (p.isOptional && p.defaultValue !== undefined) values.push(p.defaultValue);
        else codes.add('argument-missing');
        continue;
      }
      const converted = p.type instanceof ScalarType ? this.convertForEntry(value, p.type) : undefined;
      if (converted !== undefined) values.push(converted);
      else codes.add('argument-type');
    }
    if (codes.size > 0) return { execution: undefined, refusals: [...codes].sort(ASCII.ordinalCompare) };
    const execution = new ScriptExecution(this, this.host.nextExecutionId(), procedure, values, undefined);
    execution.entryArguments = values.slice();
    execution.root.body = () => new RootTask(execution);
    this.activeExecution = execution;
    this.executionList.push(execution);
    return { execution, refusals: [] };
  }

  /**
   * Host values converted to a parameter type as for assignment (§3.2, §6.2): numbers to any numeric type (error 6 → undefined),
   * Strings and Booleans only to their own type; a String longer than the instance's string limit is refused.
   * @internal
   */
  convertForEntry(value: ScriptValue, type: ScalarType): ScriptValue | undefined {
    const n = value.stringLength;
    if (n !== undefined) return type.scalar === ScriptScalarType.string && n <= this.maxStringLength ? value : undefined;
    if (value.type === type.scalar) return value;
    if (!value.isNumeric || !type.isNumeric) return undefined;
    try {
      return ScriptConversions.toNumeric(value, type.scalar);
    } catch (e) {
      if (e instanceof ScriptRuntimeError) return undefined;
      throw e;
    }
  }

  // ─────────────────────────────────────────── scheduler (§9.3, §9.4) ───────────────────────────────────────────

  /**
   * The instance's part of `settle()` (§9.3) at the host's processed time: starts an event handler when the instance is idle (§9.5),
   * then runs every runnable execution and branch — executions in start order, each execution's branches depth first in source order —
   * each until it reaches an unsatisfied blocking point, in rounds, until nothing is runnable. Returns true when anything ran. Does
   * nothing while the debugger suspends the instance (§9.3 "Paused execution").
   *
   * The advance budget: when `budget` runs out, every running fiber stops before its next statement and `settle()` returns at once with
   * `isStoppedByBudget` set; the next settle after `budget.reset()` continues exactly there (stopped fibers first, innermost first, then
   * the interrupted round). Rethrows a host failure (an error other than `ScriptRuntimeError`).
   */
  settle(): boolean {
    this.stoppedByBudget = false;
    if (this.disposed) return false;
    let progressed = false;
    while (!this.isSuspended) {
      if (this.budget.isExhausted) { this.stoppedByBudget = true; return progressed; }
      if (this.budgetStopped.length > 0) {
        // continue the stopped fibers; fibers that stop again go before those still waiting (they are inner to them)
        const fiber = this.budgetStopped.shift()!;
        const rest = this.budgetStopped;
        this.budgetStopped = [];
        try {
          if (fiber.state === 'waiting' && fiber.wait instanceof BudgetWait) { this.resume(fiber); progressed = true; }
        } finally {
          for (const f of rest) this.budgetStopped.push(f);
        }
        if (this.continueHeld()) progressed = true;
        continue;
      }
      if (this.round === undefined) {
        if (this.activeExecution === undefined && !this.ended && this.tryStartHandler()) progressed = true;
        const runnable: ScriptFiber[] = [];
        for (const e of this.executionList) this.collect(e.root, runnable);
        if (runnable.length === 0) break;
        this.round = runnable;
        this.roundNext = 0;
      }
      const current = this.round;
      if (this.roundNext >= current.length) { this.round = undefined; continue; }
      const next = current[this.roundNext++];
      if (!this.isRunnable(next)) continue;
      this.resume(next);
      progressed = true;
      // a Parallel held by a suspension continues as soon as the branch it was starting has blocked (§16.6)
      this.continueHeld();
    }
    this.round = undefined; // the debugger suspended the instance: its next settle starts a new round, as before
    return progressed;
  }

  /** The last `settle()` returned because the advance budget is exhausted; work may remain. */
  get isStoppedByBudget(): boolean {
    return this.stoppedByBudget;
  }

  /** Stops a fiber before a statement while the advance budget is exhausted. @internal */
  pauseForBudget(fiber: ScriptFiber): Next {
    fiber.throwIfCancelled();
    this.budgetStopped.push(fiber);
    fiber.wait = BudgetWait.instance;
    fiber.state = 'waiting';
    return Next.suspend;
  }

  /** Suspends the fiber at a blocking point until the scheduler resumes it (§9.2). @internal */
  block(fiber: ScriptFiber, wait: Wait): Next {
    // cancelled while running (a host callback cancelled or disposed): the wait it was about to enter is abandoned as a waiting fiber's
    // would be (§9.6: its request is cancelled, its host call receives the cancellation signal), then the fiber unwinds
    if (fiber.cancelRequested || fiber.execution.cancelRequested) {
      wait.abandon();
      fiber.throwIfCancelled();
    }
    fiber.wait = wait;
    fiber.state = 'waiting';
    return Next.suspend;
  }

  private collect(fiber: ScriptFiber, into: ScriptFiber[]): void {
    if (this.isRunnable(fiber)) into.push(fiber);
    const children = fiber.children;
    if (children !== undefined) for (const c of children) this.collect(c, into);
  }

  private isRunnable(f: ScriptFiber): boolean {
    switch (f.state) {
      case 'notStarted': return true;
      case 'waiting': return f.wait!.isSatisfied(this);
      default: return false;
    }
  }

  /** Runs a fiber until it blocks or finishes (synchronously). @internal */
  resume(fiber: ScriptFiber): void {
    if (this.pendingWork !== 0) { this.charge(fiber.execution, this.pendingWork); this.pendingWork = 0; }
    let error: { readonly error: unknown } | undefined;
    if (fiber.state === 'notStarted') {
      fiber.state = 'running';
      const body = fiber.body!;
      fiber.body = undefined; // used once; dropping it releases what it captured
      fiber.tasks.push(body());
    } else {
      fiber.state = 'running';
      fiber.wait = undefined;
      if (fiber.resumeWith !== undefined) {
        error = { error: fiber.resumeWith };
        fiber.resumeWith = undefined;
      } else if (fiber.cancelRequested || fiber.execution.cancelRequested) {
        error = { error: new ScriptAbort(fiber.execution.endRequested) };
      }
    }
    this.drive(fiber, error);
    // bulk work after the fiber's last statement (it blocked or finished) is its own; its next statement checks the limit
    if (this.pendingWork !== 0) { this.charge(fiber.execution, this.pendingWork); this.pendingWork = 0; }
    const f = this.fault;
    if (f !== undefined) { this.fault = undefined; throw f.error; }
  }

  /**
   * The driver of a fiber's heap continuation stack: steps the top task until the fiber blocks or its stack is empty. A failure is
   * delivered to the task that raised it (`fail`), and from there, if rethrown, to the task below.
   */
  private drive(fiber: ScriptFiber, initial: { readonly error: unknown } | undefined): void {
    let pending = initial;
    const tasks = fiber.tasks;
    while (tasks.length > 0) {
      const top = tasks[tasks.length - 1];
      let next: Next;
      if (pending !== undefined) {
        const e = pending.error;
        pending = undefined;
        try {
          next = top.fail(this, e);
        } catch (error) {
          tasks.pop();
          pending = { error };
          continue;
        }
      } else {
        try {
          next = top.step(this);
        } catch (error) {
          pending = { error };
          continue;
        }
      }
      if (next === Next.done) tasks.pop();
      else if (next === Next.suspend) return;
    }
    if (pending !== undefined && this.fault === undefined) this.fault = pending;
  }

  /** Pushes a child task of `fiber`; the caller returns `Next.call`. @internal */
  push(fiber: ScriptFiber, task: Resumable): void {
    fiber.tasks.push(task);
  }

  /** The earliest `Sleep` deadline after `after` among the waiting fibers (§9.3 candidates), or undefined. */
  nextSleepDeadline(after: number): number | undefined {
    let best: number | undefined;
    const visit = (f: ScriptFiber): void => {
      if (f.state === 'waiting' && f.wait instanceof SleepWait) {
        const d = f.wait.deadline;
        if (d > after && (best === undefined || d < best)) best = d;
      }
      if (f.children !== undefined) for (const c of f.children) visit(c);
    };
    for (const e of this.executionList) visit(e.root);
    return best;
  }

  /** True when some fiber waits for a pending host operation (§9.3: R2 is consulted only then). */
  get awaitsOperation(): boolean {
    let found = false;
    const visit = (f: ScriptFiber): void => {
      if (f.state === 'waiting' && f.wait instanceof OperationWait && f.wait.operation.isPending) found = true;
      if (f.children !== undefined) for (const c of f.children) visit(c);
    };
    for (const e of this.executionList) visit(e.root);
    return found;
  }

  /** The kind of the wait a fiber is in, for hosts and tools: what it is blocked on (§9.2), or undefined when it is not waiting. */
  waitKind(fiber: ScriptFiber): 'sleep' | 'operation' | 'event' | 'parallel' | 'handler' | 'budget' | 'debugger' | undefined {
    if (fiber.state !== 'waiting') return undefined;
    const w = fiber.wait;
    if (w instanceof SleepWait) return 'sleep';
    if (w instanceof OperationWait) return 'operation';
    if (w instanceof ParallelWait || w instanceof HoldWait) return 'parallel';
    if (w instanceof ExecutionWait) return 'handler';
    if (w instanceof BudgetWait) return 'budget';
    if (w instanceof PauseWait) return 'debugger';
    return 'event';
  }

  // ─────────────────────────────────────────── executions ───────────────────────────────────────────

  /** @internal */
  finishExecution(execution: ScriptExecution): void {
    const root = execution.root;
    switch (root.outcome) {
      case 'completed': execution.status = 'completed'; break;
      case 'failed': execution.status = 'failed'; break;
      case 'ended': execution.status = 'ended'; break;
      default: execution.status = 'cancelled'; break;
    }
    const failure = root.failure;
    if (failure !== undefined) {
      execution.error = failure.info;
      this.host.observe({ kind: 'error', execution, error: failure.info, handled: false });
    }
    execution.leases.clear();
    const index = this.executionList.indexOf(execution);
    if (index >= 0) this.executionList.splice(index, 1);
    if (this.activeExecution === execution) this.activeExecution = undefined;
    this.host.observe({ kind: 'ended', execution, status: execution.status, error: execution.error });
    this.host.executionFinished(execution);
    if (this.stepFiber !== undefined && this.stepFiber.execution === execution) this.clearStep();
  }

  /** Cancels an execution (§9.6) and the handlers its `DoEvents` runs (innermost first). @internal */
  cancelExecution(execution: ScriptExecution, ended: boolean): void {
    const chain: ScriptExecution[] = [];
    for (let e: ScriptExecution | undefined = execution; e !== undefined && e.status === 'running'; e = e.doEventsChild) {
      e.cancelRequested = true;
      if (ended) e.endRequested = true;
      chain.push(e);
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const e = chain[i];
      if (e.status !== 'running') continue;
      if (!e.started && e.root.state === 'notStarted') {
        e.root.state = 'finished';
        e.root.outcome = 'cancelled';
        this.finishExecution(e);
        continue;
      }
      this.cancelFiber(e.root);
    }
  }

  /**
   * Cancels a fiber: its nested branches first (innermost first), then the fiber. A waiting fiber unwinds at once (its host operation is
   * abandoned); a running fiber at its next statement or blocking point; a fiber waiting for branches or a handler that are still
   * running is resumed when they have finished.
   * @internal
   */
  cancelFiber(fiber: ScriptFiber): void {
    if (fiber.state === 'finished') return;
    fiber.cancelRequested = true;
    if (fiber === this.pausedFiberStorage) this.releaseSuspension();
    if (fiber.children !== undefined) for (const c of fiber.children) this.cancelFiber(c);
    switch (fiber.state) {
      case 'notStarted':
        fiber.state = 'finished';
        fiber.outcome = 'cancelled';
        break;
      case 'waiting': {
        const wait = fiber.wait!;
        if ((wait instanceof ParallelWait || wait instanceof ExecutionWait) && !wait.isSatisfied(this)) break;
        wait.abandon();
        fiber.resumeWith = new ScriptAbort(fiber.execution.endRequested);
        this.resume(fiber);
        break;
      }
      default: break;
    }
  }

  // ─────────────────────────────────────────── events (§9.5) ───────────────────────────────────────────

  /**
   * Host input: the object `source` raised `eventName`. For every `WithEvents` variable currently subscribed to the object whose kind is
   * observed, the event is queued (`script-event-queued`), or dropped when the queue is full (`script-event-dropped`). The script host
   * calls this in `settle`, never inside a running statement (§9.3). Arguments must have the event's types (misuse otherwise).
   */
  deliverEvent(source: ScriptObject, eventName: string, args: readonly ScriptValue[]): void {
    if (this.disposed) throw new ScriptEngineMisuse('The script instance is disposed.');
    if (this.ended) return;
    for (const kind of this.program.observedEvents) {
      if (!ASCII.equalsIgnoringCase(kind.event, eventName)) continue;
      const subscribed = this.subscriptions.get(kind.source);
      if (subscribed === undefined || subscribed === null || subscribed !== source) continue;
      const types = kind.parameterTypes;
      if (args.length !== types.length || args.some((a, i) => !(a instanceof ScriptValue) || a.type !== types[i].scalar)) {
        throw new ScriptEngineMisuse(`The event ${kind.toString()} takes (${types.map((t) => t.name).join(', ')}).`);
      }
      const values = args.slice();
      if (this.queue.length >= this.limits.maxQueuedEvents) {
        this.host.observe({ kind: 'eventQueued', event: kind.event, source, arguments: values, dropped: true });
        continue;
      }
      this.queue.push(new QueuedEvent(kind, source, values));
      this.host.observe({ kind: 'eventQueued', event: kind.event, source, arguments: values, dropped: false });
    }
  }

  /** @internal */
  hasQueued(kind: EventKind): boolean {
    return this.queue.some((e) => e.kind === kind);
  }

  /** @internal */
  take(kind: EventKind): QueuedEvent {
    const index = this.queue.findIndex((e) => e.kind === kind);
    return this.queue.splice(index, 1)[0];
  }

  /** A `Set` of a `WithEvents` variable (§9.5 rebinding): removes its pending events and subscribes to the new object. @internal */
  rebind(variable: VariableSymbol, value: ScriptObject | null): void {
    let i = 0;
    while (i < this.queue.length) {
      const e = this.queue[i];
      if (e.kind.source === variable) {
        this.queue.splice(i, 1);
        this.host.observe({ kind: 'eventRemoved', event: e.kind.event, source: e.source, arguments: e.arguments_, byEnd: false });
      } else {
        i++;
      }
    }
    this.subscriptions.set(variable, value);
  }

  /** When idle: consumes the oldest queued event that has a handler and starts its handler execution (§9.5). */
  private tryStartHandler(): boolean {
    const index = this.queue.findIndex((e) => this.program.handlers.has(e.kind));
    if (index < 0) return false;
    const e = this.queue.splice(index, 1)[0];
    this.activeExecution = this.startHandler(e, undefined);
    return true;
  }

  /** @internal */
  startHandler(e: QueuedEvent, parent: ScriptExecution | undefined): ScriptExecution {
    const handler = this.program.handlers.get(e.kind)!;
    const execution = new ScriptExecution(this, this.host.nextExecutionId(), handler, e.arguments_, parent);
    execution.entryArguments = e.arguments_.slice();
    execution.root.body = () => new RootTask(execution);
    this.executionList.push(execution);
    this.host.observe({
      kind: 'eventTaken', event: e.kind.event, source: e.source, arguments: e.arguments_, execution, byHandler: true, statement: -1,
    });
    return execution;
  }

  // ─────────────────────────────────────────── End and disposal (§9.7) ───────────────────────────────────────────

  /** `End`: ends the instance; the executing execution ends with status `ended`, every other one is cancelled. @internal */
  endInstance(executing: ScriptExecution): void {
    if (this.ended) return;
    this.ended = true;
    this.pauseRequested = false;
    this.endingExecution = executing;
    for (const e of this.executionList.slice()) this.cancelExecution(e, true);
    this.clearQueue();
    this.host.instanceEnded(this);
  }

  private clearQueue(): void {
    for (const e of this.queue) {
      this.host.observe({ kind: 'eventRemoved', event: e.kind.event, source: e.source, arguments: e.arguments_, byEnd: true });
    }
    this.queue = [];
  }

  /**
   * `instance.dispose()` (§9.7, §10.1): as `End` (every execution is cancelled), then the instance's storage is released. Further calls
   * are misuse, except `dispose()` itself and `settle()` (which does nothing). Rethrows a host failure raised while unwinding.
   */
  dispose(): void {
    if (this.disposed) return;
    if (!this.ended) {
      this.ended = true;
      for (const e of this.executionList.slice()) this.cancelExecution(e, false);
      this.clearQueue();
      this.host.instanceEnded(this);
    }
    // waiting fibers were unwound by the cancellation; those that waited for running work are resumed here
    this.pauseRequested = false;
    this.releaseSuspension();
    this.settle();
    this.held = [];
    this.disposed = true;
    this.account.close();
    while (this.liveFramesHead !== undefined) this.frameEnded(this.liveFramesHead);
  }

  // ─────────────────────────────────────────── storage helpers ───────────────────────────────────────────

  /** @internal */
  frameStarted(frame: Frame): void {
    frame.nextLive = this.liveFramesHead;
    if (this.liveFramesHead !== undefined) this.liveFramesHead.previousLive = frame;
    this.liveFramesHead = frame;
  }

  /** @internal */
  frameEnded(frame: Frame): void {
    if (frame.previousLive !== undefined) frame.previousLive.nextLive = frame.nextLive;
    else if (this.liveFramesHead === frame) this.liveFramesHead = frame.nextLive;
    if (frame.nextLive !== undefined) frame.nextLive.previousLive = frame.previousLive;
    frame.nextLive = undefined;
    frame.previousLive = undefined;
  }

  /** The frames of every call in progress. @internal */
  get liveFrames(): Frame[] {
    const list: Frame[] = [];
    for (let f = this.liveFramesHead; f !== undefined; f = f.nextLive) list.push(f);
    return list;
  }

  /**
   * `Unload` (§8.2): every variable, array element and field of the instance that refers to the character becomes `Nothing`; a
   * `WithEvents` variable loses its subscription (its queued events stay).
   * @internal
   */
  clearReferences(target: ScriptObject): void {
    StorageOps.clearObject(this.moduleSlots, target, (index) => {
      const variable = this.program.moduleVariables[index];
      if (variable.isWithEvents) this.subscriptions.set(variable, null);
    });
    StorageOps.clearObject(this.staticSlots, target);
    for (const frame of this.liveFrames) {
      const symbols = frame.procedure.frameSlots;
      for (let i = 0; i < frame.slots.count; i++) if (!symbols[i].isReference) this.clearOne(frame.slots, i, target);
      for (const t of frame.temporaries) StorageOps.clearObject(t, target);
    }
  }

  private clearOne(store: SlotStore, index: number, target: ScriptObject): void {
    const s = store.slots[index];
    if (s === target) store.slots[index] = null;
    else if (s instanceof ScriptRecord) StorageOps.clearObject(s.fields, target);
    else if (s instanceof ScriptArray && s.elements !== undefined) StorageOps.clearObject(s.elements, target);
  }

  // ─────────────────────────────────────────── statements ───────────────────────────────────────────

  /** A value-system or host error at the activation's current statement, with its call stack (§16.4). @internal */
  raise(act: Activation, e: ScriptRuntimeError): ScriptRaisedError {
    return new ScriptRaisedError(new ScriptErrorInfo(
      e.number, wellFormedText(e.errorDescription), wellFormedText(e.source ?? ''), act.statement, act.fiber.branchPath, act.fiber.callStack()));
  }

  /** @internal */
  fatal(act: Activation, number: number): ScriptRaisedError {
    return new ScriptRaisedError(
      new ScriptErrorInfo(number, ScriptErrors.describe(number), '', act.statement, act.fiber.branchPath, act.fiber.callStack()), true);
  }

  /**
   * Counts one statement (also a loop iteration) as one work unit, plus the bulk work done since the previous statement: at most
   * `maxStatementsPerTime` units per execution at one logical time (error 1050, which fails only this execution), and the units are
   * taken from the advance budget, which never fails anything.
   * @internal
   */
  countStatement(act: Activation): void {
    const units = 1 + this.pendingWork;
    this.pendingWork = 0;
    if (this.charge(act.fiber.execution, units)) throw this.fatal(act, ScriptErrors.limitExceeded);
  }

  /**
   * Adds work units to an execution's count at the current logical time and to the advance budget; true when the execution is over its
   * per-time limit.
   * @internal
   */
  charge(execution: ScriptExecution, units: number): boolean {
    const now = this.host.now;
    if (now !== execution.counterTime) { execution.counterTime = now; execution.statementsAtTime = 0; }
    execution.statementsAtTime += units;
    this.budget.take(units);
    return execution.statementsAtTime > this.maxStatementsPerTime;
  }

  /**
   * Bulk work of one operation on `n` array elements, record cells or string scalar values (§17 work units): ⌊n / 1,024⌋ units,
   * counted with the next statement of the fiber (or when it stops running).
   * @internal
   */
  work(n: number): void {
    if (n >= 1024) this.pendingWork += Math.floor(n / 1024);
  }

  /**
   * A loop header evaluated again: counts as a statement and honours cancellation, so an empty loop cannot run forever. True when the
   * advance budget is exhausted: the caller must pause (`pauseForBudget`) and count the statement when it resumes.
   * @internal
   */
  loopIteration(act: Activation, loop: BoundStatement): boolean {
    act.statement = loop.id;
    act.fiber.throwIfCancelled();
    if (this.budget.isExhausted) return true;
    this.countStatement(act);
    return false;
  }

  /**
   * A clause header (`ElseIf`, `Else`, `Case`, `Case Else`, `Branch`): it has its own statement id (§16.1) for breakpoints and error
   * positions. True when the debugger paused the fiber (the caller returns `Next.suspend`).
   * @internal
   */
  clause(act: Activation, id: number): boolean {
    if (id < 0) return false;
    act.statement = id;
    if (this.debuggerActive) return this.checkpoint(act, id);
    return false;
  }

  /** Executes a statement that cannot block directly and returns its flow, or pushes its task and returns undefined. @internal */
  execute(act: Activation, statement: BoundStatement): Flow | undefined {
    const fiber = act.fiber;
    if (statement instanceof BoundAssignment) {
      const a = statement;
      if (this.mayBlock(a.target) || this.mayBlock(a.value)) { this.push(fiber, new AssignTask(act, a)); return undefined; }
      const base = this.scratch.length;
      try {
        this.prepareSync(act, a.target);
        if (a.isArrayCopy) {
          const sourceReference = a.value as BoundReference;
          const sourceBase = this.scratch.length;
          this.prepareSync(act, sourceReference);
          const source = slotArray(this.resolveScratch(act, sourceReference, sourceBase).location.slot);
          const target = this.resolveScratch(act, a.target, base);
          this.assignArray(slotArray(target.location.slot), source);
          return Flow.normal;
        }
        const value = this.evaluateExpression(act, a.value);
        const location = this.resolveScratch(act, a.target, base).location;
        const type = a.target.type;
        if (type instanceof ScalarType && type.scalar !== ScriptScalarType.string && value instanceof ScriptValue) {
          location.slot = value; // a non-string scalar: no string data changes (§17.1)
        } else {
          this.write(location, type, value);
        }
        return Flow.normal;
      } finally {
        this.scratch.length = base;
      }
    }
    if (statement instanceof BoundCallStatement) {
      if (this.mayBlock(statement.call)) { this.push(fiber, this.makeEvalTask(act, statement.call)); return undefined; }
      this.evaluateExpression(act, statement.call);
      return Flow.normal;
    }
    if (statement instanceof BoundSet) {
      const s = statement;
      if (this.mayBlock(s.target) || this.mayBlock(s.value)) { this.push(fiber, new SetTask(act, s)); return undefined; }
      const base = this.scratch.length;
      try {
        this.prepareSync(act, s.target);
        const value = this.evaluateExpression(act, s.value);
        this.writeObject(this.resolveScratch(act, s.target, base).location, slotObject(value), true);
        return Flow.normal;
      } finally {
        this.scratch.length = base;
      }
    }
    if (statement instanceof BoundExit) return this.executeExit(act, statement);
    if (statement instanceof BoundOnError) {
      act.mode = statement.mode;
      act.label = statement.mode === 'GoTo' ? statement.label : undefined;
      fiber.err.clear();
      return Flow.normal;
    }
    if (statement instanceof BoundResume) {
      // only in an active handler (error 20 otherwise); clears Err
      if (!act.inHandler) throw new ScriptRuntimeError(ScriptErrors.resumeWithoutError);
      act.inHandler = false;
      fiber.err.clear();
      return statement.label === undefined ? new Flow('resumeNext') : new Flow('jump', statement.label);
    }
    if (statement instanceof BoundEnd) {
      this.endInstance(fiber.execution);
      throw new ScriptAbort(true);
    }
    let task: Resumable;
    if (statement instanceof BoundIf) task = new IfTask(act, statement);
    else if (statement instanceof BoundFor) task = new ForTask(act, statement);
    else if (statement instanceof BoundDo) task = new DoTask(act, statement);
    else if (statement instanceof BoundSelect) task = new SelectTask(act, statement);
    else if (statement instanceof BoundWith) task = new WithTask(act, statement);
    else if (statement instanceof BoundParallel) task = new ParallelTask(act, statement);
    else if (statement instanceof BoundReDim) task = new ReDimTask(act, statement);
    else if (statement instanceof BoundErase) task = new EraseTask(act, statement);
    else if (statement instanceof BoundPropertyAssignment) task = new PropertyAssignTask(act, statement);
    else if (statement instanceof BoundRaiseEvent) task = new RaiseEventTask(act, statement);
    else if (statement instanceof BoundSleep) task = new SleepTask(act, statement);
    else if (statement instanceof BoundWaitFor) task = new WaitForTask(act, statement);
    else if (statement instanceof BoundUnload) task = new UnloadTask(act, statement);
    else if (statement instanceof BoundDoEvents) task = new DoEventsTask(act);
    else throw new Error(`CharacterScript: unknown bound statement ${statement.constructor.name}.`);
    this.push(fiber, task);
    return undefined;
  }

  /** @internal */
  executeExit(act: Activation, e: BoundExitNode): Flow {
    switch (e.kind) {
      case 'do': return EXIT_DO;
      case 'for': return EXIT_FOR;
      default:
        // §12.2: Exit Sub/Function clears Err only when a handler was active
        if (act.inHandler) { act.fiber.err.clear(); act.inHandler = false; }
        return EXIT_SCOPE;
    }
  }

  // ─────────────────────────────────────────── expressions (§6, §6.8) ───────────────────────────────────────────
  //
  // An expression evaluates, operands left to right (§6.8), to a Slot: a scalar, an object (null for `Nothing`) or a record. A record
  // read from a designator is the live record of that location (assignment copies it, §5.3). Expressions the binder folded carry their
  // value. An expression that contains no procedure or member call cannot block and is evaluated directly (`eval`); any other is
  // evaluated by heap tasks (`evalOrPush`), so a fiber can suspend anywhere inside it.

  /** True when evaluating the expression may block (it contains a procedure or member call). @internal */
  mayBlock(e: BoundExpression): boolean {
    if (e.constant !== undefined) return false;
    if (e instanceof BoundVariableReference || e instanceof BoundLiteral) return false;
    const cached = this.blockingCache.get(e);
    if (cached !== undefined) return cached;
    const b = this.computeBlocking(e);
    this.blockingCache.set(e, b);
    return b;
  }

  private computeBlocking(e: BoundExpression): boolean {
    if (e instanceof BoundProcedureCall || e instanceof BoundMemberCall) return true;
    if (e instanceof BoundConversion) return this.mayBlock(e.operand);
    if (e instanceof BoundUnary) return this.mayBlock(e.operand);
    if (e instanceof BoundBinary) return this.mayBlock(e.left) || this.mayBlock(e.right);
    if (e instanceof BoundIs) return this.mayBlock(e.left) || this.mayBlock(e.right);
    if (e instanceof BoundBuiltinCall) return e.arguments_.some((a) => this.mayBlock(a));
    if (e instanceof BoundIntrinsicCall) return e.arguments_.some((a) => a !== undefined && this.mayBlock(a));
    if (e instanceof BoundPropertyRead) return this.mayBlock(e.target);
    if (e instanceof BoundElementReference) return this.mayBlock(e.array) || e.indexes.some((i) => this.mayBlock(i));
    if (e instanceof BoundFieldReference) return this.mayBlock(e.record);
    return false;
  }

  /** Evaluates an expression that cannot block (`mayBlock` false), directly. @internal */
  evaluateExpression(act: Activation, e: BoundExpression): Slot {
    // literals and folded constants are checked against a lowered string length limit where evaluated
    if (e.constant !== undefined) return this.checkLength(e.constant);
    if (e instanceof BoundVariableReference) return this.variableLocation(act.frame, e.variable).slot;
    if (e instanceof BoundBinary) {
      const left = slotValue(this.evaluateExpression(act, e.left));
      const right = slotValue(this.evaluateExpression(act, e.right));
      return this.binary(e.op, left, right);
    }
    if (e instanceof BoundLiteral) return this.checkLength(e.value);
    if (e instanceof BoundConversion) return this.conversion(e, slotValue(this.evaluateExpression(act, e.operand)));
    if (e instanceof BoundElementReference || e instanceof BoundFieldReference) {
      const base = this.scratch.length;
      try {
        this.prepareSync(act, e);
        return this.resolveScratch(act, e, base).location.slot;
      } finally {
        this.scratch.length = base;
      }
    }
    if (e instanceof BoundNothing) return null;
    if (e instanceof BoundWithReference) return this.resolveScratch(act, e, this.scratch.length).location.slot;
    if (e instanceof BoundUnary) return this.unary(e.op, slotValue(this.evaluateExpression(act, e.operand)));
    if (e instanceof BoundIs) {
      const left = slotObject(this.evaluateExpression(act, e.left));
      const right = slotObject(this.evaluateExpression(act, e.right));
      return ScriptValue.boolean(left === right);
    }
    if (e instanceof BoundBuiltinCall) {
      const args: ScriptValue[] = [];
      for (const a of e.arguments_) args.push(slotValue(this.evaluateExpression(act, a)));
      return this.builtin(e, args);
    }
    if (e instanceof BoundIntrinsicCall) {
      const base = this.scratch.length;
      try {
        const values: Slot[] = [];
        if (e.intrinsic === 'lBound' || e.intrinsic === 'uBound') {
          this.prepareSync(act, e.arguments_[0]!);
          const path = this.scratch.slice(base);
          const d = e.arguments_[1];
          if (d !== undefined) values.push(this.evaluateExpression(act, d));
          return this.intrinsic(act, e, values, path);
        }
        if (e.intrinsic === 'rnd' || e.intrinsic === 'errClear' || e.intrinsic === 'errNumber' || e.intrinsic === 'errSource'
          || e.intrinsic === 'errDescription' || e.name !== undefined) {
          return this.intrinsic(act, e, [], []);
        }
        for (const a of e.arguments_) if (a !== undefined) values.push(this.evaluateExpression(act, a));
        return this.intrinsic(act, e, values, []);
      } finally {
        this.scratch.length = base;
      }
    }
    if (e instanceof BoundPropertyRead) return this.propertyRead(act, e, this.evaluateExpression(act, e.target));
    throw new Error(`CharacterScript: the expression ${e.constructor.name} cannot be evaluated directly.`);
  }

  /**
   * Evaluates an expression: directly into `fiber.acc` (returns false), or by pushing its task (returns true; the task leaves the value
   * in `fiber.acc` and the caller returns `Next.call`).
   * @internal
   */
  evalOrPush(act: Activation, e: BoundExpression): boolean {
    if (!this.mayBlock(e)) { act.fiber.acc = this.evaluateExpression(act, e); return false; }
    this.push(act.fiber, this.makeEvalTask(act, e));
    return true;
  }

  /** @internal */
  makeEvalTask(act: Activation, e: BoundExpression): Resumable {
    if (e instanceof BoundProcedureCall) return new CallTask(act, e);
    if (e instanceof BoundMemberCall) return new MemberCallTask(act, e);
    let operands: BoundExpression[] = [];
    if (e instanceof BoundConversion) operands = [e.operand];
    else if (e instanceof BoundUnary) operands = [e.operand];
    else if (e instanceof BoundBinary) operands = [e.left, e.right];
    else if (e instanceof BoundIs) operands = [e.left, e.right];
    else if (e instanceof BoundBuiltinCall) operands = [...e.arguments_];
    else if (e instanceof BoundIntrinsicCall) {
      if (e.intrinsic === 'lBound' || e.intrinsic === 'uBound') {
        this.pathExpressions(e.arguments_[0]!, operands);
        const pathCount = operands.length;
        const d = e.arguments_[1];
        if (d !== undefined) operands.push(d);
        return new GatherTask(act, e, operands, pathCount);
      }
      for (const a of e.arguments_) if (a !== undefined) operands.push(a);
    } else if (e instanceof BoundPropertyRead) operands = [e.target];
    else this.pathExpressions(e, operands);
    return new GatherTask(act, e, operands, 0);
  }

  /** The value of an expression whose operands were evaluated by a `GatherTask` (heap evaluation). @internal */
  finishGathered(act: Activation, e: BoundExpression, values: readonly Slot[], pathCount: number): Slot {
    if (e instanceof BoundConversion) return this.conversion(e, slotValue(values[0]));
    if (e instanceof BoundUnary) return this.unary(e.op, slotValue(values[0]));
    if (e instanceof BoundBinary) return this.binary(e.op, slotValue(values[0]), slotValue(values[1]));
    if (e instanceof BoundIs) return ScriptValue.boolean(slotObject(values[0]) === slotObject(values[1]));
    if (e instanceof BoundBuiltinCall) return this.builtin(e, values.map(slotValue));
    if (e instanceof BoundIntrinsicCall) {
      if (e.intrinsic === 'lBound' || e.intrinsic === 'uBound') {
        return this.intrinsic(act, e, values.slice(pathCount), values.slice(0, pathCount));
      }
      return this.intrinsic(act, e, values, []);
    }
    if (e instanceof BoundPropertyRead) return this.propertyRead(act, e, values[0]);
    return this.resolvePath(act, e, values).location.slot;
  }

  /** @internal */
  conversion(c: BoundConversion, v: ScriptValue): ScriptValue {
    return c.kind === 'numeric' ? ScriptConversions.toNumeric(v, c.target.scalar) : this.checkLength(ScriptConversions.explicit(v, c.target.scalar));
  }

  /** @internal */
  unary(op: 'negate' | 'not', v: ScriptValue): ScriptValue {
    return op === 'negate' ? ScriptOperators.negate(v) : ScriptOperators.not(v);
  }

  /** @internal */
  binary(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
    switch (op) {
      case 'add': case 'subtract': case 'multiply': case 'divide': case 'integerDivide': case 'modulo':
        return ScriptOperators.arithmetic(op, left, right);
      case 'power': return ScriptOperators.power(left, right);
      case 'concatenate': {
        const result = this.checkLength(ScriptOperators.concatenate(left, right));
        this.work(stringWork(result));
        return result;
      }
      case 'equal': case 'notEqual': case 'less': case 'greater': case 'lessOrEqual': case 'greaterOrEqual':
        return ScriptOperators.compare(op, left, right);
      default: return ScriptOperators.logical(op, left, right);
    }
  }

  /** @internal */
  builtin(call: BoundBuiltinCall, args: readonly ScriptValue[]): ScriptValue {
    const result = this.checkLength(Builtins.evaluate(call.fn, args));
    // a string built-in is one bulk operation (§17 work units): the result's length plus the length of every string argument, in scalar
    // values, summed before ⌊n / 1,024⌋ is taken. The UTF-16 length bounds the scalar length, so short totals cost nothing.
    const r = result.stringValue;
    let units = r?.length ?? 0;
    for (const a of args) units += a.stringValue?.length ?? 0;
    if (units >= 1024) {
      let n = result.stringLength ?? 0;
      for (const a of args) n += a.stringLength ?? 0;
      this.work(n);
    }
    return result;
  }

  /** @internal */
  propertyRead(act: Activation, read: BoundPropertyRead, target: Slot): Slot {
    const object = slotObject(target);
    if (object === null) throw new ScriptRuntimeError(ScriptErrors.objectNotSet);
    const value = this.host.getProperty(act.context, object, read.member);
    return this.checkLength(value);
  }

  /** The string length limit when the host lowered it (§17: error 14). The value system enforces the default itself. @internal */
  checkLength(value: ScriptValue): ScriptValue {
    if (this.maxStringLength < 65536) {
      const s = value.stringValue;
      if (s !== undefined && s.length > this.maxStringLength && value.stringLength! > this.maxStringLength) {
        throw new ScriptRuntimeError(ScriptErrors.outOfStringSpace);
      }
    }
    return value;
  }

  /**
   * An intrinsic with its evaluated arguments (`values`: the written arguments in order; `path`: the prepared array designator of
   * `LBound`/`UBound`).
   * @internal
   */
  intrinsic(act: Activation, call: BoundIntrinsicCall, values: readonly Slot[], path: readonly Slot[]): Slot {
    const err = act.fiber.err;
    switch (call.intrinsic) {
      case 'rnd': return this.random.nextSingle();
      case 'randomize':
        if (call.arguments_[0] !== undefined) this.random.reseed(slotValue(values[0]).longValue ?? 0);
        else this.random.reseed(this.seed);
        return null;
      case 'lBound': case 'uBound': {
        const dimension = call.arguments_[1] !== undefined ? slotValue(values[0]).longValue ?? 0 : 1;
        const array = slotArray(this.resolvePath(act, call.arguments_[0]!, path).location.slot);
        if (!array.hasStorage || dimension < 1 || dimension > array.rank) throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
        return ScriptValue.long(call.intrinsic === 'lBound' ? array.lower![dimension - 1] : array.upper(dimension - 1));
      }
      case 'loadCharacter': return this.hostObjectResult(this.host.loadCharacter(act.context, call.name!));
      case 'hostCharacter': return this.hostObjectResult(this.host.hostCharacter(act.context, call.name!));
      case 'hostObject': return this.hostObjectResult(this.host.hostObject(act.context, call.name!, call.interface_!));
      case 'loadResource': return this.hostObjectResult(this.host.loadResource(act.context, call.name!));
      case 'loadResString': return this.checkLength(ScriptValue.string(wellFormedText(this.host.loadResString(act.context, call.name!))));
      case 'errNumber': return ScriptValue.long(err.number);
      case 'errDescription': return ScriptValue.string(err.description);
      case 'errSource': return ScriptValue.string(err.source);
      case 'errClear': err.clear(); return null;
      case 'errRaise': {
        // the written arguments in order: number[, source[, description]] (an omitted middle argument is not evaluated)
        let k = 0;
        const number = slotValue(values[k++]).longValue ?? 0;
        let source = '';
        let description = '';
        if (call.arguments_.length > 1 && call.arguments_[1] !== undefined) source = slotValue(values[k++]).stringValue ?? '';
        if (call.arguments_.length > 2 && call.arguments_[2] !== undefined) description = slotValue(values[k]).stringValue ?? '';
        if (number < 1 || number > 65535) throw new ScriptRuntimeError(ScriptErrors.invalidProcedureCall);
        throw new ScriptRuntimeError(number, description, source);
      }
    }
  }

  private hostObjectResult(o: ScriptObject): Slot {
    if (o === null || typeof o !== 'object' || o instanceof ScriptValue || o instanceof ScriptRecord || o instanceof ScriptArray
      || o instanceof Reference) {
      throw new ScriptEngineMisuse('The host returned something that is not an object handle.');
    }
    return o;
  }

  // ─────────────────────────────────────────── object members (§8.3, §10.2) ───────────────────────────────────────────

  /** An ordinary operation (§9.4) leases its object: requests, property writes, `DismissBalloon` and host methods. @internal */
  static isOrdinary(member: ObjectMember): boolean {
    return isOrdinary(member);
  }

  /**
   * Leases a character or host object to the branch (§9.4): free, held by this branch or by an enclosing one (which passes it in), or
   * error 1030 when another branch of the execution holds it.
   * @internal
   */
  lease(fiber: ScriptFiber, target: ScriptObject): void {
    const holder = fiber.execution.leases.get(target)?.holder;
    if (holder !== undefined && holder !== fiber && !holder.isAncestor(fiber)) {
      throw new ScriptRuntimeError(ScriptErrors.objectBusy, undefined, target.sourceName);
    }
    fiber.execution.leases.set(target, { target, holder: fiber });
  }

  /** Prepares a designator: directly into `fiber.path` (returns false), or by pushing a `PrepareTask` (returns true). @internal */
  prepareOrPush(act: Activation, reference: BoundExpression): boolean {
    if (reference instanceof BoundVariableReference || reference instanceof BoundWithReference) { act.fiber.path = []; return false; }
    if (!this.mayBlock(reference)) {
      const base = this.scratch.length;
      try {
        this.prepareSync(act, reference);
        act.fiber.path = this.scratch.slice(base);
      } finally {
        this.scratch.length = base;
      }
      return false;
    }
    this.push(act.fiber, new PrepareTask(act, this, reference));
    return true;
  }

  // ─────────────────────────────────────────── designators (§6.8, §7.4) ───────────────────────────────────────────
  //
  // A designator is prepared, then resolved. Preparing evaluates the parts that are expressions, left to right: array indexes (each
  // completely, in source order) and a record value that is not itself a designator (a function result). Nothing is checked yet:
  // resolving checks the bounds, after the right-hand side of an assignment (§6.8). The prepared values form the designator's path.

  /** The expressions of a designator's path in evaluation order (heap evaluation). @internal */
  pathExpressions(e: BoundExpression, into: BoundExpression[]): void {
    if (e instanceof BoundElementReference) {
      this.pathExpressions(e.array, into);
      for (const i of e.indexes) into.push(i);
    } else if (e instanceof BoundFieldReference) {
      if (e.record instanceof BoundReference) this.pathExpressions(e.record, into);
      else into.push(e.record);
    }
  }

  /** Prepares a designator whose path cannot block, appending its path to `scratch`. @internal */
  prepareSync(act: Activation, e: BoundExpression): void {
    if (e instanceof BoundElementReference) {
      this.prepareSync(act, e.array);
      for (const index of e.indexes) {
        const v = this.evaluateExpression(act, index);
        this.scratch.push(v);
      }
    } else if (e instanceof BoundFieldReference) {
      if (e.record instanceof BoundReference) this.prepareSync(act, e.record);
      else {
        const v = this.evaluateExpression(act, e.record);
        this.scratch.push(v);
      }
    }
  }

  /**
   * Resolves a prepared designator: error 9 for an index outside the bounds, a wrong number of indexes or an array without storage
   * (§5.2). With `locks`, collects the arrays whose elements the designator passes through (§5.2 locking).
   * @internal
   */
  resolve(act: Activation, e: BoundExpression, path: readonly Slot[], cursor: Cursor, locks: ScriptArray[] | undefined): Resolved {
    if (e instanceof BoundVariableReference) return this.variable(act.frame, e.variable);
    if (e instanceof BoundElementReference) {
      const array = this.resolve(act, e.array, path, cursor, locks);
      const storage = slotArray(array.location.slot);
      const flat = flatIndex(storage, path, cursor.i, e.indexes.length);
      cursor.i += e.indexes.length;
      locks?.push(storage);
      return { location: new Location(storage.elements!, flat), unit: array.unit };
    }
    if (e instanceof BoundFieldReference) {
      if (e.record instanceof BoundReference) {
        const record = this.resolve(act, e.record, path, cursor, locks);
        return { location: new Location(slotRecord(record.location.slot).fields, e.field.index), unit: record.unit };
      }
      const value = slotRecord(path[cursor.i]);
      cursor.i++;
      return { location: new Location(value.fields, e.field.index), unit: new StorageUnit(value.fields, -1) };
    }
    if (e instanceof BoundWithReference) {
      const holder = act.frame.withs;
      const h = holder.slots[e.slot];
      if (h instanceof Reference) return { location: h.location, unit: h.unit };
      return { location: new Location(holder, e.slot), unit: new StorageUnit(holder, e.slot) };
    }
    throw new Error(`CharacterScript: not a designator: ${e.constructor.name}.`);
  }

  /** Resolves a prepared path held in `scratch` from `base`. @internal */
  resolveScratch(act: Activation, e: BoundExpression, base: number): Resolved {
    return this.resolve(act, e, this.scratch, { i: base }, undefined);
  }

  /** Resolves a prepared path (heap evaluation). @internal */
  resolvePath(act: Activation, e: BoundExpression, path: readonly Slot[]): Resolved {
    return this.resolve(act, e, path, { i: 0 }, undefined);
  }

  /** The location of a variable (§7.4): module and static storage, the frame, or the location a reference parameter refers to. @internal */
  variable(frame: Frame, v: VariableSymbol): Resolved {
    switch (v.kind) {
      case 'module': return { location: new Location(this.moduleSlots, v.slot), unit: new StorageUnit(this.moduleSlots, v.slot) };
      case 'static': return { location: new Location(this.staticSlots, v.slot), unit: new StorageUnit(this.staticSlots, v.slot) };
      default: {
        if (v.isReference) {
          const r = frame.slots.slots[v.slot];
          if (r instanceof Reference) return { location: r.location, unit: r.unit };
        }
        return { location: new Location(frame.slots, v.slot), unit: new StorageUnit(frame.slots, v.slot) };
      }
    }
  }

  /** The location of a variable without its storage unit (reads and writes). @internal */
  variableLocation(frame: Frame, v: VariableSymbol): Location {
    switch (v.kind) {
      case 'module': return new Location(this.moduleSlots, v.slot);
      case 'static': return new Location(this.staticSlots, v.slot);
      default: {
        if (v.isReference) {
          const r = frame.slots.slots[v.slot];
          if (r instanceof Reference) return r.location;
        }
        return new Location(frame.slots, v.slot);
      }
    }
  }

  /** The storage unit of a variable for the write sets of §9.4 (a reference parameter: the unit it refers to). @internal */
  unitOf(frame: Frame, v: VariableSymbol): StorageUnit {
    return this.variable(frame, v).unit;
  }

  /** A reference to a prepared designator (§7.4): evaluated once; locks the arrays it passes through until released. @internal */
  makeReference(act: Activation, reference: BoundReference, path: readonly Slot[]): Reference {
    const locks: ScriptArray[] = [];
    const resolved = this.resolve(act, reference, path, { i: 0 }, locks);
    return new Reference(resolved.location, resolved.unit, locks);
  }

  // ─────────────────────────────────────────── writes with string accounting (§17.1) ───────────────────────────────────────────

  /** Writes a scalar or record value into a location, with the string data check of §17.1 (error 7 changes nothing). @internal */
  write(location: Location, type: BoundType, value: Slot): void {
    if (type instanceof RecordType) {
      const target = slotRecord(location.slot);
      const source = slotRecord(value);
      if (target === source) return;
      this.work(target.type.cells);
      const delta = StorageOps.storeStrings(source.fields) - StorageOps.storeStrings(target.fields);
      this.account.check(0, delta);
      StorageOps.copyInto(target, source);
      this.account.apply(0, delta);
      return;
    }
    if (type.isObject) { this.writeObject(location, slotObject(value), true); return; }
    this.writeScalar(location, slotValue(value));
  }

  /** @internal */
  writeScalar(location: Location, value: ScriptValue): void {
    const old = location.slot;
    let delta = value.stringLength ?? 0;
    if (old instanceof ScriptValue) delta -= old.stringLength ?? 0;
    if (delta !== 0) this.account.check(0, delta);
    location.slot = value;
    if (delta !== 0) this.account.apply(0, delta);
  }

  /**
   * An object write (`Set`, §7.1). A `Set` of a module `WithEvents` variable — directly or through a `ByRef` parameter — rebinds its
   * subscription (§9.5).
   * @internal
   */
  writeObject(location: Location, value: ScriptObject | null, isSet: boolean): void {
    location.slot = value;
    if (!isSet || location.store !== this.moduleSlots) return;
    if (this.moduleBySlot === undefined) {
      const index = new Array<VariableSymbol | undefined>(this.moduleSlots.count).fill(undefined);
      for (const v of this.program.moduleVariables) index[v.slot] = v;
      this.moduleBySlot = index;
    }
    const variable = this.moduleBySlot[location.index];
    if (variable !== undefined && variable.isWithEvents) this.rebind(variable, value);
  }

  // ─────────────────────────────────────────── arrays (§5.2) ───────────────────────────────────────────

  /**
   * One `ReDim [Preserve]` item, with the order of checks of §5.2: (1) the bounds were evaluated, left to right; (2) a locked array or a
   * fixed-size array received as a parameter: 10; (3) rank outside 1 … 8 or an upper bound below its lower bound: 9; (4) for
   * `Preserve`, a change other than the last upper bound: 9; (5) the per-array element limit: 7; (6) the storage limits: 7. A failing
   * item leaves its array exactly as it was (nothing is allocated before the checks pass).
   * @internal
   */
  reDim(array: ScriptArray, requested: boolean, lower: readonly number[], upper: readonly number[]): void {
    if (array.locks > 0 || array.isFixed) throw new ScriptRuntimeError(ScriptErrors.arrayLocked);
    const rank = lower.length;
    if (rank < 1 || rank > MAX_RANK) throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
    for (let d = 0; d < rank; d++) if (upper[d] < lower[d]) throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
    const preserve = requested && array.hasStorage;
    if (preserve) {
      if (array.rank !== rank) throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
      for (let d = 0; d < rank; d++) {
        if (lower[d] !== array.lower![d] || (d < rank - 1 && upper[d] !== array.upper(d))) {
          throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
        }
      }
    }
    const maxElements = this.limits.maxArrayElements;
    let count = 1;
    const length: number[] = [];
    for (let d = 0; d < rank; d++) {
      const n = upper[d] - lower[d] + 1; // bounds are Long: exact in binary64
      if (n > maxElements || count * n > maxElements) throw new ScriptRuntimeError(ScriptErrors.outOfMemory);
      count *= n;
      length.push(n);
    }
    const elementCells = array.element.cells;
    const old = array.elements;
    const oldCells = StorageOps.saturating(old?.count ?? 0, elementCells);
    const newCells = StorageOps.saturating(count, elementCells);
    this.work(oldCells); // the old storage is scanned (and copied by Preserve)
    const oldStrings = old === undefined ? 0 : StorageOps.elementStrings(old);
    let keptStrings = 0;
    let oldLast = 0;
    let rows = 0;
    const newLast = length[rank - 1];
    if (preserve && old !== undefined) {
      oldLast = array.length![rank - 1];
      rows = old.count / oldLast;
      const keep = Math.min(oldLast, newLast);
      if (!StorageOps.isFlat(old.slots)) {
        for (let row = 0; row < rows; row++) keptStrings += StorageOps.rangeStrings(old.slots, row * oldLast, row * oldLast + keep);
      }
    }
    this.account.check(newCells - oldCells, keptStrings - oldStrings);
    this.work(newCells); // the new storage is allocated
    const elements = StorageOps.newElements(array.element, count);
    if (preserve && old !== undefined) {
      const keep = Math.min(oldLast, newLast);
      for (let row = 0; row < rows; row++) {
        for (let k = 0; k < keep; k++) elements.slots[row * newLast + k] = old.slots[row * oldLast + k];
      }
    }
    array.setStorage(lower, length, elements);
    this.account.apply(newCells - oldCells, keptStrings - oldStrings);
  }

  /**
   * One `Erase` target (§5.2): a locked array is error 10; a fixed-size array is reset in place (error 10 when it was received as a
   * parameter); a dynamic array loses its storage.
   * @internal
   */
  erase(array: ScriptArray, isParameter: boolean): void {
    if (array.locks > 0 || (array.isFixed && isParameter)) throw new ScriptRuntimeError(ScriptErrors.arrayLocked);
    const elements = array.elements;
    if (elements === undefined) return;
    const cells = StorageOps.saturating(elements.count, array.element.cells);
    this.work(cells);
    const strings = StorageOps.elementStrings(elements);
    if (array.isFixed) {
      StorageOps.reset(elements, array.element);
      this.account.apply(0, -strings);
    } else {
      this.account.release(cells, strings);
      array.setStorage(undefined, undefined, undefined);
    }
  }

  /**
   * Array assignment `a = b` (§5.2): lock (10), then §17.1 (7); the target receives a copy of the source's bounds and elements (records
   * by value, objects by reference); a source without storage leaves the target without storage.
   * @internal
   */
  assignArray(target: ScriptArray, source: ScriptArray): void {
    if (target.locks > 0 || target.isFixed) throw new ScriptRuntimeError(ScriptErrors.arrayLocked);
    if (target === source) return;
    const oldCells = StorageOps.saturating(target.elements?.count ?? 0, target.element.cells);
    const newCells = StorageOps.saturating(source.elements?.count ?? 0, source.element.cells);
    this.work(oldCells);
    this.work(newCells);
    const oldStrings = target.elements === undefined ? 0 : StorageOps.elementStrings(target.elements);
    const newStrings = source.elements === undefined ? 0 : StorageOps.elementStrings(source.elements);
    this.account.check(newCells - oldCells, newStrings - oldStrings);
    const elements = source.elements;
    if (elements !== undefined) target.setStorage(source.lower, source.length, StorageOps.cloneElements(elements));
    else target.setStorage(undefined, undefined, undefined);
    this.account.apply(newCells - oldCells, newStrings - oldStrings);
  }

  // ─────────────────────────────────────────── frames (§7.3, §17.1) ───────────────────────────────────────────

  /**
   * Allocates a frame (§17.1): `ByVal` parameters, temporaries (unless `temporariesAllocated`: the arguments of a call allocate them
   * when they are made), every non-static local and the function result, with the string data of their initial values; error 7 creates
   * nothing (the locals are created only once the storage is granted). The frame owns the temporaries either way and releases them.
   * @internal
   */
  buildFrame(
    p: ProcedureSymbol, args: readonly (CallArgument | undefined)[], temporaries: SlotStore[], depth: number, temporariesAllocated: boolean,
  ): Frame {
    const symbols = p.frameSlots;
    const slots: Slot[] = new Array<Slot>(symbols.length).fill(null);
    let cells = p.frameCells;
    let strings = 0;
    for (const v of symbols) {
      if (v.kind !== 'parameter') continue;
      const a = args[v.parameterIndex];
      if (a === undefined) continue;
      if (a.reference !== undefined) slots[v.slot] = a.reference;
      else { slots[v.slot] = a.value; strings += StorageOps.strings(a.value); }
    }
    const frameCells = cells;
    const frameStrings = strings;
    for (const t of temporaries) {
      cells = saturatingAddCells(cells, temporaryCells(t.slots[0]));
      strings += StorageOps.storeStrings(t);
    }
    this.work(cells);
    if (temporariesAllocated) this.account.allocate(frameCells, frameStrings);
    else this.account.allocate(cells, strings);
    for (const v of symbols) if (v.kind !== 'parameter') slots[v.slot] = StorageOps.defaultSlot(v.type);
    const frame = new Frame(p, new SlotStore(slots), depth);
    frame.cells = cells;
    frame.temporaries = temporaries;
    for (const a of args) if (a?.reference !== undefined) frame.references.push(a.reference);
    return frame;
  }

  /**
   * Releases a frame (§17.1): its cells (with the current storage of its dynamic arrays), the string data it holds, its references and
   * their array locks.
   * @internal
   */
  releaseFrame(frame: Frame): void {
    if (frame.released) return;
    frame.released = true;
    let cells = frame.cells;
    let strings = 0;
    const symbols = frame.procedure.frameSlots;
    for (let i = 0; i < frame.slots.count; i++) {
      const v = symbols[i];
      if (v.isReference) continue;
      const slot = frame.slots.slots[i];
      strings += StorageOps.strings(slot);
      if (v.type instanceof ArrayType && v.type.isFixed !== true) cells += StorageOps.cells(v.type, slot);
    }
    for (const t of frame.temporaries) strings += StorageOps.storeStrings(t);
    this.work(cells);
    this.account.release(cells, strings);
    for (const r of frame.references) r.release();
    // a record `With` holder of a frame that ends by an error is released by its task; drop any leftovers
    for (let i = 0; i < frame.withs.count; i++) {
      const h = frame.withs.slots[i];
      if (h instanceof Reference) h.release();
      frame.withs.slots[i] = null;
    }
    this.frameEnded(frame);
  }

  // ─────────────────────────────────────────── debugger (§16.2, §16.6) ───────────────────────────────────────────

  /** @internal */
  get debuggerActive(): boolean {
    return this.breakpointSet.size > 0 || this.stepKind !== 'none' || this.pauseRequested;
  }

  /**
   * The instance is suspended by the debugger (§9.3 "Paused execution"): `settle()` runs nothing; the script host does not advance the
   * clock (a breakpoint freezes logical time).
   */
  get isSuspended(): boolean {
    return this.pausedFiberStorage !== undefined;
  }

  /** The paused fiber (execution or branch), or undefined. */
  get pausedFiber(): ScriptFiber | undefined {
    return this.pausedFiberStorage;
  }

  /** The reason of the current suspension (§16.6), or undefined when the instance is not suspended. */
  get pausedReason(): ScriptSuspendReason | undefined {
    return this.pausedFiberStorage === undefined ? undefined : this.pausedReasonValue;
  }

  /** A pause is pending (§16.6 `suspendPending`): requested, not yet taken effect and not withdrawn. */
  get isPauseRequested(): boolean {
    return this.pauseRequested;
  }

  /** Breakpoints by statement id (§16.1): the execution pauses before such a statement or clause. */
  setBreakpoints(statementIds: Iterable<number>): void {
    this.breakpointSet = new Set(statementIds);
  }

  get breakpoints(): ReadonlySet<number> {
    return this.breakpointSet;
  }

  /**
   * `suspend` (§16.6): a pause becomes pending — it takes effect at the next suspension point any context of the instance reaches, also
   * in an execution started later — unless the instance is suspended (then nothing happens) or has ended.
   */
  requestPause(): void {
    if (this.isSuspended || this.ended) return;
    this.pauseRequested = true;
  }

  /** `cancelSuspend` (§16.6): withdraws a pending pause; true when one was pending. Nothing else changes. */
  cancelPause(): boolean {
    const was = this.pauseRequested;
    this.pauseRequested = false;
    return was;
  }

  /** Continues a paused instance (the host then advances as usual). */
  continueExecution(): void { this.releaseStep('none'); }
  /** Continues and pauses again at the next statement of the paused fiber (entering calls). */
  stepInto(): void { this.releaseStep('into'); }
  /** Continues and pauses again at the next statement of the paused fiber in the same or an outer procedure. */
  stepOver(): void { this.releaseStep('over'); }
  /** Continues and pauses again at the next statement of the paused fiber in an outer procedure. */
  stepOut(): void { this.releaseStep('out'); }

  private releaseStep(kind: ScriptStepKind): void {
    const fiber = this.pausedFiberStorage;
    if (fiber === undefined) return;
    this.stepKind = kind;
    this.stepFiber = kind === 'none' ? undefined : fiber;
    this.stepDepth = fiber.depth;
    this.releaseSuspension();
  }

  /** Ends a suspension without stepping (also used by disposal and cancellation). @internal */
  releaseSuspension(): void {
    if (this.pause !== undefined) this.pause.released = true;
    this.pause = undefined;
    this.pausedFiberStorage = undefined;
    this.pausedStatement = -1;
  }

  /** @internal */
  clearStep(): void {
    this.stepKind = 'none';
    this.stepFiber = undefined;
  }

  /** The stepped branch finished: stepping continues in the enclosing branch, as a step over the `Parallel`. @internal */
  retargetStep(parent: ScriptFiber): void {
    this.stepFiber = parent;
    this.stepKind = 'over';
    this.stepDepth = parent.depth;
  }

  /**
   * Before a statement or clause while the debugger is active (a suspension point, §16.6): suspends for a breakpoint, a completed step or
   * a pending pause — the reason is the first of these that holds — reports `script-paused` with the context's identity captured here,
   * and waits until the host continues. Every suspension ends the step and clears the pending pause. True when the fiber blocked (the
   * caller returns `Next.suspend`).
   * @internal
   */
  checkpoint(act: Activation, statement: number): boolean {
    if (this.isSuspended) return false; // defensive: nothing of a suspended instance runs (§16.6)
    const fiber = act.fiber;
    const byBreakpoint = this.breakpointSet.has(statement);
    let byStep = false;
    const s = this.stepFiber;
    if (s !== undefined && (s === fiber || (this.stepKind === 'into' && s.isAncestor(fiber)))) {
      switch (this.stepKind) {
        case 'into': byStep = true; break;
        case 'over': byStep = fiber.depth <= this.stepDepth; break;
        case 'out': byStep = fiber.depth < this.stepDepth; break;
        default: byStep = false; break;
      }
    }
    if (!byBreakpoint && !byStep && !this.pauseRequested) return false;
    const reason: ScriptSuspendReason = byBreakpoint ? 'breakpoint' : byStep ? 'step' : 'pause';
    this.pauseRequested = false;
    this.clearStep();
    this.pausedFiberStorage = fiber;
    this.pausedStatement = statement;
    this.pausedReasonValue = reason;
    const wait = new PauseWait();
    this.pause = wait;
    this.host.observe({ kind: 'paused', execution: fiber.execution, branch: fiber.branchPath, statement, reason, callStack: fiber.callStack() });
    this.block(fiber, wait);
    return true;
  }

  // ─────────────────────────────────────────── Parallel starts across a suspension (§16.6) ───────────────────────────────────────────

  /**
   * The branch `child` (or a context nested in it) waits for the debugger: it is suspended, or it is itself holding the start of a
   * nested `Parallel`.
   * @internal
   */
  heldByDebugger(child: ScriptFiber): boolean {
    if (child.state === 'waiting' && (child.wait instanceof PauseWait || child.wait instanceof HoldWait)) return true;
    const children = child.children;
    if (children !== undefined) for (const c of children) if (this.heldByDebugger(c)) return true;
    return false;
  }

  /**
   * A suspension inside the branch a `Parallel` was starting: the parent stops starting branches (§16.6 "Suspension points") and
   * continues, in `continueHeld`, right after that branch reaches its next blocking point. The caller returns the result.
   * @internal
   */
  holdForSuspension(parent: ScriptFiber, child: ScriptFiber): Next {
    const next = this.block(parent, new HoldWait(child));
    this.held.push(parent);
    return next;
  }

  /**
   * Resumes the held `Parallel` starts whose branch no longer waits for the debugger — always the innermost of the chain first, whatever
   * order they were held in — while the instance is not suspended and the advance budget lasts. True when one was resumed.
   */
  private continueHeld(): boolean {
    let progressed = false;
    while (this.held.length > 0 && !this.isSuspended && !this.budget.isExhausted) {
      let found = -1;
      for (let i = this.held.length - 1; i >= 0; i--) {
        const f = this.held[i];
        if (f.state !== 'waiting' || !(f.wait instanceof HoldWait)) {
          this.held.splice(i, 1); // cancelled or otherwise continued: no longer held
          continue;
        }
        if (!this.heldByDebugger(f.wait.child)) { found = i; break; }
      }
      if (found < 0) break;
      const fiber = this.held.splice(found, 1)[0];
      this.resume(fiber);
      progressed = true;
    }
    return progressed;
  }

  // ─────────────────────────────────────────── execution contexts (§16.6) ───────────────────────────────────────────

  /**
   * The live execution contexts: executions in start order, each in pre-order (the implicit branch, then each running `Parallel`'s
   * branches in source order, each followed by its nested contexts). Read-only.
   */
  contexts(): ScriptContextView[] {
    const list: ScriptContextView[] = [];
    const visit = (f: ScriptFiber): void => {
      list.push(this.contextOf(f));
      const children = f.children;
      if (children !== undefined) for (const c of children) visit(c);
    };
    for (const e of this.executionList) visit(e.root);
    return list;
  }

  private contextOf(f: ScriptFiber): ScriptContextView {
    let state: ScriptContextState = 'running';
    let wait: ScriptContextWait | undefined;
    let until: number | undefined;
    switch (f.state) {
      case 'notStarted': state = 'not-started'; break;
      case 'finished':
        state = f.outcome === 'completed' ? 'completed' : f.outcome === 'failed' ? 'failed' : 'cancelled';
        break;
      case 'waiting': {
        const w = f.wait!;
        if (f === this.pausedFiberStorage) { state = 'suspended'; break; }
        if (w instanceof PauseWait) { state = 'runnable'; break; } // released, not yet continued
        if (w instanceof OperationWait) wait = w.isHostCall ? 'host-call' : 'request';
        else if (w instanceof SleepWait) { wait = 'sleep'; until = w.deadline; }
        else if (w instanceof EventWait) wait = 'event';
        else if (w instanceof ParallelWait || w instanceof HoldWait) wait = 'branches';
        else if (w instanceof ExecutionWait) wait = 'handlers';
        else if (w instanceof BudgetWait) wait = 'budget';
        state = w instanceof BudgetWait || (!(w instanceof HoldWait) && w.isSatisfied(this)) ? 'runnable' : 'waiting';
        break;
      }
      default: break;
    }
    const live = f.state !== 'notStarted' && f.state !== 'finished';
    const top = live && f.stack.length > 0 ? f.stack[f.stack.length - 1] : undefined;
    return new ScriptContextView(f, state, wait, until, top?.frame.procedure.name, top?.statement, f === this.pausedFiberStorage,
      live ? f.callStack() : []);
  }

  /** Every execution and branch that has not finished, executions in start order, branches depth first in source order. */
  branches(): ScriptBranchView[] {
    const list: ScriptBranchView[] = [];
    const visit = (f: ScriptFiber): void => {
      if (f.state !== 'finished') list.push(new ScriptBranchView(f.execution, f.branchPath, f.state, f.currentStatement));
      if (f.children !== undefined) for (const c of f.children) visit(c);
    };
    for (const e of this.executionList) visit(e.root);
    return list;
  }

  // ─────────────────────────────────────────── frames and variables (§16.6) ───────────────────────────────────────────

  /**
   * The frames of a fiber's call stack, innermost first, with their variables; none for a fiber that has not started or has finished.
   * `eagerElements`: arrays also list their first `maxInspectedElements` elements (the legacy views).
   */
  frames(fiber: ScriptFiber, eagerElements = true): ScriptFrameView[] {
    const list: ScriptFrameView[] = [];
    if (fiber.state === 'notStarted' || fiber.state === 'finished') return list;
    for (let i = fiber.stack.length - 1; i >= 0; i--) list.push(this.frameView(fiber.stack[i], eagerElements));
    for (let i = fiber.outer.length - 1; i >= 0; i--) list.push(this.frameView(fiber.outer[i], eagerElements));
    return list;
  }

  private frameView(act: Activation, eager: boolean): ScriptFrameView {
    const frame = act.frame;
    const variables: ScriptVariableView[] = [];
    for (const v of frame.procedure.frameSlots) {
      const category: ScriptVariableCategory = v.kind === 'parameter' ? 'parameter' : v.kind === 'functionResult' ? 'result' : 'local';
      variables.push(variableView(v.name, v.type, category, v.kind === 'parameter' ? v.passing : undefined, false, v.span,
        this.variableLocation(frame, v).slot, eager));
    }
    for (const v of frame.procedure.statics) {
      variables.push(variableView(v.name, v.type, 'static', undefined, false, v.span, this.staticSlots.slots[v.slot], eager));
    }
    return new ScriptFrameView(frame.procedure.name, act.statement, variables);
  }

  /** The module variables in declaration order; `eagerElements` as for `frames`. */
  moduleVariableViews(eagerElements = true): ScriptVariableView[] {
    return this.program.moduleVariables.map((v) =>
      variableView(v.name, v.type, 'module', undefined, v.isWithEvents, v.span, this.moduleSlots.slots[v.slot], eagerElements));
  }

  /** Total elements of an array's current storage (0 without storage). */
  static elementCount(array: ScriptArray): number {
    return array.elements?.count ?? 0;
  }

  /**
   * `elements(array, start, count)` (§16.6): at most `count` elements (at most `maxElementPage`) from the flat position `start`, last
   * index fastest, read from the array's current storage; nested arrays give metadata only. `start` and `count` are non-negative
   * integers (checked by the caller).
   */
  static elements(array: ScriptArray, start: number, count: number): ScriptVariableView[] {
    return elementViews(array, start, Math.min(count, MAX_ELEMENT_PAGE), false);
  }

  /** The call stack of the paused fiber, innermost first (empty when nothing is paused). */
  pausedCallStack(): ScriptStackEntry[] {
    return this.pausedFiberStorage?.callStack() ?? [];
  }
}

const EXIT_DO = new Flow('exitDo');
const EXIT_FOR = new Flow('exitFor');
const EXIT_SCOPE = new Flow('exitScope');

function saturatingAddCells(a: number, b: number): number {
  const r = a + b;
  return r > Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : r;
}

/**
 * The scalar values of a string value for a single-string bulk operation (concatenation): 0 for other values and for strings shorter
 * than 1,024 UTF-16 code units, which have fewer than 1,024 scalar values and so cost ⌊n / 1,024⌋ = 0 anyway.
 */
function stringWork(value: ScriptValue): number {
  const s = value.stringValue;
  if (s === undefined || s.length < 1024) return 0;
  return value.stringLength!;
}

/** An index value as an integer (indexes are Long after the binder's conversion). */
function indexValue(v: ScriptValue): number {
  const i = v.exactInteger;
  if (i !== undefined) return i;
  const d = v.numericValue;
  if (d === undefined) return Number.MIN_SAFE_INTEGER;
  return Math.trunc(d);
}

function flatIndex(array: ScriptArray, path: readonly Slot[], start: number, count: number): number {
  const lower = array.lower;
  const length = array.length;
  if (!array.hasStorage || array.rank !== count || lower === undefined || length === undefined) {
    throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
  }
  let flat = 0;
  for (let d = 0; d < count; d++) {
    const offset = indexValue(slotValue(path[start + d])) - lower[d];
    if (!(offset >= 0 && offset < length[d])) throw new ScriptRuntimeError(ScriptErrors.subscriptOutOfRange);
    flat = flat * length[d] + offset;
  }
  return flat;
}

/** A variable as the debugger shows it (§16.6); `eager`: arrays also list their first elements (the legacy views). */
function variableView(
  name: string, type: BoundType, category: ScriptVariableCategory, passing: ParameterPassing | undefined, withEvents: boolean,
  declaration: SourceSpan | undefined, slot: Slot, eager: boolean,
): ScriptVariableView {
  if (type instanceof ScalarType) {
    return new ScriptVariableView(name, type.name, slotValue(slot), undefined, undefined, category, passing, withEvents, declaration);
  }
  if (type instanceof RecordType) {
    const fields = slot instanceof ScriptRecord
      ? type.fields.map((f) => variableView(f.name, f.type, 'field', undefined, false, f.declaration.name.span, slot.fields.slots[f.index], eager))
      : [];
    return new ScriptVariableView(name, type.name, undefined, undefined, fields, category, passing, withEvents, declaration);
  }
  if (type instanceof ArrayType) {
    const array = slot instanceof ScriptArray ? slot : undefined;
    const children = eager ? (array === undefined ? [] : elementViews(array, 0, MAX_INSPECTED_ELEMENTS, true)) : undefined;
    return new ScriptVariableView(name, type.name, undefined, undefined, children, category, passing, withEvents, declaration, array);
  }
  return new ScriptVariableView(name, type.name, undefined, slotObject(slot) ?? undefined, undefined, category, passing, withEvents, declaration);
}

/** The views of `count` elements of an array from the flat position `start` (fewer at the end of its storage). */
function elementViews(array: ScriptArray, start: number, count: number, eager: boolean): ScriptVariableView[] {
  const list: ScriptVariableView[] = [];
  const elements = array.elements;
  const lower = array.lower;
  const length = array.length;
  if (elements === undefined || lower === undefined || length === undefined) return list;
  const end = Math.min(elements.count, start + count);
  const index = new Array<number>(array.rank).fill(0);
  for (let i = start; i < end; i++) {
    let rest = i;
    for (let d = array.rank - 1; d >= 0; d--) {
      index[d] = lower[d] + (rest % length[d]);
      rest = Math.floor(rest / length[d]);
    }
    list.push(variableView('(' + index.join(', ') + ')', array.element, 'element', undefined, false, undefined, elements.slots[i], eager));
  }
  return list;
}
