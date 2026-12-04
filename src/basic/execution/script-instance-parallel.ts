// Translated from CharacterRuntime.NET (MIT).
//
// `Parallel` (§9.4).

import type { BoundBranch, BoundParallel } from '../binding/bound-nodes.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import {
  Activation, Flow, Next, ParallelWait, Resumable, ScriptAbort, ScriptFiber, ScriptRaisedError, parallelResolved, type Frame,
} from './runtime.js';
import { BlockTask } from './script-instance-statements.js';
import type { ScriptInstance } from './script-instance.js';

/**
 * `Parallel [Any]`: resolves the branches' write sets to storage units (error 1032 at the statement when two intersect, before any
 * branch runs); starts the branches in source order at this logical time, each until its first blocking point (a branch is not started
 * once the block is decided); then waits until the block is decided in a later settle round:
 * - a branch failed: the others are cancelled (source order), the first failure in source order is raised here, the other failures are
 *   reported as unhandled `script-error` events and discarded;
 * - `Any`: the first branch in source order that finished normally wins; the others are cancelled;
 * - otherwise: every branch finished.
 * The leases of the branches pass back to the enclosing branch at `End Parallel`. Branch scheduling is deterministic: no Promise
 * ordering is involved.
 * @internal
 */
export class ParallelTask extends Resumable {
  private pc = 0;
  private children: ScriptFiber[] | undefined;
  private next = 0;
  private finalized = false;

  constructor(private readonly act: Activation, private readonly p: BoundParallel) { super(); }

  override step(x: ScriptInstance): Next {
    const parent = this.act.fiber;
    const p = this.p;
    if (this.pc === 0) {
      const frame = this.act.frame;
      const sets: Set<string>[] = [];
      for (let i = 0; i < p.branches.length; i++) {
        const set = new Set(p.branches[i].writeSet.map((v) => x.unitOf(frame, v).key));
        for (let j = 0; j < i; j++) {
          for (const key of set) if (sets[j].has(key)) throw new ScriptRuntimeError(ScriptErrors.storageInUse);
        }
        sets.push(set);
      }
      const outer = [...parent.outer, ...parent.stack.slice(0, -1)];
      const children: ScriptFiber[] = [];
      for (let i = 0; i < p.branches.length; i++) {
        const branch = p.branches[i];
        const child = new ScriptFiber(parent.execution, parent, branch, i);
        child.outer = outer;
        child.body = () => new BranchTask(child, frame, branch);
        children.push(child);
      }
      this.children = children;
      parent.children = children;
      this.pc = 1;
    }
    const children = this.children!;
    if (this.pc === 1) {
      while (this.next < children.length) {
        if (ParallelTask.decided(children, p.isAny)) break;
        parent.throwIfCancelled();
        const child = children[this.next++];
        x.resume(child);
        // the debugger suspended the instance inside the branch: start no further branch until that branch has reached its next
        // blocking point after the instance is resumed (§16.6 "Suspension points")
        if (x.heldByDebugger(child)) return x.holdForSuspension(parent, child);
        // the advance budget ran out inside the branch: stop here too, so the next settle continues the branch first
        if (x.budget.isExhausted) return x.pauseForBudget(parent);
      }
      this.pc = 2;
    }
    if (!parallelResolved(children, p.isAny)) return x.block(parent, new ParallelWait(parent, p.isAny));
    parent.throwIfCancelled();
    const failures = children.filter((c) => c.state === 'finished' && c.outcome === 'failed');
    const winner = failures.length === 0 && p.isAny ? children.find((c) => c.state === 'finished' && c.outcome === 'completed') : undefined;
    if (failures.length > 0 || winner !== undefined) {
      for (const c of children) {
        if (c.state === 'finished') continue;
        const started = c.state !== 'notStarted';
        x.cancelFiber(c);
        if (started) x.host.branchCancelled(c);
      }
    }
    if (failures.length > 0) {
      for (let i = 1; i < failures.length; i++) {
        x.host.observe({ kind: 'error', execution: parent.execution, error: failures[i].failure!.info, handled: false });
      }
      throw failures[0].failure!;
    }
    this.finalize(x);
    parent.flow = Flow.normal;
    return Next.done;
  }

  /** A branch failed, or a `Parallel Any` branch finished normally. */
  static decided(children: readonly ScriptFiber[], any: boolean): boolean {
    return children.some((c) => c.state === 'finished' && (c.outcome === 'failed' || (any && c.outcome === 'completed')));
  }

  private finalize(x: ScriptInstance): void {
    const children = this.children;
    if (children === undefined || this.finalized) return;
    this.finalized = true;
    const parent = this.act.fiber;
    // cancellation of the enclosing execution: the branches were cancelled first (innermost first, §9.4)
    for (const c of children) if (c.state !== 'finished') x.cancelFiber(c);
    parent.children = undefined;
    const leases = parent.execution.leases;
    for (const [key, lease] of [...leases]) {
      if (parent.isAncestor(lease.holder)) leases.set(key, { target: lease.target, holder: parent });
    }
    const s = x.stepFiber;
    if (s !== undefined && parent.isAncestor(s)) x.retargetStep(parent);
  }

  override fail(x: ScriptInstance, error: unknown): Next {
    this.finalize(x);
    throw error;
  }
}

/** The body of a branch: its own activation (own `On Error` state, §9.4) over the shared frame of the procedure. @internal */
export class BranchTask extends Resumable {
  private readonly act: Activation;
  private pc = 0;

  constructor(private readonly child: ScriptFiber, frame: Frame, branch: BoundBranch) {
    super();
    this.act = new Activation(child, frame, branch.body);
  }

  override step(x: ScriptInstance): Next {
    const child = this.child;
    if (this.pc === 0) {
      child.stack.push(this.act);
      this.pc = 1;
      if (x.clause(this.act, child.branch!.id)) return Next.suspend;
    }
    if (this.pc === 1) {
      this.pc = 2;
      x.push(child, new BlockTask(this.act, this.act.body, 0));
      return Next.call;
    }
    child.outcome = 'completed';
    return this.finish(x);
  }

  override fail(x: ScriptInstance, error: unknown): Next {
    const child = this.child;
    if (error instanceof ScriptRaisedError) {
      child.outcome = 'failed';
      child.failure = error;
    } else if (error instanceof ScriptAbort) {
      child.outcome = 'cancelled';
    } else {
      child.outcome = 'cancelled';
      if (x.fault === undefined) x.fault = { error };
    }
    return this.finish(x);
  }

  private finish(x: ScriptInstance): Next {
    const child = this.child;
    child.stack = [];
    child.state = 'finished';
    if (x.stepFiber === child) x.retargetStep(child.parent!);
    return Next.done;
  }
}
