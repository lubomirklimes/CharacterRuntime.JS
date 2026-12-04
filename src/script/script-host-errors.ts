// Translated from CharacterRuntime.NET (MIT).
//
// The error types of the script host SDK. Each kind of failure has its own type:
//
// - `ScriptHostMisuseError`: misuse of the SDK by the application (an invalid argument, a call at the wrong time, an object already
//   disposed). Misuse inside a host callback propagates out of the script host instead of failing the script's call.
// - `ScriptCreateError` / `ScriptStartError`: `createInstance` and `run` refused (script diagnostics and refusal codes, CS §10.1).
// - `ScriptExecutionError`: the run-time error an execution failed with (CS §10.1, §12).
// - `ScriptHostCallError`: thrown by an application's host method to fail the script's call with a host error number (CS §10.2).
// - `ScriptResourceError`: a resource provider's entry failed its integrity or content check (CS §10.3, error 1042 in the script).
// - Runtime request results are the runtime's own; invalid package input is the pack's.

import type { ScriptDiagnostic } from '../basic/syntax/index.js';

/** The kinds of SDK misuse. */
export type ScriptHostMisuseKind = 'invalid-argument' | 'invalid-operation' | 'disposed';

/**
 * Misuse of the script host SDK: never a script error. Thrown by public members called with invalid arguments, at a time they are not
 * allowed (a reentrant `advance`, a change of the advance budget during an advance), or on a disposed object. When a host callback (a
 * host method, a property accessor, a resource reader) throws it, it propagates out of the script host's public call that was running
 * instead of becoming error 1060 or 1042 in the script.
 */
export class ScriptHostMisuseError extends Error {
  constructor(readonly kind: ScriptHostMisuseKind, message: string) {
    super(`Script host misuse (${kind}): ${message}`);
    this.name = 'ScriptHostMisuseError';
  }

  /** @internal */
  static argument(message: string): ScriptHostMisuseError {
    return new ScriptHostMisuseError('invalid-argument', message);
  }
  /** @internal */
  static operation(message: string): ScriptHostMisuseError {
    return new ScriptHostMisuseError('invalid-operation', message);
  }
  /** @internal */
  static disposed(what: string): ScriptHostMisuseError {
    return new ScriptHostMisuseError('disposed', `The ${what} is disposed.`);
  }
}

/** `createInstance` refused the script (CharacterScript.md §10.1): its diagnostics and the sorted distinct refusal codes. */
export class ScriptCreateError extends Error {
  constructor(readonly diagnostics: readonly ScriptDiagnostic[], readonly refusals: readonly string[]) {
    super('The script instance was refused: ' + refusals.join(', '));
    this.name = 'ScriptCreateError';
  }
}

/**
 * `run` refused the entry (CharacterScript.md §10.1): the sorted refusal codes (`instance-busy`, `instance-ended`, `unknown-entry`,
 * `argument-missing`, `argument-unknown`, `argument-type`).
 */
export class ScriptStartError extends Error {
  constructor(readonly refusals: readonly string[]) {
    super('The entry was refused: ' + refusals.join(', '));
    this.name = 'ScriptStartError';
  }
}

/**
 * Thrown by a host method handler (or the body of an asynchronous host method) to fail the script's call with a host error
 * (CharacterScript.md §10.2): `number` 20,000 … 29,999, or undefined for error 1060. Any other error a handler throws is error 1060.
 */
export class ScriptHostCallError extends Error {
  constructor(readonly number?: number) {
    super(number === undefined ? 'Host call failed' : `Host error ${number}`);
    this.name = 'ScriptHostCallError';
  }
}

/** A resource entry failed its integrity or content check when read (CharacterPack.md §10.2): error 1042 in the script. */
export class ScriptResourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptResourceError';
  }
}

/** A defect of the host adapter (never expected): propagates out of the script host. */
export class ScriptHostFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptHostFault';
  }
}
