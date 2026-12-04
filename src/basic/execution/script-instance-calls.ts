// Translated from CharacterRuntime.NET (MIT).

import type { BoundProcedureCall, BoundReference } from '../binding/bound-nodes.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import { ScriptErrorInfo, ScriptStackEntry } from './observations.js';
import {
  Activation, Next, Resumable, ScriptAbort, ScriptRaisedError, type Frame, type ScriptExecution,
} from './runtime.js';
import { BlockTask } from './script-instance-statements.js';
import type { ScriptInstance } from './script-instance.js';
import {
  ScriptRecord, StorageOps, temporary, temporaryCells, type Reference, type Slot, type SlotStore,
} from './storage.js';

/**
 * A prepared argument of a script procedure call (§7.4): a value (`ByVal`) or a reference (an assignable `ByRef` or array argument, or
 * a temporary).
 * @internal
 */
export interface CallArgument {
  readonly value: Slot;
  readonly reference: Reference | undefined;
}

function byValue(value: Slot): CallArgument {
  return { value, reference: undefined };
}

function byReference(reference: Reference): CallArgument {
  return { value: null, reference };
}

/**
 * A call of a script procedure (§7.3, §7.4, §17.1): the arguments in written order (references are made, temporaries allocated and
 * filled, error 7; omitted optional arguments last), then the call-depth check (error 28), then the frame allocation (error 7), all
 * raised at the call statement in the caller. Then the body runs in the frame on the caller's fiber, as a heap task (script recursion
 * never uses the JavaScript stack). The frame is released however the call ends; references, their array locks and the temporaries
 * with it. A call that fails before its frame exists releases the references and temporaries it made.
 * @internal
 */
export class CallTask extends Resumable {
  private readonly order: number[];
  private readonly args: (CallArgument | undefined)[];
  private readonly temporaries: SlotStore[] = [];
  private pc = 0;
  private k = 0;
  private owned = false;
  private frame: Frame | undefined;
  private running = false;

  constructor(private readonly caller: Activation, private readonly call: BoundProcedureCall) {
    super();
    const n = call.procedure.parameters.length;
    const order = [...call.evaluationOrder];
    if (order.length !== n) {
      const done = new Array<boolean>(n).fill(false);
      for (const i of order) if (i < n) done[i] = true;
      for (let i = 0; i < n; i++) if (!done[i]) order.push(i);
    }
    this.order = order;
    this.args = new Array<CallArgument | undefined>(n).fill(undefined);
  }

  override step(x: ScriptInstance): Next {
    const fiber = this.caller.fiber;
    const p = this.call.procedure;
    switch (this.pc) {
      case 0: {
        while (this.k < this.order.length) {
          const i = this.order[this.k];
          const argument = this.call.arguments_[i];
          const parameter = p.parameters[i];
          switch (argument.kind) {
            case 'reference': case 'array': {
              const reference = argument.value as BoundReference;
              this.pc = 1;
              if (x.prepareOrPush(this.caller, reference)) return Next.call;
              this.args[i] = byReference(x.makeReference(this.caller, reference, fiber.path));
              break;
            }
            case 'default': {
              // an omitted object Optional is Nothing
              const value: Slot = parameter.type.isObject ? null : x.checkLength(argument.defaultValue ?? parameter.defaultValue!);
              if (!parameter.isReference) this.args[i] = byValue(value);
              else {
                x.account.allocate(temporaryCells(value), StorageOps.strings(value));
                this.args[i] = byReference(temporary(value, this.temporaries));
              }
              break;
            }
            default:
              this.pc = 2;
              if (x.evalOrPush(this.caller, argument.value!)) return Next.call;
              this.value(x, i, fiber.acc);
              break;
          }
          this.pc = 0;
          this.k++;
        }
        return this.enter(x);
      }
      case 1: {
        const i = this.order[this.k];
        this.args[i] = byReference(x.makeReference(this.caller, this.call.arguments_[i].value as BoundReference, fiber.path));
        this.k++;
        this.pc = 0;
        return Next.call;
      }
      case 2:
        this.value(x, this.order[this.k], fiber.acc);
        this.k++;
        this.pc = 0;
        return Next.call;
      default: {
        // the body finished: the function result (a record: the frame's own record, which leaves with the released frame)
        const frame = this.frame!;
        const result: Slot = p.result !== undefined ? frame.slots.slots[p.result.slot] : null;
        this.leave(x);
        fiber.acc = result;
        return Next.done;
      }
    }
  }

  /**
   * A `ByVal` value or a temporary for a non-assignable `ByRef` argument (§7.4). A temporary is allocated (§17.1, error 7) before it is
   * filled, so pending arguments of nested calls cannot hold more than the storage limits allow (and a record copied for a `ByRef`
   * argument is counted at once).
   */
  private value(x: ScriptInstance, i: number, source: Slot): void {
    const parameter = this.call.procedure.parameters[i];
    if (parameter.isReference) x.account.allocate(temporaryCells(source), StorageOps.strings(source));
    const value = StorageOps.clone(source);
    if (value instanceof ScriptRecord) x.work(value.type.cells); // the argument's copy
    this.args[i] = parameter.isReference ? byReference(temporary(value, this.temporaries)) : byValue(value);
  }

  private enter(x: ScriptInstance): Next {
    const fiber = this.caller.fiber;
    const p = this.call.procedure;
    const depth = fiber.depth + 1;
    if (depth > x.limits.maxCallDepth) throw new ScriptRuntimeError(ScriptErrors.outOfStackSpace);
    const frame = x.buildFrame(p, this.args, this.temporaries, depth, true);
    this.owned = true;
    this.frame = frame;
    const act = new Activation(fiber, frame, p.body!);
    x.frameStarted(frame);
    fiber.stack.push(act);
    this.running = true;
    this.pc = 3;
    x.push(fiber, new BlockTask(act, p.body!, 0));
    return Next.call;
  }

  private leave(x: ScriptInstance): void {
    if (this.running) {
      this.running = false;
      this.caller.fiber.stack.pop();
      x.releaseFrame(this.frame!);
    }
  }

  override fail(x: ScriptInstance, error: unknown): Next {
    if (this.owned) {
      this.leave(x);
    } else {
      for (const a of this.args) a?.reference?.release();
      let cells = 0;
      let strings = 0;
      for (const t of this.temporaries) { cells += temporaryCells(t.slots[0]); strings += StorageOps.storeStrings(t); }
      x.account.release(cells, strings);
      this.owned = true; // released once
    }
    throw error;
  }
}

/**
 * The body of an execution: `script-started`, then the entry or handler in frame 1 (§3.2, §9.5; an entry's `ByRef` parameters refer to
 * copies of the arguments; a failing allocation, error 7, fails the execution at once), then the outcome of the execution.
 * @internal
 */
export class RootTask extends Resumable {
  private frame: Frame | undefined;
  private running = false;

  constructor(private readonly execution: ScriptExecution) { super(); }

  override step(x: ScriptInstance): Next {
    const execution = this.execution;
    const root = execution.root;
    if (this.running) {
      this.leave(x);
      root.outcome = 'completed';
      return this.finish(x);
    }
    execution.started = true;
    x.host.observe({ kind: 'started', execution, entry: execution.entry.name, arguments: execution.arguments_ });
    const p = execution.entry;
    const args: CallArgument[] = [];
    const temporaries: SlotStore[] = [];
    for (let i = 0; i < p.parameters.length; i++) {
      const value = execution.entryArguments[i];
      args.push(p.parameters[i].isReference ? byReference(temporary(value, temporaries)) : byValue(value));
    }
    let frame: Frame;
    try {
      if (x.limits.maxCallDepth < 1) throw new ScriptRuntimeError(ScriptErrors.outOfStackSpace);
      frame = x.buildFrame(p, args, temporaries, 1, false);
    } catch (e) {
      if (e instanceof ScriptRuntimeError) {
        throw new ScriptRaisedError(new ScriptErrorInfo(e.number, e.errorDescription, e.source ?? '', -1, [], [new ScriptStackEntry(p.name, -1)]));
      }
      throw e;
    }
    this.frame = frame;
    const act = new Activation(root, frame, p.body!);
    x.frameStarted(frame);
    root.stack.push(act);
    this.running = true;
    x.push(root, new BlockTask(act, p.body!, 0));
    return Next.call;
  }

  private leave(x: ScriptInstance): void {
    if (this.running) {
      this.running = false;
      this.execution.root.stack.pop();
      x.releaseFrame(this.frame!);
    }
  }

  override fail(x: ScriptInstance, error: unknown): Next {
    this.leave(x);
    const root = this.execution.root;
    if (error instanceof ScriptRaisedError) {
      root.outcome = 'failed';
      root.failure = error;
    } else if (error instanceof ScriptAbort) {
      root.outcome = this.execution.endRequested && x.endingExecution === this.execution ? 'ended' : 'cancelled';
    } else {
      root.outcome = 'cancelled';
      if (x.fault === undefined) x.fault = { error };
    }
    return this.finish(x);
  }

  private finish(x: ScriptInstance): Next {
    this.execution.root.state = 'finished';
    x.finishExecution(this.execution);
    return Next.done;
  }
}
