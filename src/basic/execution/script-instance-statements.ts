// Translated from CharacterRuntime.NET (MIT).
//
// Statement lists and error handling (§12.2).

import { BoundCallStatement, type BoundBlock } from '../binding/bound-nodes.js';
import { ScriptRuntimeError } from '../values/script-errors.js';
import { Flow, Next, Resumable, ScriptRaisedError, type Activation } from './runtime.js';
import type { ScriptInstance } from './script-instance.js';

const enum Phase { begin, checkpointed, counted, statement, call, handler }

const EXIT_SCOPE = new Flow('exitScope');

/**
 * Executes a statement list from a start index. Each statement is the unit of error resumption: an error raised while it runs (in its
 * own expressions, in a called procedure that does not handle it, or in a block header) is handled here, with this statement as the
 * resumption statement, by the `On Error` state of the activation. A handler runs on top of the failing statement, so `Resume Next`
 * continues inside the enclosing blocks (loops keep their state); `Resume label` unwinds to the body that owns the label. A handler run
 * (`handlerRun`) never consumes a jump. Before every statement: cancellation (§9.6), the debugger (§16.2), the statement limits (§9.3)
 * and tracing (§16.4).
 * @internal
 */
export class BlockTask extends Resumable {
  private phase = Phase.begin;

  constructor(readonly act: Activation, private block: BoundBlock, private i: number, private readonly handlerRun = false) {
    super();
  }

  /** Reuses the task for another run of a block (loop bodies). */
  reset(block: BoundBlock): void {
    this.block = block;
    this.i = 0;
    this.phase = Phase.begin;
  }

  override step(x: ScriptInstance): Next {
    const act = this.act;
    const fiber = act.fiber;
    for (;;) {
      switch (this.phase) {
        case Phase.begin: {
          const statements = this.block.statements;
          if (this.i >= statements.length) { fiber.flow = Flow.normal; return Next.done; }
          const id = statements[this.i].id;
          act.statement = id;
          fiber.throwIfCancelled();
          this.phase = Phase.checkpointed;
          if (x.debuggerActive && x.checkpoint(act, id)) return Next.suspend;
          break;
        }
        case Phase.checkpointed:
          this.phase = Phase.counted;
          if (x.budget.isExhausted) return x.pauseForBudget(fiber);
          break;
        case Phase.counted: {
          const r = this.countAndExecute(x);
          if (r !== undefined) return r;
          break;
        }
        case Phase.statement: {
          this.phase = Phase.begin;
          const r = this.advance(fiber.flow);
          if (r !== undefined) return r;
          break;
        }
        case Phase.call:
          this.phase = Phase.begin;
          this.i++;
          break;
        case Phase.handler: {
          // the handler block finished
          this.phase = Phase.begin;
          let flow = fiber.flow;
          switch (flow.kind) {
            case 'resumeNext': flow = Flow.normal; break;
            case 'jump': case 'exitScope': break;
            default:
              // the handler ran to the end of the procedure (or Branch): the procedure ends with the handler active
              if (act.inHandler) { fiber.err.clear(); act.inHandler = false; }
              flow = EXIT_SCOPE;
              break;
          }
          const r = this.advance(flow);
          if (r !== undefined) return r;
          break;
        }
      }
    }
  }

  /**
   * Counts the statement and executes it: directly (its flow is applied: undefined continues, `done` ends the block) or by a pushed
   * task (`call`; `phase` becomes `statement`, or `call` for a call statement, whose flow is normal).
   */
  private countAndExecute(x: ScriptInstance): Next | undefined {
    const act = this.act;
    const fiber = act.fiber;
    x.countStatement(act);
    const statement = this.block.statements[this.i];
    if (x.tracing) x.host.observe({ kind: 'statement', execution: fiber.execution, statement: statement.id, branch: fiber.branchPath });
    const flow = x.execute(act, statement);
    if (flow !== undefined) {
      this.phase = Phase.begin;
      return this.advance(flow);
    }
    this.phase = statement instanceof BoundCallStatement ? Phase.call : Phase.statement;
    return Next.call;
  }

  /** Applies a statement's flow: undefined to continue with the next statement, or `done` (the flow is in `fiber.flow`). */
  private advance(flow: Flow): Next | undefined {
    if (flow.kind === 'normal') {
      this.i++;
      return undefined;
    }
    if (flow.kind === 'jump' && !this.handlerRun && flow.label!.block === this.block) {
      this.i = flow.label!.index;
      return undefined;
    }
    this.act.fiber.flow = flow;
    return Next.done;
  }

  override fail(x: ScriptInstance, error: unknown): Next {
    if (this.phase === Phase.handler) throw error; // raised by the handler: it leaves this block
    let raised: ScriptRaisedError;
    if (error instanceof ScriptRaisedError) raised = error;
    else if (error instanceof ScriptRuntimeError) raised = x.raise(this.act, error);
    else throw error;
    // HandleError (§12.2) for an error whose resumption statement is the one that just failed
    const act = this.act;
    if (raised.fatal || act.inHandler) throw raised;
    const fiber = act.fiber;
    switch (act.mode) {
      case 'ResumeNext':
        fiber.err.set(raised.info);
        x.host.observe({ kind: 'error', execution: fiber.execution, error: raised.info, handled: true });
        this.phase = Phase.begin;
        this.i++;
        return Next.call;
      case 'GoTo': {
        const label = act.label;
        if (label === undefined) throw raised;
        fiber.err.set(raised.info);
        x.host.observe({ kind: 'error', execution: fiber.execution, error: raised.info, handled: true });
        act.inHandler = true;
        this.phase = Phase.handler;
        x.push(fiber, new BlockTask(act, label.block, label.index, true));
        return Next.call;
      }
      default:
        throw raised;
    }
  }
}
