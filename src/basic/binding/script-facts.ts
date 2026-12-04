// Translated from CharacterRuntime.NET (MIT).

import type { ScriptScalarType, ScriptValue } from '../values/script-value.js';
import type { ScriptHostObjectDescription } from './script-environment.js';

/**
 * Facts of a script that tools compare without running it (CharacterPack.md §12.2), see `CharacterScript.inspect`. Lists keep the order
 * of first appearance and contain each value once.
 */
export interface ScriptFacts {
  /** The `Version` line (§3.1); undefined when it is missing. */
  readonly versionMajor: number | undefined;
  readonly versionMinor: number | undefined;
  /** The `Public Sub` entry points (§3.2) in source order. */
  readonly entries: readonly ScriptEntryFact[];
  readonly characterIds: readonly string[];
  readonly resourceIds: readonly string[];
  readonly resStringIds: readonly string[];
  readonly hostCharacters: readonly string[];
  /** `HostObject` binding names with the interface the script declares for them. */
  readonly hostObjects: readonly ScriptHostObjectDescription[];
  /** The events the script raises (`Event` declarations, §9.5). */
  readonly events: readonly ScriptEventFact[];
  /** The observed event kinds (§9.5): handled or taken by `Wait For`. */
  readonly observedEvents: readonly ScriptObservedEventFact[];
}

/** An entry point and its parameters (§3.2). */
export interface ScriptEntryFact {
  readonly name: string;
  readonly parameters: readonly ScriptParameterFact[];
}

/** A scalar parameter of an entry point or an event; `defaultValue` is the converted default of an optional parameter. */
export interface ScriptParameterFact {
  readonly name: string;
  readonly type: ScriptScalarType;
  readonly isByRef: boolean;
  readonly isOptional: boolean;
  readonly defaultValue: ScriptValue | undefined;
}

/** An event declared with `Event` (§9.5). */
export interface ScriptEventFact {
  readonly name: string;
  readonly parameters: readonly ScriptParameterFact[];
}

/** An observed event kind: the `WithEvents` variable, the event, and whether a handler exists (else a `Wait For` takes it). */
export interface ScriptObservedEventFact {
  readonly variable: string;
  readonly event: string;
  readonly hasHandler: boolean;
}
