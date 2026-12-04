// Translated from CharacterRuntime.NET (MIT).

import { EncodedAudio, type AgentEvent, type AgentRequest, type CharacterAgent, type CharacterSource } from '../core/index.js';
import type {
  ScriptArrayBound, ScriptCharacterDescription, ScriptInterfaceDescription, ScriptParameterPassing, ScriptResourceDescription,
} from '../basic/binding/index.js';
import type { ScriptLimits, ScriptDiagnostic, SourceSpan } from '../basic/syntax/index.js';
import { isWellFormedText, type ScriptValue } from '../basic/values/index.js';
import { ScriptCreateError, ScriptHostMisuseError, ScriptStartError } from './script-host-errors.js';
import type { ScriptHostObject } from './script-host-object.js';
import type { ScriptHostExecution, ScriptHostInstance } from './script-host-instance.js';

/**
 * What a host binds for one script instance (CharacterScript.md §10.1 `createInstance`): the agents `HostCharacter` names (§8.1), the
 * host objects `HostObject` names (§10.2), extra interface descriptions, and the resolver of `LoadCharacter`, `LoadResource` and
 * `LoadResString` (§8.1, §10.3). Binding names are data and are compared exactly (code unit by code unit, never by canonical equivalence
 * or case). `createInstance` takes a snapshot, so later changes do not affect existing instances.
 */
export class ScriptBindings {
  private readonly characterList: { name: string; agent: CharacterAgent }[] = [];
  private readonly objectList: { name: string; object: ScriptHostObject }[] = [];
  /** Interface descriptions of host types the script may declare without a bound object (§10.2). */
  interfaces: ScriptInterfaceDescription[] = [];
  /** The resolver of character and resource ids; null resolves nothing (errors 1031 and 1040). */
  resolver: ScriptResolver | null;
  /**
   * The characters the resolver offers, with their animation and state names (§8.1, §10.1). When set, `createInstance` resolves
   * `LoadCharacter` ids and the animation and state names used on them against this list: an unresolved name is a diagnostic and no
   * instance is created (§14). Null: not checked (resolution failures are run-time errors, 1031).
   */
  characterDescriptions: readonly ScriptCharacterDescription[] | null;
  /**
   * The resources the resolver offers (id, media type, language, declared duration; §10.3). When set, unresolved `LoadResource` and
   * `LoadResString` ids refuse the instance; null: not checked (error 1040 at run time).
   */
  resourceDescriptions: readonly ScriptResourceDescription[] | null;

  constructor(options: {
    resolver?: ScriptResolver | null;
    characterDescriptions?: readonly ScriptCharacterDescription[] | null;
    resourceDescriptions?: readonly ScriptResourceDescription[] | null;
    interfaces?: readonly ScriptInterfaceDescription[];
  } = {}) {
    this.resolver = options.resolver ?? null;
    this.characterDescriptions = options.characterDescriptions ?? null;
    this.resourceDescriptions = options.resourceDescriptions ?? null;
    this.interfaces = [...(options.interfaces ?? [])];
  }

  /** `HostCharacter("name")` → an agent of the script host's `AgentHost` (host-bound: the script never unloads it), in binding order. */
  get characters(): readonly { readonly name: string; readonly agent: CharacterAgent }[] {
    return this.characterList.map((c) => ({ ...c }));
  }
  /** `HostObject("name")` → a host object, in binding order; its interface description is part of the validation environment. */
  get hostObjects(): readonly { readonly name: string; readonly object: ScriptHostObject }[] {
    return this.objectList.map((o) => ({ ...o }));
  }

  /** Binds `HostCharacter(name)` to `agent`; a binding with exactly the same name is replaced. Returns this. */
  bindCharacter(name: string, agent: CharacterAgent): this {
    if (typeof name !== 'string') throw ScriptHostMisuseError.argument('A binding name is a string.');
    const existing = this.characterList.find((c) => c.name === name);
    if (existing) existing.agent = agent;
    else this.characterList.push({ name, agent });
    return this;
  }

  /** Binds `HostObject(name)` to `object`; a binding with exactly the same name is replaced. Returns this. */
  bindHostObject(name: string, object: ScriptHostObject): this {
    if (typeof name !== 'string') throw ScriptHostMisuseError.argument('A binding name is a string.');
    const existing = this.objectList.find((o) => o.name === name);
    if (existing) existing.object = object;
    else this.objectList.push({ name, object });
    return this;
  }

  /** The agent bound under exactly `name`, or null. */
  character(name: string): CharacterAgent | null {
    return this.characterList.find((c) => c.name === name)?.agent ?? null;
  }
  /** The host object bound under exactly `name`, or null. */
  hostObject(name: string): ScriptHostObject | null {
    return this.objectList.find((o) => o.name === name)?.object ?? null;
  }

  /** An independent copy (what `createInstance` keeps). */
  clone(): ScriptBindings {
    const copy = new ScriptBindings({
      resolver: this.resolver, characterDescriptions: this.characterDescriptions, resourceDescriptions: this.resourceDescriptions,
      interfaces: this.interfaces,
    });
    for (const c of this.characterList) copy.bindCharacter(c.name, c.agent);
    for (const o of this.objectList) copy.bindHostObject(o.name, o.object);
    return copy;
  }
}

/**
 * The host's resolver (CharacterScript.md §8.1, §10.3; for a script from a package `PackScripts` builds it, CharacterPack.md §6.3):
 * character sources by id for `LoadCharacter` and resources by id for `LoadResource`/`LoadResString`. Null/undefined, or a thrown error,
 * means "not found" (errors 1031, 1040). Ids are opaque; there is no file-name or URL form. Both functions are synchronous: they run
 * inside a statement at the script host's processed time (a host that loads asynchronously prepares its sources before running).
 */
export interface ScriptResolver {
  readonly characters?: ((id: string) => CharacterSource | null | undefined) | null;
  readonly resources?: ((id: string) => ScriptResource | null | undefined) | null;
}

function equalsIgnoringAsciiCase(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    let x = a.charCodeAt(i), y = b.charCodeAt(i);
    if (x >= 0x41 && x <= 0x5a) x += 0x20;
    if (y >= 0x41 && y <= 0x5a) y += 0x20;
    if (x !== y) return false;
  }
  return true;
}

/**
 * A resource a resolver supplies (CharacterScript.md §10.3): its id, media type (CharacterPack.md §8), language variant and, for
 * `audio/mpeg`, the declared duration (CP §8.1). The bytes are read through `read` when the script first uses them (`Speak … Audio:=`,
 * `LoadResString`); `read` throws (for example `ScriptResourceError`) when the entry fails its integrity or content check (error 1042).
 * The result (bytes or failure) is kept for later uses. `read` is synchronous: it runs inside the statement.
 */
export class ScriptResource {
  private bytes: Uint8Array | null = null;
  private failure: unknown = null;
  private failed = false;

  readonly id: string;
  readonly mediaType: string;
  /** The BCP 47 tag of the variant, or null for a language-neutral one. */
  readonly language: string | null;
  /** The declared duration of an `audio/mpeg` resource; null for other types. */
  readonly durationMs: number | null;
  private readonly read: () => Uint8Array;

  /**
   * @param options.durationMs required for `audio/mpeg` (an integer 0 … 600,000 ms, the runtime's limit, RT §16.5); not allowed for
   *   other types.
   * @throws ScriptHostMisuseError (`invalid-argument`) when `durationMs` is missing or out of range for `audio/mpeg`, or given for another
   *   type.
   */
  constructor(options: { id: string; mediaType: string; language?: string | null; durationMs?: number | null; read: () => Uint8Array }) {
    const { id, mediaType, read } = options;
    if (typeof id !== 'string' || typeof mediaType !== 'string' || typeof read !== 'function')
      throw ScriptHostMisuseError.argument('A resource has a string id, a string media type and a read function.');
    if (!isWellFormedText(id) || !isWellFormedText(mediaType))
      throw ScriptHostMisuseError.argument('Resource ids and media types are sequences of Unicode scalar values (no unpaired surrogates).');
    const duration = options.durationMs ?? null;
    if (equalsIgnoringAsciiCase(mediaType, EncodedAudio.mpeg)) {
      if (duration === null || !Number.isInteger(duration) || duration < 0 || duration > EncodedAudio.maxDurationMs)
        throw ScriptHostMisuseError.argument(`audio/mpeg resources declare their duration, 0 … ${EncodedAudio.maxDurationMs} ms (CharacterPack.md §8.1).`);
    } else if (duration !== null) {
      throw ScriptHostMisuseError.argument('Only audio/mpeg resources have a declared duration.');
    }
    this.id = id;
    this.mediaType = mediaType;
    this.language = options.language ?? null;
    this.durationMs = duration;
    this.read = read;
  }

  /**
   * @internal The verified bytes (read once); rethrows the read function's error, which the script sees as error 1042. A failed read is
   * kept; SDK misuse (`ScriptHostMisuseError`) is not kept and propagates.
   */
  readBytes(): Uint8Array {
    if (this.failed) throw this.failure;
    if (this.bytes) return this.bytes;
    let b: Uint8Array;
    try {
      b = this.read();
      if (!(b instanceof Uint8Array)) throw new TypeError('A resource read function returns a Uint8Array.');
    } catch (error) {
      if (error instanceof ScriptHostMisuseError) throw error;
      this.failed = true;
      this.failure = error;
      throw error;
    }
    this.bytes = b;
    return b;
  }

  /** @internal The media type equals `type` ignoring ASCII case. */
  isType(type: string): boolean {
    return equalsIgnoringAsciiCase(this.mediaType, type);
  }
}

/** Options of `createInstance` (CharacterScript.md §10.1): the instance seed (§11.5) and host limits (§17). */
export interface ScriptInstanceOptions {
  readonly seed?: number | bigint;
  readonly limits?: ScriptLimits | null;
}

/** The result of `createInstance`: the instance, or the refusal (the diagnostics and their sorted distinct codes). */
export class ScriptCreateResult {
  /** @internal */
  constructor(readonly instance: ScriptHostInstance | null, readonly diagnostics: readonly ScriptDiagnostic[], readonly refusals: readonly string[]) {}
  get succeeded(): boolean {
    return this.instance !== null;
  }
  /** The instance; throws `ScriptCreateError` with the diagnostics and refusal codes when the script was refused. */
  get(): ScriptHostInstance {
    if (!this.instance) throw new ScriptCreateError(this.diagnostics, this.refusals);
    return this.instance;
  }
}

/** The result of `instance.run` (§10.1): the execution, or the sorted refusal codes. */
export class ScriptStartResult {
  /** @internal */
  constructor(readonly execution: ScriptHostExecution | null, readonly refusals: readonly string[]) {}
  get succeeded(): boolean {
    return this.execution !== null;
  }
  /** The execution; throws `ScriptStartError` with the refusal codes when the entry was refused. */
  get(): ScriptHostExecution {
    if (!this.execution) throw new ScriptStartError(this.refusals);
    return this.execution;
  }
}

/** Execution states (§10.1). */
export type ScriptExecutionState = 'running' | 'completed' | 'failed' | 'cancelled' | 'ended';

/**
 * One frame of a call stack (§16.4 `callStack`, innermost first): the procedure in its declared spelling and the statement id (null for
 * an entry frame that could not be allocated, §12.2).
 */
export interface ScriptCallFrame {
  readonly procedure: string;
  readonly statement: number | null;
}

/**
 * A run-time error an execution raised (§10.1, §16.4): number, description (not normative, §12.2), `Err.Source`, the statement that
 * raised it (null when no statement did), the branch path and the call stack. Thrown by `ScriptExecutionResult.get()` for a failed
 * execution.
 */
export class ScriptExecutionError extends Error {
  constructor(
    readonly number: number,
    readonly errorDescription: string,
    readonly source: string,
    readonly statement: number | null,
    readonly branch: readonly number[],
    readonly callStack: readonly ScriptCallFrame[],
  ) {
    super(`CharacterScript error ${number}: ${errorDescription}` + (statement === null ? '' : ` (statement ${statement})`));
    this.name = 'ScriptExecutionError';
  }
}

/** The outcome of an execution (`completion`, §10.1). */
export class ScriptExecutionResult {
  constructor(readonly state: ScriptExecutionState, readonly error: ScriptExecutionError | null) {}
  /** The final state; throws the execution's `ScriptExecutionError` when it failed. */
  get(): ScriptExecutionState {
    if (this.error && this.state === 'failed') throw this.error;
    return this.state;
  }
}

/** The object that raised a script event (§16.4 `source`): a character's agent, or a host object by its binding name. */
export interface ScriptEventSource {
  readonly agent: CharacterAgent | null;
  readonly binding: string | null;
}

/** The script events of CharacterScript.md §16.4. */
export type ScriptEventType =
  | 'script-started' | 'script-statement' | 'script-submitted' | 'script-request-ended' | 'script-host-call' | 'script-host-result'
  | 'script-raised' | 'script-event-queued' | 'script-event-dropped' | 'script-event-taken' | 'script-event-removed' | 'script-error'
  | 'script-paused' | 'script-ended';

/**
 * A script event (CharacterScript.md §16.4) at the logical time it happened (§9.3). The members are set as the table of §16.4 lists them
 * for the event's type (others are undefined); `script-request-ended` carries the request's own logical end time.
 */
export interface ScriptEvent {
  readonly type: ScriptEventType;
  readonly timeMs: number;
  readonly instance: ScriptHostInstance;
  execution?: ScriptHostExecution;
  statement?: number | null;
  branch?: readonly number[];
  /** `script-started`: the entry point or handler. */
  entry?: string;
  arguments?: readonly ScriptValue[];
  /** `script-submitted`, `script-request-ended`: the agent and the request. */
  agent?: CharacterAgent;
  request?: AgentRequest;
  /** `script-request-ended`: completed, cancelled or failed; `script-ended`: the execution state. */
  status?: string;
  /** `script-request-ended`: the failure code, or null. */
  code?: string | null;
  /** `script-host-call`, `script-host-result`: the call number (1, 2, … per script host). */
  call?: number;
  /** `script-host-call`: the binding name and the member in its declared spelling. */
  object?: string;
  member?: string;
  /** `script-host-result`: the value of a function (null for a sub or a failure). */
  result?: ScriptValue | null;
  /** `script-host-result`: the error number of a failed call (null when it succeeded). */
  errorNumber?: number | null;
  /** Event names (`script-raised`, `script-event-*`) in their declared spelling. */
  event?: string;
  source?: ScriptEventSource;
  /** `script-event-taken`: handler or wait-for; `script-event-removed`: rebinding or end. */
  by?: string;
  /** `script-paused`: `breakpoint`, `step` or `pause` (§16.6). */
  reason?: string;
  /** `script-error`: the error; `script-ended`: the execution's error or null. */
  error?: ScriptExecutionError | null;
  handled?: boolean;
  callStack?: readonly ScriptCallFrame[];
}

/** One item of the trace of an `advance` (§9.3 "Trace order"): a runtime event or a script event. */
export type ScriptTraceItem = { readonly kind: 'runtime'; readonly event: AgentEvent } | { readonly kind: 'script'; readonly event: ScriptEvent };

/**
 * What one `advance` returned (§9.3): the runtime events of the frame, the script events, and both in trace order. Script events produced
 * between two `advance` calls (by `run`, `cancel`, `dispose`) come first. `reachedTarget` is false when the per-advance budget stopped the
 * advance before the target (the next `advance` continues exactly there), the debugger suspended an instance, or the script host was
 * disposed during the advance.
 */
export interface ScriptAdvanceResult {
  readonly runtimeEvents: readonly AgentEvent[];
  readonly scriptEvents: readonly ScriptEvent[];
  readonly trace: readonly ScriptTraceItem[];
  readonly processedTime: number;
  readonly reachedTarget: boolean;
}

/** A `RaiseEvent` of a script (§9.5): delivered synchronously to the instance's listener. */
export interface ScriptRaisedEvent {
  readonly execution: ScriptHostExecution;
  /** The event name in its declared spelling. */
  readonly name: string;
  readonly arguments: readonly ScriptValue[];
}

/** A script-owned character was loaded by `LoadCharacter` (§8.1) or unloaded. */
export interface ScriptCharacterEvent {
  readonly instance: ScriptHostInstance;
  readonly id: string;
  readonly agent: CharacterAgent;
}

/**
 * A variable as the debugger shows it (§16.6): its declared name and type name, its `category` (with the `passing` of a parameter), its
 * declaration, and its value — a scalar `value`; an object (`object`: the character name, resource id or binding name, with `objectKind`
 * and the character's `agent`; null for `Nothing`); the fields of a record (`children`); or an array (`array`: its dimensions and element
 * count; read its elements in pages with `ScriptHostInstance.arrayElements`). `children` of an array lists its first 1,000 elements only in
 * the views that ask for them (`frames(execution)` and `moduleVariables()`); it is null in the paged views (`frames(context)`,
 * `moduleVariables({ elements: false })`, `arrayElements`). An immutable copy: it never changes and gives no access to interpreter storage.
 */
export interface ScriptDebugVariable {
  /** The declared spelling (a function result has the function's name; an element its index tuple, such as `(1, 2)`). */
  readonly name: string;
  /** The type name: a scalar type keyword, `Character`, `Resource`, a record or interface name, or `T()` for an array of `T`. */
  readonly type: string;
  readonly value: ScriptValue | null;
  readonly object: string | null;
  readonly children: readonly ScriptDebugVariable[] | null;
  /** Parameter, function result, local, `Static` local, module variable, record field or array element. */
  readonly category: ScriptVariableCategory;
  /** How a parameter is passed; null for other categories. */
  readonly passing: ScriptParameterPassing | null;
  /** A module variable declared `WithEvents`. */
  readonly withEvents: boolean;
  /** The span of the declared name (§4.1); null for array elements. */
  readonly declaration: SourceSpan | null;
  /** What an object variable holds; null for `Nothing` and for other values. */
  readonly objectKind: ScriptObjectKind | null;
  /** The agent of a character the variable holds, or null. */
  readonly agent: CharacterAgent | null;
  /** The array metadata of an array variable (§16.6), or null. */
  readonly array: ScriptArrayInfo | null;
}

/** One frame of a call stack with its variables (§16.6), innermost first. */
export interface ScriptDebugFrame {
  readonly procedure: string;
  readonly statement: number;
  readonly variables: readonly ScriptDebugVariable[];
}

/**
 * Why the debugger suspended an instance (§16.6 "Reasons"); the event `script-paused` carries the same reason. When several hold at one
 * statement the first of `breakpoint`, `step`, `pause` applies.
 */
export type ScriptSuspendReason = 'breakpoint' | 'step' | 'pause';

/** The declaration category of a debugger variable (§16.6). */
export type ScriptVariableCategory = 'parameter' | 'result' | 'local' | 'static' | 'module' | 'field' | 'element';

/** What an object variable holds (§6.1). */
export type ScriptObjectKind = 'character' | 'resource' | 'host-object';

/**
 * Array metadata (§16.6): the element type name, whether the array has storage (a dynamic array before `ReDim` or after `Erase` has
 * none), whether it is fixed-size (for an array parameter, the array it refers to), the rank and bounds of each dimension (0 and empty
 * without storage) and the element count — without elements. Read pages of elements with `ScriptHostInstance.arrayElements`.
 */
export interface ScriptArrayInfo {
  readonly elementType: string;
  readonly allocated: boolean;
  readonly fixed: boolean;
  readonly rank: number;
  readonly bounds: readonly ScriptArrayBound[];
  readonly count: number;
}

/** The kind of an execution context (§16.6): the implicit branch of an entry, of a handler, or a `Branch` of a `Parallel`. */
export type ScriptContextKind = 'execution' | 'handler' | 'branch';

/**
 * The state of an execution context (§16.6): `not-started` (an execution before its first settle; a branch its `Parallel` has not started
 * yet), `running` (visible only from a host callback during an advance), `runnable` (at a satisfied blocking point, or stopped by the
 * advance budget), `waiting`, `suspended` (the context the debugger suspended), and `completed`, `failed` or `cancelled` for a finished
 * branch whose `Parallel` still runs.
 */
export type ScriptContextState =
  | 'not-started' | 'running' | 'runnable' | 'waiting' | 'suspended' | 'completed' | 'failed' | 'cancelled';

/**
 * The blocking point of a waiting or runnable context (§16.6 `wait`): a request method, a host member call, `Sleep`, `Wait For`,
 * `End Parallel` (`branches`), `DoEvents` (`handlers`), or the per-advance budget.
 */
export type ScriptContextWait = 'request' | 'host-call' | 'sleep' | 'event' | 'branches' | 'handlers' | 'budget';

/** The `Parallel` of a branch context: its statement id, whether it is `Parallel Any`, and the branch's position (1 for the first). */
export interface ScriptParallelInfo {
  readonly statement: number;
  readonly any: boolean;
  readonly position: number;
}

/** @internal Ordinal (UTF-16 code unit) ordering, sorted and distinct. */
export function sortedDistinct(codes: readonly string[]): string[] {
  return [...new Set(codes)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** @internal */
export { equalsIgnoringAsciiCase };
