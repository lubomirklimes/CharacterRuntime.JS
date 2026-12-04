// Translated from CharacterRuntime.NET (MIT).
//
// The statements that may block, as heap tasks. `pc` is the resumption point; a task that pushes a child returns `Next.call` and
// continues at `pc` with the child's result in the fiber's registers.

import {
  IfBlock,
} from '../syntax/script-nodes.js';
import type {
  BoundAssignment, BoundDo, BoundFor, BoundIf, BoundPropertyAssignment, BoundRaiseEvent, BoundReference, BoundSelect, BoundSet,
  BoundSleep, BoundUnload, BoundWaitFor, BoundWith,
} from '../binding/bound-nodes.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import { ScriptValue } from '../values/script-value.js';
import { ScriptOperators } from '../values/value-contracts.js';
import type { ScriptObject } from './host-port.js';
import {
  EventWait, ExecutionWait, Flow, Next, Resumable, SleepWait, type Activation, type QueuedEvent,
} from './runtime.js';
import { BlockTask } from './script-instance-statements.js';
import type { ScriptInstance } from './script-instance.js';
import { objectOperand, slotArray, slotObject, slotValue, type Location, type Reference, type Slot } from './storage.js';

// ─────────────────────────────────────────── assignment (§7.1, §6.8) ───────────────────────────────────────────

/**
 * Target indexes (left to right), then the value, then the bounds check, then the write (§6.8): an index out of range raises 9 after
 * the value was evaluated and writes nothing.
 */
export class AssignTask extends Resumable {
  private pc = 0;
  private path: Slot[] = [];
  constructor(private readonly act: Activation, private readonly a: BoundAssignment) { super(); }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    const a = this.a;
    if (this.pc === 0) {
      this.pc = 1;
      if (x.prepareOrPush(this.act, a.target)) return Next.call;
    }
    if (this.pc === 1) {
      this.path = fiber.path;
      this.pc = 2;
      if (a.isArrayCopy) {
        if (x.prepareOrPush(this.act, a.value)) return Next.call;
      } else if (x.evalOrPush(this.act, a.value)) {
        return Next.call;
      }
    }
    if (a.isArrayCopy) {
      const source = slotArray(x.resolvePath(this.act, a.value, fiber.path).location.slot);
      const target = x.resolvePath(this.act, a.target, this.path);
      x.assignArray(slotArray(target.location.slot), source);
    } else {
      const location = x.resolvePath(this.act, a.target, this.path).location;
      x.write(location, a.target.type, fiber.acc);
    }
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

export class SetTask extends Resumable {
  private pc = 0;
  private path: Slot[] = [];
  constructor(private readonly act: Activation, private readonly s: BoundSet) { super(); }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    if (this.pc === 0) {
      this.pc = 1;
      if (x.prepareOrPush(this.act, this.s.target)) return Next.call;
    }
    if (this.pc === 1) {
      this.path = fiber.path;
      this.pc = 2;
      if (x.evalOrPush(this.act, this.s.value)) return Next.call;
    }
    const location = x.resolvePath(this.act, this.s.target, this.path).location;
    x.writeObject(location, slotObject(fiber.acc), true);
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

export class PropertyAssignTask extends Resumable {
  private pc = 0;
  private target: ScriptObject | undefined;
  constructor(private readonly act: Activation, private readonly p: BoundPropertyAssignment) { super(); }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    if (this.pc === 0) {
      this.pc = 1;
      if (x.evalOrPush(this.act, this.p.target)) return Next.call;
    }
    if (this.pc === 1) {
      this.target = objectOperand(fiber.acc);
      this.pc = 2;
      if (x.evalOrPush(this.act, this.p.value)) return Next.call;
    }
    x.lease(fiber, this.target!);
    x.host.setProperty(this.act.context, this.target!, this.p.member, slotValue(fiber.acc));
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

// ─────────────────────────────────────────── control flow (§7.2) ───────────────────────────────────────────

export class IfTask extends Resumable {
  private pc = 0;
  private k = 0;
  constructor(private readonly act: Activation, private readonly s: BoundIf) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const s = this.s;
    for (;;) {
      switch (this.pc) {
        case 0: // clause k: its header
          if (this.k >= s.clauses.length) { this.pc = 3; break; }
          this.pc = 1;
          if (this.k > 0 && x.clause(act, s.clauses[this.k].syntax.statementId)) return Next.suspend;
          break;
        case 1: // its condition
          act.statement = s.id; // a header error belongs to the whole block (§12.2)
          this.pc = 2;
          if (x.evalOrPush(act, s.clauses[this.k].condition)) return Next.call;
          break;
        case 2:
          act.statement = s.id;
          if (slotValue(fiber.acc).booleanValue === true) {
            this.pc = 5;
            x.push(fiber, new BlockTask(act, s.clauses[this.k].body, 0));
            return Next.call;
          }
          this.k++;
          this.pc = 0;
          break;
        case 3: { // Else
          if (s.elseBlock === undefined) { fiber.flow = Flow.normal; return Next.done; }
          this.pc = 4;
          const syntax = s.syntax;
          if (syntax instanceof IfBlock && syntax.elseClause !== undefined && x.clause(act, syntax.elseClause.statementId)) return Next.suspend;
          break;
        }
        case 4:
          this.pc = 5;
          x.push(fiber, new BlockTask(act, s.elseBlock!, 0));
          return Next.call;
        default:
          return Next.done; // the body's flow is in fiber.flow
      }
    }
  }
}

export class SelectTask extends Resumable {
  private pc = 0;
  private selector: ScriptValue = ScriptValue.boolean(false);
  private c = 0;
  private item = 0;
  private lower: ScriptValue = ScriptValue.boolean(false);
  constructor(private readonly act: Activation, private readonly s: BoundSelect) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const s = this.s;
    for (;;) {
      switch (this.pc) {
        case 0:
          this.pc = 1;
          if (x.evalOrPush(act, s.selector)) return Next.call;
          break;
        case 1:
          this.selector = slotValue(fiber.acc);
          this.pc = 2;
          break;
        case 2: // case clause c: its header
          if (this.c >= s.cases.length) { this.pc = 7; break; }
          this.pc = 3;
          if (x.clause(act, s.cases[this.c].syntax.statementId)) return Next.suspend;
          break;
        case 3:
          act.statement = s.id;
          this.item = 0;
          this.pc = 4;
          break;
        case 4: { // item: its first value
          const items = s.cases[this.c].items;
          if (this.item >= items.length) { this.c++; this.pc = 2; break; }
          this.pc = 5;
          if (x.evalOrPush(act, items[this.item].value)) return Next.call;
          break;
        }
        case 5: {
          const it = s.cases[this.c].items[this.item];
          let match: boolean;
          if (it.kind === 'range') {
            this.lower = slotValue(fiber.acc);
            this.pc = 6;
            if (x.evalOrPush(act, it.upper!)) return Next.call;
            break;
          } else if (it.kind === 'is') {
            match = ScriptOperators.compare(it.op, this.selector, slotValue(fiber.acc)).booleanValue === true;
          } else {
            match = ScriptOperators.compare('equal', this.selector, slotValue(fiber.acc)).booleanValue === true;
          }
          if (this.matched(x, match)) return Next.call;
          break;
        }
        case 6: {
          const upper = slotValue(fiber.acc);
          const match = ScriptOperators.compare('lessOrEqual', this.lower, this.selector).booleanValue === true
            && ScriptOperators.compare('lessOrEqual', this.selector, upper).booleanValue === true;
          if (this.matched(x, match)) return Next.call;
          break;
        }
        case 7: { // Case Else
          const other = s.elseCase;
          if (other === undefined) { fiber.flow = Flow.normal; return Next.done; }
          this.pc = 8;
          if (x.clause(act, other.syntax.statementId)) return Next.suspend;
          break;
        }
        case 8:
          this.pc = 9;
          x.push(fiber, new BlockTask(act, s.elseCase!.body, 0));
          return Next.call;
        default:
          return Next.done;
      }
    }
  }

  private matched(x: ScriptInstance, match: boolean): boolean {
    if (match) {
      this.act.statement = this.s.id;
      this.pc = 9;
      x.push(this.act.fiber, new BlockTask(this.act, this.s.cases[this.c].body, 0));
      return true;
    }
    this.item++;
    this.pc = 4;
    return false;
  }
}

/**
 * `For` (§7.2): start, limit and step are evaluated once, in that order (already converted to the variable's type); a zero step is error
 * 5; the body runs while v ≤ limit (step > 0) or v ≥ limit (step < 0); the increment follows §6.3 in the variable's type (error 6 on
 * overflow); afterwards v holds the first value that failed the test. Errors of the header and of the increment have the whole loop as
 * resumption statement.
 */
export class ForTask extends Resumable {
  private pc = 0;
  private start: ScriptValue = ScriptValue.boolean(false);
  private increment: ScriptValue = ScriptValue.boolean(false);
  private limit = 0;
  private up = true;
  private location: Location | undefined;
  private body: BlockTask | undefined;
  constructor(private readonly act: Activation, private readonly f: BoundFor) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const f = this.f;
    for (;;) {
      switch (this.pc) {
        case 0:
          this.pc = 1;
          if (x.evalOrPush(act, f.start)) return Next.call;
          break;
        case 1:
          this.start = slotValue(fiber.acc);
          this.pc = 2;
          if (x.evalOrPush(act, f.limit)) return Next.call;
          break;
        case 2:
          this.limit = slotValue(fiber.acc).numericValue ?? 0;
          this.pc = 3;
          if (x.evalOrPush(act, f.step)) return Next.call;
          break;
        case 3: {
          this.increment = slotValue(fiber.acc);
          act.statement = f.id;
          const s = this.increment.numericValue ?? 0;
          if (s === 0) throw new ScriptRuntimeError(ScriptErrors.invalidProcedureCall);
          const location = x.variable(act.frame, f.variable.variable).location;
          location.slot = this.start;
          this.location = location;
          this.up = s > 0;
          this.pc = 5;
          break;
        }
        case 4: // the next iteration
          this.pc = 5;
          if (x.loopIteration(act, f)) { this.pc = 6; return x.pauseForBudget(fiber); }
          break;
        case 6: // resumed after the budget stop
          x.countStatement(act);
          this.pc = 5;
          break;
        case 5: { // the test
          const v = slotValue(this.location!.slot).numericValue ?? 0;
          if (this.up ? v > this.limit : v < this.limit) { fiber.flow = Flow.normal; return Next.done; }
          this.pc = 7;
          if (this.body !== undefined) this.body.reset(f.body);
          else this.body = new BlockTask(act, f.body, 0);
          x.push(fiber, this.body);
          return Next.call;
        }
        default: { // after the body
          const flow = fiber.flow;
          if (flow.kind === 'exitFor') { fiber.flow = Flow.normal; return Next.done; }
          if (!flow.isNormal) return Next.done;
          act.statement = f.id;
          this.location!.slot = ScriptOperators.arithmetic('add', slotValue(this.location!.slot), this.increment);
          this.pc = 4;
          break;
        }
      }
    }
  }
}

export class DoTask extends Resumable {
  private pc = 0;
  private first = true;
  private body: BlockTask | undefined;
  constructor(private readonly act: Activation, private readonly d: BoundDo) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const d = this.d;
    for (;;) {
      switch (this.pc) {
        case 0: // the top of an iteration
          this.pc = 2;
          if (!this.first && x.loopIteration(act, d)) { this.pc = 1; return x.pauseForBudget(fiber); }
          this.first = false;
          break;
        case 1: // resumed after the budget stop
          x.countStatement(act);
          this.first = false;
          this.pc = 2;
          break;
        case 2:
          if (d.preCondition === undefined) { this.pc = 4; break; }
          this.pc = 3;
          if (x.evalOrPush(act, d.preCondition.condition)) return Next.call;
          break;
        case 3: {
          const c = slotValue(fiber.acc).booleanValue === true;
          act.statement = d.id;
          if (d.preCondition!.isUntil ? c : !c) { fiber.flow = Flow.normal; return Next.done; }
          this.pc = 4;
          break;
        }
        case 4:
          this.pc = 5;
          if (this.body !== undefined) this.body.reset(d.body);
          else this.body = new BlockTask(act, d.body, 0);
          x.push(fiber, this.body);
          return Next.call;
        case 5: { // after the body
          const flow = fiber.flow;
          if (flow.kind === 'exitDo' && !d.isWhileWend) { fiber.flow = Flow.normal; return Next.done; }
          if (!flow.isNormal) return Next.done;
          if (d.postCondition === undefined) { this.pc = 0; break; }
          act.statement = d.id;
          this.pc = 6;
          if (x.evalOrPush(act, d.postCondition.condition)) return Next.call;
          break;
        }
        default: {
          const c = slotValue(fiber.acc).booleanValue === true;
          act.statement = d.id;
          if (d.postCondition!.isUntil ? c : !c) { fiber.flow = Flow.normal; return Next.done; }
          this.pc = 0;
          break;
        }
      }
    }
  }
}

/**
 * `With` (§7.2): the expression is evaluated once; a record designator is held as a reference (locking an array whose element it is,
 * §5.2) until `End With`.
 */
export class WithTask extends Resumable {
  private pc = 0;
  private reference: Reference | undefined;
  constructor(private readonly act: Activation, private readonly w: BoundWith) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const w = this.w;
    if (this.pc === 0) {
      this.pc = 1;
      if (w.isReference) {
        if (x.prepareOrPush(act, w.target)) return Next.call;
      } else if (x.evalOrPush(act, w.target)) {
        return Next.call;
      }
    }
    if (this.pc === 1) {
      if (w.isReference) {
        const r = x.makeReference(act, w.target as BoundReference, fiber.path);
        this.reference = r;
        act.frame.withs.slots[w.slot] = r;
      } else {
        act.frame.withs.slots[w.slot] = fiber.acc;
      }
      this.pc = 2;
      x.push(fiber, new BlockTask(act, w.body, 0));
      return Next.call;
    }
    this.release();
    return Next.done;
  }

  private release(): void {
    this.reference?.release();
    this.reference = undefined;
    this.act.frame.withs.slots[this.w.slot] = null;
  }

  override fail(_x: ScriptInstance, error: unknown): Next {
    if (this.pc === 2) this.release();
    throw error;
  }
}

// ─────────────────────────────────────────── events, objects, blocking points ───────────────────────────────────────────

/** `RaiseEvent` (§9.5): the host's listeners are called synchronously; nothing blocks. */
export class RaiseEventTask extends Resumable {
  private readonly values: ScriptValue[] = [];
  private started = false;
  constructor(private readonly act: Activation, private readonly r: BoundRaiseEvent) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const args = this.r.arguments_;
    if (this.started) this.values.push(slotValue(fiber.acc));
    else this.started = true;
    while (this.values.length < args.length) {
      if (x.evalOrPush(act, args[this.values.length])) return Next.call;
      this.values.push(slotValue(fiber.acc));
    }
    const values = this.values.slice();
    x.host.observe({ kind: 'raised', execution: fiber.execution, event: this.r.event.name, arguments: values });
    x.host.raiseEvent(act.context, this.r.event, values);
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

/**
 * `Sleep ms` (§9.2): 0 … the duration limit (error 5 otherwise); resumes at T + ms; `Sleep 0` yields to the other runnable branches and
 * resumes in the same `advance`.
 */
export class SleepTask extends Resumable {
  private pc = 0;
  constructor(private readonly act: Activation, private readonly s: BoundSleep) { super(); }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    if (this.pc === 0) {
      this.pc = 1;
      if (x.evalOrPush(this.act, this.s.duration)) return Next.call;
    }
    if (this.pc === 1) {
      const ms = slotValue(fiber.acc).longValue ?? 0;
      if (ms < 0 || ms > x.limits.maxSleepMilliseconds) throw new ScriptRuntimeError(ScriptErrors.invalidProcedureCall);
      this.pc = 2;
      return x.block(fiber, new SleepWait(x.host.now + ms));
    }
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

/**
 * `Wait For` (§9.5): takes the oldest queued event of the kind (at once when one arrived early) and writes its arguments into the capture
 * variables.
 */
export class WaitForTask extends Resumable {
  constructor(private readonly act: Activation, private readonly w: BoundWaitFor) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const w = this.w;
    if (!x.hasQueued(w.kind)) return x.block(fiber, new EventWait(w.kind));
    const e = x.take(w.kind);
    act.statement = w.id;
    x.host.observe({
      kind: 'eventTaken', event: e.kind.event, source: e.source, arguments: e.arguments_, execution: fiber.execution, byHandler: false,
      statement: w.id,
    });
    for (let i = 0; i < w.captures.length; i++) {
      x.writeScalar(x.variable(act.frame, w.captures[i].variable).location, e.arguments_[i]);
    }
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

/**
 * `Unload` (§8.2): error 91 for `Nothing`; the host unloads (error 5 for a host-bound character); then every reference of the instance to
 * the character becomes `Nothing`.
 */
export class UnloadTask extends Resumable {
  private pc = 0;
  constructor(private readonly act: Activation, private readonly u: BoundUnload) { super(); }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    if (this.pc === 0) {
      this.pc = 1;
      if (x.evalOrPush(this.act, this.u.target)) return Next.call;
    }
    const target = objectOperand(fiber.acc);
    x.host.unload(this.act.context, target);
    x.clearReferences(target);
    fiber.flow = Flow.normal;
    return Next.done;
  }
}

/**
 * `DoEvents` (§9.5): runs, one after another in queue order, the handlers of the events queued now; each is an execution of its own (a
 * failure is reported and the next handler runs); then continues.
 */
export class DoEventsTask extends Resumable {
  private pending: QueuedEvent[] | undefined;
  private k = 0;
  private waiting = false;
  constructor(private readonly act: Activation) { super(); }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    const execution = fiber.execution;
    if (this.waiting) { this.waiting = false; execution.doEventsChild = undefined; }
    if (this.pending === undefined) this.pending = x.queue.filter((e) => x.program.handlers.has(e.kind));
    while (this.k < this.pending.length) {
      const e = this.pending[this.k++];
      const index = x.queue.indexOf(e);
      if (index < 0) continue; // removed meanwhile (rebinding by an earlier handler)
      x.queue.splice(index, 1);
      const child = x.startHandler(e, execution);
      execution.doEventsChild = child;
      this.waiting = true;
      return x.block(fiber, new ExecutionWait(child));
    }
    fiber.flow = Flow.normal;
    return Next.done;
  }

  override fail(_x: ScriptInstance, error: unknown): Next {
    if (this.waiting) this.act.fiber.execution.doEventsChild = undefined;
    throw error;
  }
}
