// Translated from CharacterRuntime.NET (MIT).

import type { BoundBlock, BoundBranch, BoundLabel } from '../binding/bound-nodes.js';
import type { EventKind, ProcedureSymbol } from '../binding/symbols.js';
import type { OnErrorMode } from '../syntax/script-nodes.js';
import type { ScriptValue } from '../values/script-value.js';
import { ScriptCallContext, type ScriptObject, type ScriptOperation } from './host-port.js';
import { ScriptStackEntry, type ScriptErrorInfo, type ScriptExecutionStatus } from './observations.js';
import { SlotStore, type Reference, type Slot } from './storage.js';
import type { ScriptInstance } from './script-instance.js';

/**
 * A run-time error travelling up the interpreter (§12): created at the statement that raised it (with its call stack), caught by the
 * `On Error` state of the activations it passes, reported once as a `script-error` when its fate is decided. A `fatal` error (the
 * statement limits of §9.3, error 1050) cannot be handled: it fails the execution. (A `ScriptRuntimeError` thrown by the value system
 * or the host becomes one of these at the statement that raised it.) Never escapes the engine.
 */
export class ScriptRaisedError {
  constructor(readonly info: ScriptErrorInfo, readonly fatal = false) {}
}

/**
 * Cancellation or the end of the instance unwinding an execution or branch (§9.6, §9.7). It is not an error: `On Error` never sees it
 * and `Err` is not set. Never escapes the engine.
 */
export class ScriptAbort {
  constructor(readonly ended: boolean) {}
}

/** A misuse of the engine API by the host (for example an event with arguments of the wrong types). */
export class ScriptEngineMisuse extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptEngineMisuse';
  }
}

/** The `Err` object of an execution or branch (§12.2). */
export class ErrState {
  number = 0;
  description = '';
  source = '';

  clear(): void {
    this.number = 0;
    this.description = '';
    this.source = '';
  }

  set(e: ScriptErrorInfo): void {
    this.number = e.number;
    this.description = e.description;
    this.source = e.source;
  }
}

const NO_WITHS = new SlotStore([]);

/**
 * The storage of one procedure call (§5.1, §7.4, §17.1): parameters, the function result and the non-static locals by
 * `VariableSymbol.slot`, the `With` holders, the argument temporaries and the references the frame owns (released, with their array
 * locks, when the call ends).
 */
export class Frame {
  readonly withs: SlotStore;
  cells = 0;
  references: Reference[] = [];
  temporaries: SlotStore[] = [];
  released = false;
  /** @internal */
  nextLive: Frame | undefined;
  /** @internal */
  previousLive: Frame | undefined;

  constructor(readonly procedure: ProcedureSymbol, readonly slots: SlotStore, readonly depth: number) {
    this.withs = procedure.withSlots === 0 ? NO_WITHS : SlotStore.ofCount(procedure.withSlots);
  }
}

/**
 * A procedure body (or a `Branch` body) being executed by one fiber in one frame: the statement it is at and its own `On Error` state
 * (§12.2; a branch has its own, §9.4).
 */
export class Activation {
  statement = -1;
  mode: OnErrorMode = 'Disable';
  label: BoundLabel | undefined;
  /** A handler is active: it is handling an error and has not yet resumed (§12.2). */
  inHandler = false;

  constructor(readonly fiber: ScriptFiber, readonly frame: Frame, readonly body: BoundBlock) {}

  get context(): ScriptCallContext {
    return new ScriptCallContext(this.fiber.execution, this.fiber, this.statement);
  }
}

export type FiberState = 'notStarted' | 'running' | 'waiting' | 'finished';
export type FiberOutcome = 'none' | 'completed' | 'failed' | 'cancelled' | 'ended';

/**
 * A cooperative thread of an execution (§9.4): the execution's implicit branch, or one `Branch` of a running `Parallel`. It runs until
 * it reaches a blocking point, then the scheduler resumes it when its `wait` is satisfied. Each branch has its own `Err` and
 * activations; the frames of the procedure that contains the `Parallel` are shared with its parent.
 *
 * The fiber's execution state lives entirely on the heap: `tasks` is its continuation stack (see `Resumable`), so a fiber can suspend
 * anywhere — in the middle of an expression whose procedure call blocks — and the JavaScript stack never grows with the script.
 */
export class ScriptFiber {
  /** Statement ids of the enclosing `Branch` headers, outermost first (§16.4 `branch`). */
  readonly branchPath: readonly number[];
  state: FiberState = 'notStarted';
  outcome: FiberOutcome = 'none';
  /** @internal */ wait: Wait | undefined;
  /** @internal */ resumeWith: unknown;
  /** @internal */ children: ScriptFiber[] | undefined;
  /** @internal */ cancelRequested = false;
  /** @internal */ failure: ScriptRaisedError | undefined;
  /** @internal */ readonly err = new ErrState();
  /** The activations of this fiber (procedure calls and the branch body). @internal */
  stack: Activation[] = [];
  /** The activations below this branch (its parent's, for the call stack of §16.4). @internal */
  outer: Activation[] = [];
  /** The first task of the fiber (the execution's entry or the branch body). @internal */
  body: (() => Resumable) | undefined;

  // the heap continuation stack and its registers
  /** @internal */ tasks: Resumable[] = [];
  /** The result of the last expression task. @internal */
  acc: Slot = null;
  /** The flow of the last statement or block task. @internal */
  flow: Flow = Flow.normal;
  /** The result of the last designator task (the prepared path). @internal */
  path: Slot[] = [];

  constructor(
    readonly execution: ScriptExecution,
    readonly parent: ScriptFiber | undefined,
    /** The `Branch`, or undefined for the execution's implicit branch. */
    readonly branch: BoundBranch | undefined,
    /** Position among the branches of its `Parallel` (source order). */
    readonly index: number,
  ) {
    if (parent !== undefined) this.branchPath = branch !== undefined ? [...parent.branchPath, branch.id] : parent.branchPath;
    else this.branchPath = [];
  }

  isAncestor(other: ScriptFiber): boolean {
    let f = other.parent;
    while (f !== undefined) {
      if (f === this) return true;
      f = f.parent;
    }
    return false;
  }

  /** The call stack, innermost first (§16.4). */
  callStack(): ScriptStackEntry[] {
    const list: ScriptStackEntry[] = [];
    for (let i = this.stack.length - 1; i >= 0; i--) list.push(new ScriptStackEntry(this.stack[i].frame.procedure.name, this.stack[i].statement));
    for (let i = this.outer.length - 1; i >= 0; i--) list.push(new ScriptStackEntry(this.outer[i].frame.procedure.name, this.outer[i].statement));
    return list;
  }

  /** The number of procedure frames of this fiber's call stack (for stepping and the call depth). */
  get depth(): number {
    return this.stack.length + this.outer.length;
  }

  /** @internal */
  throwIfCancelled(): void {
    if (this.cancelRequested || this.execution.cancelRequested) throw new ScriptAbort(this.execution.endRequested);
  }

  /** The statement the fiber is at (-1 before its first statement). */
  get currentStatement(): number {
    return this.stack.length === 0 ? -1 : this.stack[this.stack.length - 1].statement;
  }

  toString(): string {
    return this.branch !== undefined ? `execution ${this.execution.id} branch ${this.branch.id}` : `execution ${this.execution.id}`;
  }
}

/** What a waiting fiber waits for (§9.2). @internal */
export abstract class Wait {
  abstract isSatisfied(instance: ScriptInstance): boolean;
  /** Cancellation of the waiting fiber: abandon host operations (§9.6). */
  abandon(): void {}
}

/** `Sleep` (§9.2): resumes at its deadline. @internal */
export class SleepWait extends Wait {
  constructor(readonly deadline: number) { super(); }
  override isSatisfied(instance: ScriptInstance): boolean { return instance.host.now >= this.deadline; }
}

/** A pending host operation: a request, a character `Wait`, a host call (§9.2). @internal */
export class OperationWait extends Wait {
  constructor(
    readonly operation: ScriptOperation,
    /** A host member call (§10.2) rather than a character request (§8.3), for inspection (§16.6 `wait`). */
    readonly isHostCall = false,
  ) { super(); }
  override isSatisfied(_instance: ScriptInstance): boolean { return !this.operation.isPending; }
  override abandon(): void { this.operation.abandon(); }
}

/** `Wait For` (§9.5): an event of the kind is queued. @internal */
export class EventWait extends Wait {
  constructor(readonly kind: EventKind) { super(); }
  override isSatisfied(instance: ScriptInstance): boolean { return instance.hasQueued(this.kind); }
}

/** A `Parallel` waiting for its branches (§9.4). @internal */
export class ParallelWait extends Wait {
  constructor(readonly parent: ScriptFiber, readonly any: boolean) { super(); }
  override isSatisfied(_instance: ScriptInstance): boolean { return parallelResolved(this.parent.children ?? [], this.any); }
}

/** `DoEvents` waiting for a handler execution (§9.5). @internal */
export class ExecutionWait extends Wait {
  constructor(readonly child: ScriptExecution) { super(); }
  override isSatisfied(_instance: ScriptInstance): boolean { return this.child.status !== 'running'; }
}

/**
 * Stopped before a statement because the advance budget ran out: resumed only by the next settle, in the order the fibers stopped
 * (`ScriptInstance.settle()`). @internal
 */
export class BudgetWait extends Wait {
  static readonly instance = new BudgetWait();
  override isSatisfied(_instance: ScriptInstance): boolean { return false; }
}

/** Suspended by the debugger (§9.3 "Paused execution"). @internal */
export class PauseWait extends Wait {
  released = false;
  override isSatisfied(instance: ScriptInstance): boolean { return this.released && !instance.isSuspended; }
}

/**
 * A `Parallel` stopped starting its branches because the debugger suspended the instance inside the branch it was starting (§16.6
 * "Suspension points"): the remaining branches start, in `ScriptInstance.settle()`, right after that branch has reached its next blocking
 * point or finished. Never satisfied by itself: the instance resumes the held fibers explicitly. @internal
 */
export class HoldWait extends Wait {
  constructor(readonly child: ScriptFiber) { super(); }
  override isSatisfied(_instance: ScriptInstance): boolean { return false; }
}

/**
 * True when a `Parallel` needs its parent's attention: a branch failed, a `Parallel Any` branch finished normally, or every branch has
 * finished (§9.4).
 */
export function parallelResolved(children: readonly ScriptFiber[], any: boolean): boolean {
  let all = true;
  for (const c of children) {
    if (c.state !== 'finished') { all = false; continue; }
    if (c.outcome === 'failed') return true;
    if (any && c.outcome === 'completed') return true;
  }
  return all;
}

/** A lease of a character or host object by a branch (§9.4). */
export interface ScriptLease {
  readonly target: ScriptObject;
  readonly holder: ScriptFiber;
}

/** One execution (§3.3, §10.1): an entry point started by the host, or an event handler. Its implicit branch is `root`. */
export class ScriptExecution {
  status: ScriptExecutionStatus = 'running';
  error: ScriptErrorInfo | undefined;
  readonly root: ScriptFiber;
  /** @internal */ cancelRequested = false;
  /** @internal */ endRequested = false;
  /** @internal */ started = false;
  /** @internal */ statementsAtTime = 0;
  /** @internal */ counterTime = Number.NEGATIVE_INFINITY;
  /** Requests submitted by this execution (§17 request limit). */
  requests = 0;
  /** Character and host-object leases of the branches (§9.4), by handle. */
  readonly leases = new Map<ScriptObject, ScriptLease>();
  /** Arguments of the entry, already placed and converted, or the handler's event arguments. @internal */
  entryArguments: Slot[] = [];
  /** @internal */ doEventsChild: ScriptExecution | undefined;

  constructor(
    readonly instance: ScriptInstance,
    readonly id: number,
    readonly entry: ProcedureSymbol,
    /** The entry or handler arguments (converted). */
    readonly arguments_: readonly ScriptValue[],
    /** The execution whose `DoEvents` runs this handler, or undefined. */
    readonly parent: ScriptExecution | undefined,
  ) {
    this.root = new ScriptFiber(this, undefined, undefined, 0);
  }

  /** The entry or handler arguments (Swift/.NET `arguments`). */
  get arguments(): readonly ScriptValue[] {
    return this.arguments_;
  }

  get isHandler(): boolean {
    return this.entry.handledEvent !== undefined;
  }

  /**
   * Cancels the execution (§9.6): false when it has already finished. Takes effect at once when it is waiting; a running statement (a
   * host callback calling in) is abandoned at its next statement or blocking point. Rethrows a host failure raised while unwinding.
   */
  cancel(): boolean {
    if (this.status !== 'running') return false;
    this.instance.cancelExecution(this, false);
    return true;
  }

  toString(): string {
    return `execution ${this.id} (${this.entry.name}, ${this.status})`;
  }
}

/** A queued event (§9.5). */
export class QueuedEvent {
  constructor(readonly kind: EventKind, readonly source: ScriptObject, readonly arguments_: readonly ScriptValue[]) {}
  get arguments(): readonly ScriptValue[] {
    return this.arguments_;
  }
}

// ─────────────────────────────────────────── control flow ───────────────────────────────────────────

/**
 * How a statement list continues (§7.2 `Exit`, §12.2 `Resume`). `exitScope`: the procedure (or `Branch`) body ends (`Exit Sub`/`Exit
 * Function`, or a handler ran to `End Sub`); `jump`: `Resume label` unwinds to the body that owns the label and continues there;
 * `resumeNext`: `Resume Next` continues after the resumption statement.
 */
export type FlowKind = 'normal' | 'exitDo' | 'exitFor' | 'exitScope' | 'jump' | 'resumeNext';

/** @internal */
export class Flow {
  static readonly normal = new Flow('normal');
  constructor(readonly kind: FlowKind, readonly label: BoundLabel | undefined = undefined) {}
  get isNormal(): boolean {
    return this.kind === 'normal';
  }
}

// ─────────────────────────────────────────── the heap continuation machine ───────────────────────────────────────────

/**
 * What a task asks of the fiber's driver after a step. `call`: run the top of the task stack (a child task was pushed — its result
 * arrives in the fiber's registers — or, without a push, this task continues). `done`: the task finished; its result is in the fiber's
 * registers. `suspend`: the fiber blocked (`wait` is set); the driver returns to the scheduler.
 * @internal
 */
export const Next = { call: 0, done: 1, suspend: 2 } as const;
/** @internal */
export type Next = (typeof Next)[keyof typeof Next];

/**
 * One activation record of the explicit execution model (a statement, an expression with a blocking operand, a procedure call, a fiber
 * body). A task is a small state machine over the bound tree: `step` continues it from its `pc`; a failure of the task or of a child
 * task is delivered to `fail`, which is the task's `catch`/`finally` (rethrowing passes the error to the task below). The driver
 * (`ScriptInstance.drive`) is a flat loop: script recursion, error unwinding and suspension never use the JavaScript stack.
 * @internal
 */
export abstract class Resumable {
  abstract step(x: ScriptInstance): Next;
  fail(_x: ScriptInstance, error: unknown): Next {
    throw error;
  }
}
