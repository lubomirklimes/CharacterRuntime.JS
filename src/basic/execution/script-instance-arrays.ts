// Translated from CharacterRuntime.NET (MIT).
//
// `ReDim` and `Erase` (§5.2) as heap tasks; the array operations themselves are members of `ScriptInstance`.

import { BoundVariableReference, type BoundErase, type BoundReDim, type BoundReference } from '../binding/bound-nodes.js';
import { ScriptValue } from '../values/script-value.js';
import { Flow, Next, Resumable, type Activation } from './runtime.js';
import type { ScriptInstance } from './script-instance.js';
import { slotArray, slotValue, type Slot } from './storage.js';

/** True when an array designator is an array parameter (its fixed-size array cannot be erased, §5.2). */
export function isArrayParameter(target: BoundReference): boolean {
  return target instanceof BoundVariableReference && target.variable.kind === 'parameter';
}

const ZERO = ScriptValue.long(0);

/** `ReDim [Preserve]` (§5.2), item by item: the target's path, then its bounds (left to right), then the checks and the allocation. @internal */
export class ReDimTask extends Resumable {
  private item = 0;
  private pc = 0;
  private path: Slot[] = [];
  private lower: number[] = [];
  private upper: number[] = [];

  constructor(private readonly act: Activation, private readonly r: BoundReDim) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    const r = this.r;
    for (;;) {
      switch (this.pc) {
        case 0: // the next item: its path
          if (this.item >= r.items.length) { fiber.flow = Flow.normal; return Next.done; }
          this.pc = 1;
          if (x.prepareOrPush(act, r.items[this.item].target)) return Next.call;
          break;
        case 1:
          this.path = fiber.path;
          this.lower = [];
          this.upper = [];
          this.pc = 2;
          break;
        case 2: { // the next bound: its lower bound
          const bounds = r.items[this.item].bounds;
          if (this.upper.length >= bounds.length) { this.pc = 5; break; }
          this.pc = 3;
          const lo = bounds[this.upper.length].lower;
          if (lo !== undefined) {
            if (x.evalOrPush(act, lo)) return Next.call;
          } else {
            fiber.acc = ZERO;
          }
          break;
        }
        case 3:
          this.lower.push(slotValue(fiber.acc).longValue ?? 0);
          this.pc = 4;
          if (x.evalOrPush(act, r.items[this.item].bounds[this.upper.length].upper)) return Next.call;
          break;
        case 4:
          this.upper.push(slotValue(fiber.acc).longValue ?? 0);
          this.pc = 2;
          break;
        default: {
          act.statement = r.id;
          const array = slotArray(x.resolvePath(act, r.items[this.item].target, this.path).location.slot);
          x.reDim(array, r.preserve, this.lower, this.upper);
          this.item++;
          this.pc = 0;
          break;
        }
      }
    }
  }
}

/** `Erase` (§5.2), target by target. @internal */
export class EraseTask extends Resumable {
  private k = 0;
  private pc = 0;

  constructor(private readonly act: Activation, private readonly e: BoundErase) { super(); }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    for (;;) {
      if (this.pc === 0) {
        if (this.k >= this.e.targets.length) { fiber.flow = Flow.normal; return Next.done; }
        this.pc = 1;
        if (x.prepareOrPush(act, this.e.targets[this.k])) return Next.call;
      }
      act.statement = this.e.id;
      const target = this.e.targets[this.k];
      const array = slotArray(x.resolvePath(act, target, fiber.path).location.slot);
      x.erase(array, isArrayParameter(target));
      this.k++;
      this.pc = 0;
    }
  }
}
