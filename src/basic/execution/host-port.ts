// Translated from CharacterRuntime.NET (MIT).
//
// The object binding port of CharacterScript.md §14: the only way the portable engine reaches characters, resources and host objects.
// The hosting layer (the CharacterRuntime adapter and the host capability adapter) implements `ScriptEngineHost`; the headless runner of
// the conformance kind script-eval implements it without any object (`ScriptEvalRunner`). The engine knows objects only as opaque handles
// and members only as the binder's `ObjectMember` descriptors.

import type { ObjectKind } from '../binding/bound-types.js';
import type { ObjectMember } from '../binding/members.js';
import type { EventSymbol } from '../binding/symbols.js';
import type { ScriptValue } from '../values/script-value.js';
import type { ScriptObservation } from './observations.js';
import type { ScriptExecution, ScriptFiber } from './runtime.js';
import type { ScriptInstance } from './script-instance.js';

/**
 * An opaque handle of an object a script holds (§6.1: a character, a resource or a host object). `Is` (§6.5), leases (§9.4) and event
 * subscriptions (§9.5) compare handles by identity (`===`): the host must give one handle per agent (or resource, or bound object) per
 * instance, and a new handle after an `Unload` and a new `LoadCharacter` (§8.1). A handle must be a plain host object: never a
 * `ScriptValue` or an engine storage object.
 */
export interface ScriptObject {
  readonly kind: ObjectKind;
  /** `Err.Source` for failures of this object (§12.2): the character's `Name` or the host binding name. */
  readonly sourceName: string;
}

/** Where a host operation comes from: the execution, its branch (§9.4) and the statement (§16.4 events). */
export class ScriptCallContext {
  constructor(readonly execution: ScriptExecution, readonly branch: ScriptFiber, readonly statement: number) {}
}

export type ScriptOperationState = 'pending' | 'completed' | 'failed' | 'abandoned';

/**
 * One argument of a member call (`ScriptEngineHost.invoke`): a scalar already converted to the parameter type, an object, or none (an
 * omitted optional parameter without default, or `Nothing`).
 */
export class ScriptArgument {
  private constructor(
    /** The scalar argument, or undefined. */
    readonly value: ScriptValue | undefined,
    /** The object argument, or undefined. */
    readonly object: ScriptObject | undefined,
  ) {}

  /** No value: an omitted optional parameter without default, or `Nothing`. */
  static readonly none = new ScriptArgument(undefined, undefined);

  static ofValue(value: ScriptValue): ScriptArgument {
    return new ScriptArgument(value, undefined);
  }

  static ofObject(object: ScriptObject): ScriptArgument {
    return new ScriptArgument(undefined, object);
  }

  get isNone(): boolean {
    return this.value === undefined && this.object === undefined;
  }
}

function checkErrorNumber(number: number): void {
  if (!Number.isInteger(number) || number < -2147483648 || number > 2147483647) {
    throw new RangeError(`An error number is a 32-bit integer; it is ${number}.`);
  }
}

/**
 * A member call in progress (§8.3 request methods, §10.2 host methods, control methods). The host returns it from
 * `ScriptEngineHost.invoke` completed (the statement continues at once) or pending (a blocking point, §9.2). The host later calls
 * `complete` or `fail`; the waiting statement resumes in the next settle round (§9.3). When the waiting execution or branch is cancelled
 * the engine calls `abandon`, which invokes `abandoned` once; a later completion is ignored (§10.2 "Cancellation").
 */
export class ScriptOperation {
  private stateValue: ScriptOperationState = 'pending';
  private resultValue: ScriptValue | undefined;
  private number = 0;
  private sourceText = '';
  private descriptionText: string | undefined;
  /** Called once when the engine abandons a pending operation (cancellation). */
  abandoned: (() => void) | undefined;
  /** Called when a pending operation completes or fails. */
  changed: (() => void) | undefined;

  /** A pending operation. */
  constructor() {}

  static done(result?: ScriptValue): ScriptOperation {
    const o = new ScriptOperation();
    o.stateValue = 'completed';
    o.resultValue = result;
    return o;
  }

  static error(number: number, source: string, description?: string): ScriptOperation {
    checkErrorNumber(number);
    const o = new ScriptOperation();
    o.stateValue = 'failed';
    o.number = number;
    o.sourceText = source;
    o.descriptionText = description;
    return o;
  }

  get state(): ScriptOperationState {
    return this.stateValue;
  }

  /**
   * The value of a host `function` (converted by the engine to the declared type; a value that does not convert is error 1060,
   * §10.2); undefined for subs and requests.
   */
  get result(): ScriptValue | undefined {
    return this.resultValue;
  }

  get errorNumber(): number {
    return this.number;
  }

  get errorSource(): string {
    return this.sourceText;
  }

  get errorDescription(): string | undefined {
    return this.descriptionText;
  }

  get isPending(): boolean {
    return this.stateValue === 'pending';
  }

  /** Completes a pending operation; ignored when it is not pending. */
  complete(result?: ScriptValue): void {
    if (this.stateValue !== 'pending') return;
    this.stateValue = 'completed';
    this.resultValue = result;
    this.changed?.();
  }

  /**
   * Fails a pending operation with a run-time error (request failures 1001–1012, 1020; host failures 1060, 438, 20,000–29,999);
   * ignored when it is not pending.
   */
  fail(number: number, source: string, description?: string): void {
    if (this.stateValue !== 'pending') return;
    checkErrorNumber(number);
    this.stateValue = 'failed';
    this.number = number;
    this.sourceText = source;
    this.descriptionText = description;
    this.changed?.();
  }

  /** Cancellation by the engine: invokes `abandoned` once. @internal */
  abandon(): void {
    if (this.stateValue !== 'pending') return;
    this.stateValue = 'abandoned';
    const a = this.abandoned;
    this.abandoned = undefined;
    a?.();
  }
}

/**
 * The engine's view of its host (§14 "Object binding port"; .NET `IScriptHost`). Every method is called synchronously from inside a
 * statement at the script host's processed time T; none may block (no method returns a Promise). Run-time failures are reported by
 * throwing `ScriptRuntimeError` with the error number and `Err.Source` (its `source`); any other error thrown is a host bug and
 * propagates to the caller of `ScriptInstance.settle()`.
 */
export interface ScriptEngineHost {
  /** The processed logical time T in milliseconds (§9.3): the clock of `Sleep` deadlines and of the statement limits. */
  readonly now: number;
  /** The id of a new execution (§10.1; conformance numbers them 1, 2, … in start order, CF §13.5). */
  nextExecutionId(): number;
  /** A script event of §16.4 produced by the engine, at T (the host stamps the time and adds its own request and host-call events). */
  observe(observation: ScriptObservation): void;

  /** `LoadCharacter(id)` (§8.1): the same handle while loaded; error 1031 when unresolvable, 1050 above the character limit. */
  loadCharacter(context: ScriptCallContext, id: string): ScriptObject;
  /** `HostCharacter(name)` (§8.1): error 1031 when not bound. */
  hostCharacter(context: ScriptCallContext, name: string): ScriptObject;
  /** `HostObject(name)` (§10.2): the bound object, checked against `interfaceName` at `createInstance`. */
  hostObject(context: ScriptCallContext, name: string, interfaceName: string): ScriptObject;
  /** `LoadResource(id)` (§10.3): error 1040 when missing. */
  loadResource(context: ScriptCallContext, id: string): ScriptObject;
  /** `LoadResString(id)` (§10.3): errors 1040, 1041, 1042, 14. */
  loadResString(context: ScriptCallContext, id: string): string;
  /** A property read (§8.3, §10.2, §10.3): synchronous; the value has the member's type. */
  getProperty(context: ScriptCallContext, target: ScriptObject, member: ObjectMember): ScriptValue;
  /** A property write (§8.3, §10.2): synchronous; the value has the member's type (error 5 for an invalid value). */
  setProperty(context: ScriptCallContext, target: ScriptObject, member: ObjectMember, value: ScriptValue): void;
  /**
   * A method call (§8.3 request and control methods, §10.2 host subs and functions). `args` has one entry per member parameter in
   * parameter order. Argument checks (error 5) and the request limit of the runtime are the host's. Submission failures are thrown;
   * the rest is the returned operation.
   */
  invoke(context: ScriptCallContext, target: ScriptObject, member: ObjectMember, args: readonly ScriptArgument[]): ScriptOperation;
  /**
   * `Unload x` (§8.2): cancels the instance's requests of the character and unloads it (error 5 for a host-bound character). The
   * engine then sets every reference of the instance to `Nothing`.
   */
  unload(context: ScriptCallContext, character: ScriptObject): void;
  /**
   * `RaiseEvent` (§9.5): the host's listeners, synchronously, with scalar values. A listener may deliver input (queued) or cancel the
   * execution (honoured at the next statement); it must not start an execution of this instance (`instance-busy`).
   */
  raiseEvent(context: ScriptCallContext, event: EventSymbol, args: readonly ScriptValue[]): void;
  /** An execution ended (§9.6, §10.1): for `failed`, `cancelled` and `ended` the host cancels every request the execution still has. */
  executionFinished(execution: ScriptExecution): void;
  /**
   * A branch was cancelled (a losing `Parallel Any` branch, or the branches of a failing `Parallel`, §9.4): the host cancels the
   * requests the branch submitted that are still pending. Called after the branch has unwound.
   */
  branchCancelled(branch: ScriptFiber): void;
  /** The instance ended (`End` or disposal, §9.7): unload the script-owned characters, cancel the instance's requests. */
  instanceEnded(instance: ScriptInstance): void;
}

/**
 * The work-unit budget of one `advance` call over all instances (§9.3, §17: 1,000,000 by default). The script host shares one budget
 * between its instances and resets it at the start of every `advance`. It never fails anything: once `isExhausted`, every fiber stops
 * before its next statement (`ScriptInstance.settle()` returns and the instance reports `isStoppedByBudget`); after `reset()` the next
 * settle continues exactly there.
 */
export class ScriptStatementBudget {
  /** The default per-advance budget in work units (CharacterScript.md §17; a setting of the script host, not an instance limit). */
  static readonly defaultLimit = 1_000_000;
  /** Work units used since `reset()`; may exceed `limit` by the bulk work of the last statement. */
  private usedUnits = 0;

  constructor(public limit: number = ScriptStatementBudget.defaultLimit) {}

  get used(): number {
    return this.usedUnits;
  }

  get isExhausted(): boolean {
    return this.usedUnits >= this.limit;
  }

  reset(): void {
    this.usedUnits = 0;
  }

  take(units: number): void {
    this.usedUnits += units;
  }
}
