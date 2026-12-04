// Translated from CharacterRuntime.NET (MIT).
//
// Heap evaluation of expressions with blocking operands, and member calls (§8.3, §10.2).

import type { BoundExpression, BoundMemberCall } from '../binding/bound-nodes.js';
import { ScalarType } from '../binding/bound-types.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import { ScriptArgument, type ScriptObject, type ScriptOperation } from './host-port.js';
import { Next, OperationWait, Resumable, ScriptAbort, type Activation } from './runtime.js';
import type { ObjectMember } from '../binding/members.js';
import type { ScriptInstance } from './script-instance.js';
import { objectOperand, slotObject, slotValue, type Slot } from './storage.js';

/** An ordinary operation (§9.4) leases its object: requests, property writes, `DismissBalloon` and host methods. */
export function isOrdinary(member: ObjectMember): boolean {
  return member.isRequest || member.isHostCall || member.character === 'DismissBalloon';
}

/**
 * An expression with blocking operands (heap evaluation): evaluates the operands in order, each directly or by its own task, then the
 * expression (`ScriptInstance.finishGathered`).
 * @internal
 */
export class GatherTask extends Resumable {
  private readonly values: Slot[] = [];
  private started = false;

  constructor(
    private readonly act: Activation,
    private readonly expression: BoundExpression,
    private readonly operands: readonly BoundExpression[],
    private readonly pathCount: number,
  ) {
    super();
  }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    if (this.started) this.values.push(fiber.acc);
    else this.started = true;
    while (this.values.length < this.operands.length) {
      if (x.evalOrPush(this.act, this.operands[this.values.length])) return Next.call;
      this.values.push(fiber.acc);
    }
    fiber.acc = x.finishGathered(this.act, this.expression, this.values, this.pathCount);
    return Next.done;
  }
}

/** The prepared path of a designator with blocking path expressions (heap evaluation): left in `fiber.path`. @internal */
export class PrepareTask extends Resumable {
  private readonly operands: BoundExpression[] = [];
  private readonly values: Slot[] = [];
  private started = false;

  constructor(private readonly act: Activation, x: ScriptInstance, reference: BoundExpression) {
    super();
    x.pathExpressions(reference, this.operands);
  }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    if (this.started) this.values.push(fiber.acc);
    else this.started = true;
    while (this.values.length < this.operands.length) {
      if (x.evalOrPush(this.act, this.operands[this.values.length])) return Next.call;
      this.values.push(fiber.acc);
    }
    fiber.path = this.values;
    return Next.done;
  }
}

/**
 * A member call (§8.3, §10.2): the target (error 91 for `Nothing`), the arguments in written order (then the filled defaults), the
 * request limit (1050), the branch lease (§9.4, 1030), then the host call. A pending operation is a blocking point (§9.2); its failure is
 * raised when the statement resumes. A host function's value is converted to the declared type (1060 when it does not convert).
 * @internal
 */
export class MemberCallTask extends Resumable {
  private readonly order: number[];
  private readonly args: ScriptArgument[];
  private pc = 0;
  private k = 0;
  private target: ScriptObject | undefined;
  private operation: ScriptOperation | undefined;

  constructor(private readonly act: Activation, private readonly call: BoundMemberCall) {
    super();
    const n = call.member.parameters.length;
    const order = [...call.evaluationOrder];
    const done = new Array<boolean>(n).fill(false);
    for (const i of order) if (i < n) done[i] = true;
    for (let i = 0; i < n; i++) if (!done[i]) order.push(i);
    this.order = order;
    this.args = new Array<ScriptArgument>(n).fill(ScriptArgument.none);
  }

  private store(i: number, slot: Slot): void {
    const e = this.call.arguments_[i];
    if (e === undefined) { this.args[i] = ScriptArgument.none; return; }
    if (e.type.isObject) {
      const o = slotObject(slot);
      this.args[i] = o === null ? ScriptArgument.none : ScriptArgument.ofObject(o);
    } else {
      this.args[i] = ScriptArgument.ofValue(slotValue(slot));
    }
  }

  override step(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    for (;;) {
      switch (this.pc) {
        case 0:
          this.pc = 1;
          if (x.evalOrPush(this.act, this.call.target)) return Next.call;
          break;
        case 1:
          this.target = objectOperand(fiber.acc);
          this.pc = 2;
          break;
        case 2: {
          while (this.k < this.order.length) {
            const i = this.order[this.k];
            const e = i < this.call.arguments_.length ? this.call.arguments_[i] : undefined;
            if (e === undefined) { this.args[i] = ScriptArgument.none; this.k++; continue; }
            this.pc = 3;
            if (x.evalOrPush(this.act, e)) return Next.call;
            this.store(i, fiber.acc);
            this.k++;
            this.pc = 2;
          }
          this.pc = 4;
          return this.invoke(x);
        }
        case 3:
          this.store(this.order[this.k], fiber.acc);
          this.k++;
          this.pc = 2;
          break;
        default:
          return this.finish(x);
      }
    }
  }

  private invoke(x: ScriptInstance): Next {
    const fiber = this.act.fiber;
    const member = this.call.member;
    if (member.isRequest) {
      fiber.execution.requests++;
      if (fiber.execution.requests > x.limits.maxRequestsPerExecution) throw new ScriptRuntimeError(ScriptErrors.limitExceeded);
    }
    if (isOrdinary(member)) x.lease(fiber, this.target!);
    const operation = x.host.invoke(this.act.context, this.target!, member, this.args.slice());
    this.operation = operation;
    if (operation.isPending) return x.block(fiber, new OperationWait(operation, member.isHostCall));
    return this.finish(x);
  }

  private finish(x: ScriptInstance): Next {
    const operation = this.operation!;
    switch (operation.state) {
      case 'failed':
        throw new ScriptRuntimeError(operation.errorNumber, operation.errorDescription ?? ScriptErrors.describe(operation.errorNumber),
          operation.errorSource);
      case 'completed': break;
      default: throw new ScriptAbort(this.act.fiber.execution.endRequested);
    }
    const type = this.call.member.valueType;
    if (!(type instanceof ScalarType)) { this.act.fiber.acc = null; return Next.done; }
    const result = operation.result;
    const converted = result === undefined ? undefined : x.convertForEntry(result, type);
    if (converted !== undefined) {
      this.act.fiber.acc = x.checkLength(converted);
      return Next.done;
    }
    throw new ScriptRuntimeError(ScriptErrors.hostCallFailed, undefined, this.target!.sourceName);
  }
}
