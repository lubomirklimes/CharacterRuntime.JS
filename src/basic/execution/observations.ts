// Translated from CharacterRuntime.NET (MIT).

import type { ScriptValue } from '../values/script-value.js';
import type { ScriptObject } from './host-port.js';
import type { ScriptExecution } from './runtime.js';

/** Why the debugger suspended an instance (§16.6 "Reasons"), in precedence order. */
export type ScriptSuspendReason = 'breakpoint' | 'step' | 'pause';

/** Execution states of §10.1. */
export type ScriptExecutionStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'ended';

/**
 * One entry of a call stack (§16.4 `callStack`, innermost first): the procedure in its declared spelling and the statement it is
 * executing.
 */
export class ScriptStackEntry {
  constructor(readonly procedure: string, readonly statement: number) {}
}

/**
 * A run-time error as the host sees it (§10.1 `error`, §16.4 `script-error`): number, description (not normative except after
 * `Err.Raise` with a description), `Err.Source`, the statement that raised it, the branch path (statement ids of the enclosing `Branch`
 * headers, outermost first) and the call stack at that moment.
 */
export class ScriptErrorInfo {
  constructor(
    readonly number: number,
    readonly description: string,
    readonly source: string,
    readonly statement: number,
    readonly branch: readonly number[],
    readonly callStack: readonly ScriptStackEntry[],
  ) {}
}

/**
 * A script event of §16.4 produced by the engine (dispatch on `kind`). The host stamps it with T and adds its own events
 * (`script-submitted`, `script-request-ended`, `script-host-call`, `script-host-result`).
 *
 * - `started` (`script-started`): `entry` is the entry point or the handler (declared spelling).
 * - `statement` (`script-statement`, only while tracing is enabled).
 * - `raised` (`script-raised`, `RaiseEvent`): the event in its declared spelling.
 * - `eventQueued`: `script-event-queued` (`dropped` false) and `script-event-dropped` (`dropped` true).
 * - `eventTaken` (`script-event-taken`): `byHandler` true for `handler`, false for `wait-for` (then `statement` is the `Wait For`,
 *   else -1).
 * - `eventRemoved` (`script-event-removed`): `byEnd` true for `end`, false for `rebinding`.
 * - `error` (`script-error`): every error, handled or not (§12.1).
 * - `paused` (`script-paused`, §16.6): the suspended context (execution and branch path), the statement, the reason and the call stack,
 *   captured at the suspension point.
 * - `ended` (`script-ended`).
 */
export type ScriptObservation =
  | { readonly kind: 'started'; readonly execution: ScriptExecution; readonly entry: string; readonly arguments: readonly ScriptValue[] }
  | { readonly kind: 'statement'; readonly execution: ScriptExecution; readonly statement: number; readonly branch: readonly number[] }
  | { readonly kind: 'raised'; readonly execution: ScriptExecution; readonly event: string; readonly arguments: readonly ScriptValue[] }
  | {
    readonly kind: 'eventQueued'; readonly event: string; readonly source: ScriptObject; readonly arguments: readonly ScriptValue[];
    readonly dropped: boolean;
  }
  | {
    readonly kind: 'eventTaken'; readonly event: string; readonly source: ScriptObject; readonly arguments: readonly ScriptValue[];
    readonly execution: ScriptExecution; readonly byHandler: boolean; readonly statement: number;
  }
  | {
    readonly kind: 'eventRemoved'; readonly event: string; readonly source: ScriptObject; readonly arguments: readonly ScriptValue[];
    readonly byEnd: boolean;
  }
  | { readonly kind: 'error'; readonly execution: ScriptExecution; readonly error: ScriptErrorInfo; readonly handled: boolean }
  | {
    readonly kind: 'paused'; readonly execution: ScriptExecution; readonly branch: readonly number[]; readonly statement: number;
    readonly reason: ScriptSuspendReason; readonly callStack: readonly ScriptStackEntry[];
  }
  | {
    readonly kind: 'ended'; readonly execution: ScriptExecution; readonly status: ScriptExecutionStatus;
    readonly error: ScriptErrorInfo | undefined;
  };

/** The kinds of `ScriptObservation`. */
export type ScriptObservationKind = ScriptObservation['kind'];
