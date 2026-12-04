// Translated from CharacterRuntime.NET (MIT).

/** Error numbers and their non-normative descriptions (CharacterScript.md §12.3). */
export const ScriptErrors = {
  invalidProcedureCall: 5,
  overflow: 6,
  outOfMemory: 7,
  subscriptOutOfRange: 9,
  arrayLocked: 10,
  divisionByZero: 11,
  typeMismatch: 13,
  outOfStringSpace: 14,
  resumeWithoutError: 20,
  outOfStackSpace: 28,
  objectNotSet: 91,
  notSupportedMember: 438,
  requestCancelled: 1020,
  objectBusy: 1030,
  characterUnavailable: 1031,
  storageInUse: 1032,
  resourceNotFound: 1040,
  resourceTypeMismatch: 1041,
  resourceInvalid: 1042,
  limitExceeded: 1050,
  hostCallFailed: 1060,

  /** The non-normative description of an error number. */
  describe(number: number): string {
    return DESCRIPTIONS.get(number) ?? 'Application-defined or object-defined error';
  },
} as const;

const DESCRIPTIONS = new Map<number, string>([
  [5, 'Invalid procedure call or argument'],
  [6, 'Overflow'],
  [7, 'Out of memory'],
  [9, 'Subscript out of range'],
  [10, 'This array is fixed or temporarily locked'],
  [11, 'Division by zero'],
  [13, 'Type mismatch'],
  [14, 'Out of string space'],
  [20, 'Resume without error'],
  [28, 'Out of stack space'],
  [91, 'Object variable not set'],
  [438, "Object doesn't support this property or method"],
  [1001, 'Animation not found'],
  [1002, 'Animation unavailable'],
  [1003, 'Animation invalid'],
  [1004, 'State not found'],
  [1005, 'State unusable'],
  [1006, 'Resource failure'],
  [1007, 'Queue full'],
  [1008, 'Update limit'],
  [1009, 'Transition limit'],
  [1010, 'Effect duration'],
  [1011, 'Random sample'],
  [1012, 'Request refused'],
  [1020, 'Request cancelled'],
  [1030, 'Object busy'],
  [1031, 'Character unavailable'],
  [1032, 'Storage in use by another branch'],
  [1040, 'Resource not found'],
  [1041, 'Resource type mismatch'],
  [1042, 'Resource invalid'],
  [1050, 'Limit exceeded'],
  [1060, 'Host call failed'],
]);

/**
 * A catchable CharacterScript run-time error (CharacterScript.md §12.3): the VB6-style number and the non-normative description.
 * Thrown by value operations and built-ins; the interpreter turns it into `Err`. Never used for cancellation.
 */
export class ScriptRuntimeError extends Error {
  readonly number: number;
  readonly errorDescription: string;
  readonly source: string | undefined;

  constructor(number: number, description?: string, source?: string) {
    const text = description ?? ScriptErrors.describe(number);
    super(`CharacterScript error ${number}: ${text}`);
    this.name = 'ScriptRuntimeError';
    this.number = number;
    this.errorDescription = text;
    this.source = source;
  }
}

/**
 * An operand or argument that does not have the type the binder guarantees (an internal error of the implementation, never a script
 * error: `On Error` does not catch it).
 */
export class ScriptValueContractViolation extends Error {
  constructor(message: string) {
    super(`CharacterScript value contract violation: ${message}`);
    this.name = 'ScriptValueContractViolation';
  }
}
