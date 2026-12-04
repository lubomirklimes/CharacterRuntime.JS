// Translated from CharacterRuntime.NET (MIT).

import type { AgentRequest, CharacterAgent } from '../core/index.js';
import type { ObjectKind } from '../basic/binding/index.js';
import type { ScriptFiber, ScriptObject, ScriptOperation } from '../basic/execution/index.js';
import type { ScriptHostObject } from './script-host-object.js';
import type { ScriptResource } from './script-host-types.js';
import type { ScriptHostExecution, ScriptHostInstance } from './script-host-instance.js';

/**
 * @internal A character as a script instance holds it (CharacterScript.md §8.1, §8.2): one handle per agent per instance, so `Is`,
 * leases and subscriptions compare agents; a new handle after `Unload` and a new `LoadCharacter`.
 */
export class CharacterHandle implements ScriptObject {
  readonly kind: ObjectKind = 'character';
  unloaded = false;
  constructor(
    readonly agent: CharacterAgent,
    /** The character's `Name` (§8.3): the binding name or the id passed to `LoadCharacter`; also `Err.Source`. */
    readonly sourceName: string,
    readonly hostBound: boolean,
  ) {}
}

/** @internal A resource as a script instance holds it (§10.3): one handle per id per instance. */
export class ResourceHandle implements ScriptObject {
  readonly kind: ObjectKind = 'resource';
  constructor(readonly resource: ScriptResource) {}
  get sourceName(): string {
    return this.resource.id;
  }
}

/** @internal A bound host object as a script instance holds it (§10.2); `Err.Source` is the binding name. */
export class HostObjectHandle implements ScriptObject {
  readonly kind: ObjectKind = 'host';
  constructor(readonly sourceName: string, readonly target: ScriptHostObject) {}
}

/**
 * @internal A request a script submitted (§8.3, §9.6): the owner (instance, execution, branch), the operation the submitting statement
 * waits for, and whether a cancellation of it is the owner's own (its execution's cancellation, `Stop`, `StopAll` or `Interrupt:=True` of
 * the same execution), which completes the wait without error 1020.
 */
export class RequestRecord {
  operation: ScriptOperation | null = null;
  ownCancel = false;
  constructor(
    readonly sequence: number,
    readonly request: AgentRequest,
    readonly character: CharacterHandle,
    readonly instance: ScriptHostInstance,
    readonly execution: ScriptHostExecution,
    readonly branch: ScriptFiber,
    readonly statement: number,
    /** `PlayState`: the statement resumes when the request starts (or ends without starting). */
    readonly waitsForStart: boolean,
  ) {}
}
