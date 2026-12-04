// Translated from CharacterRuntime.NET (MIT).
//
// The debugger's views of an instance (§16.2, §16.6). The stepping, breakpoint and pause state and the inspection methods are members
// of `ScriptInstance`. Every view is a copy taken at the moment of the call; only the members marked internal refer to live interpreter
// objects, for the inspection code of the SDK.

import type { ParameterPassing } from '../binding/symbols.js';
import type { SourceSpan } from '../syntax/source-text.js';
import type { ScriptValue } from '../values/script-value.js';
import type { ScriptObject } from './host-port.js';
import type { ScriptStackEntry } from './observations.js';
import type { FiberState, ScriptExecution, ScriptFiber } from './runtime.js';
import type { ScriptArray } from './storage.js';

export type ScriptStepKind = 'none' | 'into' | 'over' | 'out';

/** The declaration category of a debugger variable (§16.6). */
export type ScriptVariableCategory = 'parameter' | 'result' | 'local' | 'static' | 'module' | 'field' | 'element';

/** The state of an execution context (§16.6). */
export type ScriptContextState =
  | 'not-started' | 'running' | 'runnable' | 'waiting' | 'suspended' | 'completed' | 'failed' | 'cancelled';

/** The blocking point of a waiting or runnable execution context (§16.6 `wait`). */
export type ScriptContextWait = 'request' | 'host-call' | 'sleep' | 'event' | 'branches' | 'handlers' | 'budget';

/**
 * A variable as the debugger shows it (§16.6): its name, its type name, its category (with the passing of a parameter), its declaration
 * and its value — a scalar, an object handle (undefined for `Nothing`), the fields of a record (`children`), or an array (`children`
 * holds its first `ScriptInstance.maxInspectedElements` elements only when the caller asked for them eagerly; undefined otherwise).
 */
export class ScriptVariableView {
  /** The array's live storage, read only by the inspection code (never exposed by the SDK). @internal */
  readonly array: ScriptArray | undefined;

  constructor(
    readonly name: string,
    readonly type: string,
    readonly scalar: ScriptValue | undefined,
    readonly object: ScriptObject | undefined,
    readonly children: readonly ScriptVariableView[] | undefined,
    readonly category: ScriptVariableCategory = 'local',
    /** How a parameter is passed; undefined for other categories. */
    readonly passing: ParameterPassing | undefined = undefined,
    /** A module variable declared `WithEvents`. */
    readonly withEvents = false,
    /** The span of the declared name; undefined for array elements. */
    readonly declaration: SourceSpan | undefined = undefined,
    array: ScriptArray | undefined = undefined,
  ) {
    this.array = array;
    // the live storage is not an enumerable member: views compare and print as plain data
    Object.defineProperty(this, 'array', { enumerable: false });
  }
}

/**
 * One frame of a context's call stack, innermost first: the procedure, the statement and its variables (parameters, function result,
 * locals and `Static` locals).
 */
export class ScriptFrameView {
  constructor(readonly procedure: string, readonly statement: number, readonly variables: readonly ScriptVariableView[]) {}
}

/** A running execution or branch (§16.2 "branches"): the branch path, its state and the statement it is at. */
export class ScriptBranchView {
  constructor(
    readonly execution: ScriptExecution,
    readonly branch: readonly number[],
    readonly state: FiberState,
    readonly statement: number,
  ) {}
}

/**
 * An execution context as inspected (§16.6): its state and blocking point (`until`: the deadline of a `Sleep`), the procedure and
 * statement of its innermost frame (undefined when it has none), whether the instance is suspended in it, and its call stack.
 */
export class ScriptContextView {
  constructor(
    /** The live fiber, kept only by the snapshot that holds this view. @internal */
    readonly fiber: ScriptFiber,
    readonly state: ScriptContextState,
    readonly wait: ScriptContextWait | undefined,
    readonly until: number | undefined,
    readonly procedure: string | undefined,
    readonly statement: number | undefined,
    readonly isSuspension: boolean,
    readonly callStack: readonly ScriptStackEntry[],
  ) {
    Object.defineProperty(this, 'fiber', { enumerable: false });
  }
}
