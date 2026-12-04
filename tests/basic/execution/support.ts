// A scriptable fake host for the interpreter tests (the .NET/Swift ExecutionTestSupport).

import {
  CharacterScript, type BoundProgram, type EventSymbol, type ObjectKind, type ObjectMember, type ScalarType, type ScriptEnvironment,
} from '../../../src/basic/binding/index.js';
import { ScriptLimits, type ScriptLimitValues } from '../../../src/basic/syntax/index.js';
import {
  ScriptErrors, ScriptFormatting, ScriptRuntimeError, ScriptValue,
} from '../../../src/basic/values/index.js';
import {
  ScriptEvalRunner, ScriptInstance, ScriptOperation, type ScriptArgument, type ScriptCallContext, type ScriptEngineHost,
  type ScriptEvalErrorEvent, type ScriptEvalResult, type ScriptExecution, type ScriptFiber, type ScriptNamedArgument, type ScriptObject,
  type ScriptObservation, type ScriptStackEntry,
} from '../../../src/basic/execution/index.js';
import { exampleEnvironment } from '../binding/support.js';

export { exampleEnvironment };

/** An object handle of the test host. */
export class TestObject implements ScriptObject {
  readonly properties = new Map<string, ScriptValue>();
  constructor(readonly kind: ObjectKind, readonly sourceName: string) {}
  toString(): string { return this.sourceName; }
}

/** A member call the test host received. */
export interface TestCall {
  readonly target: TestObject;
  readonly member: string;
  readonly args: readonly ScriptArgument[];
  readonly context: ScriptCallContext;
  operation: ScriptOperation;
  readonly time: number;
}

/**
 * Characters by id (one handle per id while loaded), host objects by binding name, member calls recorded with their operation (pending
 * by default for requests and host calls, completed for control methods), and every observation. The clock is set by the tests (or by
 * `advance`).
 */
export class TestHost implements ScriptEngineHost {
  ids = 0;
  readonly characters = new Map<string, TestObject>();
  now = 0;
  readonly observations: ScriptObservation[] = [];
  readonly calls: TestCall[] = [];
  readonly raised: { event: string; args: readonly ScriptValue[] }[] = [];
  readonly cancelledBranches: ScriptFiber[] = [];
  readonly finished: ScriptExecution[] = [];
  readonly hostObjects = new Map<string, TestObject>();
  readonly resStrings = new Map<string, string>();
  /** Decides the operation of a call; undefined: requests and host calls stay pending, everything else completes. */
  onInvoke: ((call: TestCall) => ScriptOperation | undefined) | undefined;
  onRaise: ((event: EventSymbol, args: readonly ScriptValue[]) => void) | undefined;
  ended = 0;

  nextExecutionId(): number { return ++this.ids; }
  observe(observation: ScriptObservation): void { this.observations.push(observation); }

  character(id: string): TestObject {
    const key = id.toLowerCase();
    let c = this.characters.get(key);
    if (c === undefined) {
      c = new TestObject('character', id.charAt(0).toUpperCase() + id.substring(1));
      this.characters.set(key, c);
    }
    return c;
  }

  loadCharacter(_context: ScriptCallContext, id: string): ScriptObject {
    if (id.startsWith('missing')) throw new ScriptRuntimeError(ScriptErrors.characterUnavailable);
    return this.character(id);
  }
  hostCharacter(_context: ScriptCallContext, name: string): ScriptObject { return this.character(name); }
  hostObject(_context: ScriptCallContext, name: string): ScriptObject {
    let o = this.hostObjects.get(name.toLowerCase());
    if (o === undefined) {
      o = new TestObject('host', name);
      this.hostObjects.set(name.toLowerCase(), o);
    }
    return o;
  }
  loadResource(_context: ScriptCallContext, id: string): ScriptObject { return new TestObject('resource', id); }
  loadResString(_context: ScriptCallContext, id: string): string {
    const s = this.resStrings.get(id.toLowerCase());
    if (s === undefined) throw new ScriptRuntimeError(ScriptErrors.resourceNotFound);
    return s;
  }

  getProperty(_context: ScriptCallContext, target: ScriptObject, member: ObjectMember): ScriptValue {
    const o = target as TestObject;
    const v = o.properties.get(member.name.toLowerCase());
    if (v !== undefined) return v;
    return member.name === 'Name' ? ScriptValue.string(o.sourceName) : ScriptValue.defaultValue((member.valueType as ScalarType).scalar);
  }

  setProperty(_context: ScriptCallContext, target: ScriptObject, member: ObjectMember, value: ScriptValue): void {
    if (member.name === 'Scale' && (value.numericValue ?? 0) <= 0) throw new ScriptRuntimeError(ScriptErrors.invalidProcedureCall);
    (target as TestObject).properties.set(member.name.toLowerCase(), value);
  }

  invoke(context: ScriptCallContext, target: ScriptObject, member: ObjectMember, args: readonly ScriptArgument[]): ScriptOperation {
    const call: TestCall = { target: target as TestObject, member: member.name, args, context, operation: ScriptOperation.done(), time: this.now };
    call.operation = this.onInvoke?.(call) ?? (member.isRequest || member.isHostCall ? new ScriptOperation() : ScriptOperation.done());
    this.calls.push(call);
    return call.operation;
  }

  unload(_context: ScriptCallContext, character: ScriptObject): void {
    const o = character as TestObject;
    if (o.sourceName === 'Guide') throw new ScriptRuntimeError(ScriptErrors.invalidProcedureCall);
    this.characters.delete(o.sourceName.toLowerCase());
  }

  raiseEvent(_context: ScriptCallContext, event: EventSymbol, args: readonly ScriptValue[]): void {
    this.raised.push({ event: event.name, args });
    this.onRaise?.(event, args);
  }

  executionFinished(execution: ScriptExecution): void { this.finished.push(execution); }
  branchCancelled(branch: ScriptFiber): void { this.cancelledBranches.push(branch); }
  instanceEnded(): void { this.ended++; }

  /** The pending operations, oldest first. */
  get pending(): TestCall[] { return this.calls.filter((c) => c.operation.isPending); }

  /** The `script-error` events as (number, statement, handled). */
  get errors(): ScriptEvalErrorEvent[] {
    const list: ScriptEvalErrorEvent[] = [];
    for (const o of this.observations) {
      if (o.kind === 'error') list.push({ number: o.error.number, statement: o.error.statement, handled: o.handled });
    }
    return list;
  }

  get errorPairs(): [number, boolean][] { return this.errors.map((e) => [e.number, e.handled]); }

  /** The raised events, formatted as text, one string per event: "Name a, b". */
  get out(): string[] {
    return this.raised.map((r) => (r.args.length === 0 ? r.event : r.event + ' ' + r.args.map(text).join(', ')));
  }

  get pausedReports(): { statement: number; byBreakpoint: boolean; reason: string; branch: readonly number[]; callStack: readonly ScriptStackEntry[] }[] {
    const list: { statement: number; byBreakpoint: boolean; reason: string; branch: readonly number[]; callStack: readonly ScriptStackEntry[] }[] = [];
    for (const o of this.observations) {
      if (o.kind === 'paused') {
        list.push({ statement: o.statement, byBreakpoint: o.reason === 'breakpoint', reason: o.reason, branch: o.branch, callStack: o.callStack });
      }
    }
    return list;
  }

  get takenByHandler(): number { return this.observations.filter((o) => o.kind === 'eventTaken' && o.byHandler).length; }
  get droppedEvents(): number { return this.observations.filter((o) => o.kind === 'eventQueued' && o.dropped).length; }
  get removedEvents(): number { return this.observations.filter((o) => o.kind === 'eventRemoved').length; }

  /**
   * A simplified `advance(target)` of §9.3 without agents: settle, then step to each Sleep deadline up to the target. When the advance
   * budget runs out it stops where it is and returns false; calling it again continues.
   */
  advance(instance: ScriptInstance, target: number): boolean {
    instance.budget.reset();
    if (instance.isSuspended) return true;
    instance.settle();
    if (instance.budget.isExhausted) return false;
    while (this.now < target && !instance.isSuspended) {
      const d = instance.nextSleepDeadline(this.now);
      this.now = d !== undefined ? (d < target ? d : target) : target;
      instance.settle();
      if (instance.budget.isExhausted) return false;
    }
    return true;
  }

  /** `advance` repeated until the target is reached; returns the number of calls. */
  advanceFully(instance: ScriptInstance, target: number): number {
    let calls = 1;
    while (!this.advance(instance, target)) calls++;
    return calls;
  }
}

export function text(v: ScriptValue): string {
  const s = v.stringValue;
  if (s !== undefined) return s;
  const b = v.booleanValue;
  if (b !== undefined) return b ? 'True' : 'False';
  return ScriptFormatting.toText(v);
}

export const outEvent = 'Event Out(ByVal S As String)\n';

/** Parses (adding the version line when missing) and binds against the example environment; the program must be executable. */
export function program(body: string, environment?: ScriptEnvironment): BoundProgram {
  const source = /^\s*version/i.test(body) ? body : 'Version 1.0\n' + body;
  const parsed = CharacterScript.parse(source);
  if (!parsed.success || parsed.tree === undefined) throw new Error(parsed.diagnostics.map(String).join('\n'));
  const { program: bound, diagnostics } = CharacterScript.bind(parsed.tree, environment ?? exampleEnvironment());
  if (!bound.isExecutable || diagnostics.some((d) => d.isError)) throw new Error(diagnostics.map(String).join('\n'));
  return bound;
}

export function instance(body: string, host: TestHost, limits?: ScriptLimits, seed: number | bigint = 0): ScriptInstance {
  const created = ScriptInstance.create(program(body), host, seed, limits);
  if (created.instance === undefined) throw new Error(created.refusals.join(', '));
  return created.instance;
}

/** Creates an instance, runs `entry` and settles at T = now. */
export function start(
  body: string, host: TestHost, options: { entry?: string; limits?: ScriptLimits; args?: readonly ScriptValue[] } = {},
): { instance: ScriptInstance; execution: ScriptExecution } {
  const inst = instance(body, host, options.limits);
  const run = inst.run(options.entry ?? 'Main', options.args);
  if (run.execution === undefined) throw new Error(run.refusals.join(', '));
  host.advance(inst, host.now);
  return { instance: inst, execution: run.execution };
}

/** The script-eval runner over a script body (the version line is added). */
export function evaluate(
  body: string,
  options: { limits?: ScriptLimits; seed?: number | bigint; entry?: string; args?: readonly ScriptValue[]; named?: readonly ScriptNamedArgument[] } = {},
): ScriptEvalResult {
  const result = ScriptEvalRunner.run('Version 1.0\n' + body, {
    entry: options.entry, positional: options.args, named: options.named, seed: options.seed, limits: options.limits,
  });
  if (result.diagnostics?.some((d) => d.isError)) throw new Error(result.diagnostics.map(String).join('\n'));
  return result;
}

/** Runs `Main` with the given statements (and `Event Out(ByVal S As String)`). */
export function evalMain(statements: string, declarations = '', limits?: ScriptLimits, seed: number | bigint = 0): ScriptEvalResult {
  return evaluate(outEvent + declarations + '\nPublic Sub Main()\n' + statements + '\nEnd Sub\n', { limits, seed });
}

/** The raised values of an evaluation, one string per event. */
export function out(result: ScriptEvalResult): string[] {
  return result.raised.map((r) => (r.arguments.length === 1 ? text(r.arguments[0]) : r.arguments.map(text).join(', ')));
}

export function errorPairs(result: ScriptEvalResult): [number, boolean][] {
  return result.errors.map((e) => [e.number, e.handled]);
}

export function ev(number: number, statement: number, handled: boolean): ScriptEvalErrorEvent {
  return { number, statement, handled };
}

export function summary(result: ScriptEvalResult): string {
  return `status ${result.status}, refused ${JSON.stringify(result.refused ?? [])}, error ${result.error ? `${result.error.number}@${result.error.statement}` : 'none'}, errors ${JSON.stringify(result.errors)}`;
}

/** The statement id of the first statement whose source starts with `prefix` (trimmed). */
export function statementId(bound: BoundProgram, prefix: string): number {
  const source = bound.tree.text;
  let best = Number.MAX_SAFE_INTEGER;
  for (const [id, s] of bound.statementsById) {
    const span = s.span;
    const end = Math.min(span.end, source.length);
    if (span.start > end) continue;
    if (source.substring(span.start, end).trim().startsWith(prefix)) best = Math.min(best, id);
  }
  return best === Number.MAX_SAFE_INTEGER ? -1 : best;
}

/** The statement id in a script body (the version line is added). */
export function id(body: string, statement: string): number {
  return statementId(program('Version 1.0\n' + body), statement);
}

export function limits(changes: Partial<ScriptLimitValues>): ScriptLimits {
  return new ScriptLimits(changes);
}
