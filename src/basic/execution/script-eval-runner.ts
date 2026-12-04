// Translated from CharacterRuntime.NET (MIT).

import { CharacterScript } from '../binding/character-script.js';
import type { ObjectMember } from '../binding/members.js';
import type { EventSymbol } from '../binding/symbols.js';
import { checkedLimits, type ScriptLimitsInput } from '../syntax/character-script-parse.js';
import type { ScriptDiagnostic } from '../syntax/script-diagnostic.js';
import { ASCII } from '../syntax/source-text.js';
import type { ScriptParseResult } from '../syntax/script-syntax-tree.js';
import { ScriptErrors, ScriptRuntimeError } from '../values/script-errors.js';
import type { ScriptValue } from '../values/script-value.js';
import {
  ScriptStatementBudget, type ScriptArgument, type ScriptCallContext, type ScriptEngineHost, type ScriptObject, type ScriptOperation,
} from './host-port.js';
import type { ScriptObservation } from './observations.js';
import { ScriptInstance, type ScriptNamedArgument } from './script-instance.js';

/** A `script-error` of the evaluation (CF §13.4 `errors`). */
export interface ScriptEvalErrorEvent {
  readonly number: number;
  readonly statement: number;
  readonly handled: boolean;
}

/** A `RaiseEvent` of the evaluation (CF §13.4 `raised`). */
export interface ScriptEvalRaised {
  readonly event: string;
  readonly arguments: readonly ScriptValue[];
}

/**
 * The result of a BASIC-only evaluation (Conformance.md §13.4 `script-eval`): validation diagnostics (when validation reports an error,
 * or the program cannot run), or refusal codes of `createInstance`/`run`, or the execution's status (`completed`, `failed`, `ended`,
 * `running`), the raised events, every `script-error` and the final error.
 */
export interface ScriptEvalResult {
  readonly diagnostics?: readonly ScriptDiagnostic[];
  readonly refused?: readonly string[];
  readonly status?: 'completed' | 'failed' | 'ended' | 'running';
  readonly raised: readonly ScriptEvalRaised[];
  readonly errors: readonly ScriptEvalErrorEvent[];
  /** The final error (number, statement), or undefined. */
  readonly error?: { readonly number: number; readonly statement: number };
}

/** Options of `ScriptEvalRunner.run`. */
export interface ScriptEvalOptions {
  /** The entry point (default `Main`). */
  readonly entry?: string;
  readonly positional?: readonly ScriptValue[];
  readonly named?: readonly ScriptNamedArgument[];
  /** The instance seed (default 0). */
  readonly seed?: number | bigint;
  readonly limits?: ScriptLimitsInput;
  /** The per-advance work-unit budget (default 1,000,000). */
  readonly advanceBudget?: number;
}

/** A host without objects (every object operation is unreachable: no handle ever exists). */
class EvalHost implements ScriptEngineHost {
  private ids = 0;
  now = 0;
  readonly raised: ScriptEvalRaised[] = [];
  readonly errors: ScriptEvalErrorEvent[] = [];

  nextExecutionId(): number {
    return ++this.ids;
  }

  observe(observation: ScriptObservation): void {
    if (observation.kind === 'raised') this.raised.push({ event: observation.event, arguments: observation.arguments });
    else if (observation.kind === 'error') {
      this.errors.push({ number: observation.error.number, statement: observation.error.statement, handled: observation.handled });
    }
  }

  loadCharacter(_context: ScriptCallContext, _id: string): ScriptObject { throw new ScriptRuntimeError(ScriptErrors.characterUnavailable); }
  hostCharacter(_context: ScriptCallContext, _name: string): ScriptObject { throw new ScriptRuntimeError(ScriptErrors.characterUnavailable); }
  hostObject(_context: ScriptCallContext, _name: string, _interfaceName: string): ScriptObject {
    throw new ScriptRuntimeError(ScriptErrors.characterUnavailable);
  }
  loadResource(_context: ScriptCallContext, _id: string): ScriptObject { throw new ScriptRuntimeError(ScriptErrors.resourceNotFound); }
  loadResString(_context: ScriptCallContext, _id: string): string { throw new ScriptRuntimeError(ScriptErrors.resourceNotFound); }
  getProperty(_context: ScriptCallContext, _target: ScriptObject, _member: ObjectMember): ScriptValue { throw noObjects(); }
  setProperty(_context: ScriptCallContext, _target: ScriptObject, _member: ObjectMember, _value: ScriptValue): void { throw noObjects(); }
  invoke(_context: ScriptCallContext, _target: ScriptObject, _member: ObjectMember, _args: readonly ScriptArgument[]): ScriptOperation {
    throw noObjects();
  }
  unload(_context: ScriptCallContext, _character: ScriptObject): void { throw noObjects(); }
  raiseEvent(_context: ScriptCallContext, _event: EventSymbol, _args: readonly ScriptValue[]): void {}
  executionFinished(): void {}
  branchCancelled(): void {}
  instanceEnded(): void {}
}

function noObjects(): Error {
  return new Error('The script-eval host has no objects.');
}

function evaluate(parsed: ScriptParseResult, options: ScriptEvalOptions): ScriptEvalResult {
  const tree = parsed.tree;
  if (!parsed.success || tree === undefined) return { diagnostics: parsed.diagnostics, raised: [], errors: [] };
  const { program, diagnostics } = CharacterScript.bind(tree);
  if (!program.isExecutable) return { diagnostics, raised: [], errors: [] };

  const host = new EvalHost();
  const limits = options.limits === undefined ? undefined : checkedLimits(options.limits);
  const created = ScriptInstance.create(program, host, options.seed ?? 0, limits);
  const instance = created.instance;
  if (instance === undefined) return { refused: [...created.refusals].sort(ASCII.ordinalCompare), raised: [], errors: [] };
  instance.budget.limit = options.advanceBudget ?? ScriptStatementBudget.defaultLimit;
  const started = instance.run(options.entry ?? 'Main', options.positional, options.named);
  const execution = started.execution;
  if (execution === undefined) return { refused: [...started.refusals].sort(ASCII.ordinalCompare), raised: [], errors: [] };

  // one advance per Sleep deadline (§9.3): settle at T, then move T to the next deadline; an advance the budget stopped is followed by
  // another at the same T
  for (;;) {
    instance.budget.reset();
    instance.settle();
    if (execution.status !== 'running') break;
    if (instance.isStoppedByBudget) continue;
    const next = instance.nextSleepDeadline(host.now);
    if (next === undefined) break;
    host.now = next;
  }
  instance.dispose();

  let status: 'completed' | 'failed' | 'ended' | 'running';
  switch (execution.status) {
    case 'completed': status = 'completed'; break;
    case 'failed': status = 'failed'; break;
    case 'ended': status = 'ended'; break;
    default: status = 'running'; break;
  }
  const e = execution.error;
  return {
    status, raised: host.raised, errors: host.errors,
    ...(status === 'failed' && e !== undefined ? { error: { number: e.number, statement: e.statement } } : {}),
  };
}

/**
 * The headless runner of the conformance kind `script-eval` (CF §13.4): validates without an environment, creates one instance with no
 * characters, host objects or resources (`LoadCharacter`/`HostCharacter` raise 1031, `LoadResource`/`LoadResString` 1040), runs the
 * entry and advances the logical clock to each `Sleep` deadline while the execution sleeps. An execution that waits for anything else can
 * never continue: the run stops with status `running`.
 */
export const ScriptEvalRunner = {
  /** Runs the text of a script, or its exact UTF-8 bytes (CF §13.1 `sourceBase64`). */
  run(source: string | Uint8Array, options: ScriptEvalOptions = {}): ScriptEvalResult {
    return evaluate(CharacterScript.parse(source, options.limits), options);
  },
} as const;
