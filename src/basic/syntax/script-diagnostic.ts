// Translated from CharacterRuntime.NET (MIT).

import type { SourceSpan } from './source-text.js';

/** The category of a diagnostic code (CharacterScript.md §16.3). */
export type ScriptDiagnosticCategory = 'parse' | 'static' | 'resolve' | 'runtime' | 'host';

/** The severity of a diagnostic (CharacterScript.md §16.3). A script with any error cannot run. */
export type ScriptDiagnosticSeverity = 'error' | 'warning';

/**
 * One diagnostic (CharacterScript.md §16.3): a normative kebab-case `code`, its category and severity, the source span, the statement
 * id when the diagnostic concerns a statement, related spans and a non-normative message.
 */
export class ScriptDiagnostic {
  /** The category of `code`. */
  readonly category: ScriptDiagnosticCategory;

  constructor(
    /** The normative code, e.g. `type-mismatch`. */
    readonly code: string,
    readonly severity: ScriptDiagnosticSeverity,
    /** The source span; conformance reports the line and column of its start. */
    readonly span: SourceSpan,
    /** A human-readable explanation (not normative). */
    readonly message: string,
    /** The id of the statement the diagnostic concerns (CharacterScript.md §16.1), when there is one. */
    readonly statementId?: number,
    readonly relatedSpans: readonly SourceSpan[] = [],
  ) {
    this.category = ScriptDiagnosticCodes.categoryOf(code);
  }

  get isError(): boolean {
    return this.severity === 'error';
  }

  toString(): string {
    return `${this.span.startLine}:${this.span.startColumn} ${this.isError ? 'error' : 'warning'} ${this.code}: ${this.message}`;
  }
}

const PARSE_CODES = new Set([
  'invalid-encoding', 'invalid-character', 'line-too-long', 'unterminated-string', 'invalid-number', 'type-suffix', 'unexpected-token',
  'missing-version', 'unsupported-version', 'reserved-word', 'not-supported', 'label-not-alone', 'call-parentheses',
  'nested-single-line-if', 'block-mismatch', 'document-too-large', 'nesting-too-deep', 'expression-too-complex',
]);
const RESOLVE_CODES = new Set([
  'character-unresolved', 'character-invalid', 'unknown-animation', 'unavailable-animation', 'unknown-state', 'state-unusable',
  'resource-unresolved', 'resource-type', 'host-object-missing', 'interface-mismatch', 'unknown-interface', 'unchecked-name',
]);
const HOST_CODES = new Set(['interface-invalid', 'host-call-failed']);
const RUNTIME_CODES = new Set(['instance-busy', 'instance-ended', 'unknown-entry', 'argument-missing', 'argument-unknown', 'argument-type']);

/** The diagnostic codes of CharacterScript.md §16.3 and their categories. */
export const ScriptDiagnosticCodes = {
  // parse
  invalidEncoding: 'invalid-encoding', invalidCharacter: 'invalid-character', lineTooLong: 'line-too-long',
  unterminatedString: 'unterminated-string', invalidNumber: 'invalid-number', typeSuffix: 'type-suffix',
  unexpectedToken: 'unexpected-token', missingVersion: 'missing-version', unsupportedVersion: 'unsupported-version',
  reservedWord: 'reserved-word', notSupported: 'not-supported', labelNotAlone: 'label-not-alone', callParentheses: 'call-parentheses',
  nestedSingleLineIf: 'nested-single-line-if', blockMismatch: 'block-mismatch', documentTooLarge: 'document-too-large',
  nestingTooDeep: 'nesting-too-deep', expressionTooComplex: 'expression-too-complex',
  // static
  missingType: 'missing-type', duplicateDeclaration: 'duplicate-declaration', shadowedName: 'shadowed-name', unknownName: 'unknown-name',
  unknownMember: 'unknown-member', unknownType: 'unknown-type', typeMismatch: 'type-mismatch', byRefTypeMismatch: 'byref-type-mismatch',
  arrayByVal: 'array-byval', recordByVal: 'record-byval', arrayFixed: 'array-fixed', redimFixed: 'redim-fixed', indexCount: 'index-count',
  recursiveType: 'recursive-type', setRequired: 'set-required', setNotAllowed: 'set-not-allowed', readOnly: 'read-only',
  loopVariableAssigned: 'loop-variable-assigned', invalidExit: 'invalid-exit', invalidEntry: 'invalid-entry', unknownLabel: 'unknown-label',
  missingArgument: 'missing-argument', unknownArgument: 'unknown-argument', duplicateArgument: 'duplicate-argument',
  tooManyArguments: 'too-many-arguments', dynamicName: 'dynamic-name', withRequired: 'with-required', handlerSignature: 'handler-signature',
  eventObservedTwice: 'event-observed-twice', characterConflict: 'character-conflict', branchAssignment: 'branch-assignment',
  invalidInBranch: 'invalid-in-branch', invalidDoEvents: 'invalid-doevents', constantRequired: 'constant-required',
  constantError: 'constant-error', limitExceeded: 'limit-exceeded', unreachableCode: 'unreachable-code', unusedVariable: 'unused-variable',
  uncheckedMember: 'unchecked-member', statePreempted: 'state-preempted',
  // resolve
  characterUnresolved: 'character-unresolved', characterInvalid: 'character-invalid', unknownAnimation: 'unknown-animation',
  unavailableAnimation: 'unavailable-animation', unknownState: 'unknown-state', stateUnusable: 'state-unusable',
  resourceUnresolved: 'resource-unresolved', resourceType: 'resource-type', hostObjectMissing: 'host-object-missing',
  interfaceMismatch: 'interface-mismatch', unknownInterface: 'unknown-interface', uncheckedName: 'unchecked-name',
  // host
  interfaceInvalid: 'interface-invalid', hostCallFailed: 'host-call-failed',

  categoryOf(code: string): ScriptDiagnosticCategory {
    if (PARSE_CODES.has(code)) return 'parse';
    if (RESOLVE_CODES.has(code)) return 'resolve';
    if (HOST_CODES.has(code)) return 'host';
    if (RUNTIME_CODES.has(code) || code.startsWith('error-')) return 'runtime';
    return 'static';
  },

  /**
   * The order of reported diagnostics: by line, column and code (ordinal); identical (code, start offset) pairs are reported once; at
   * most `max` (CharacterScript.md §16.3: 100) are kept. The sort is stable.
   */
  normalize(diagnostics: readonly ScriptDiagnostic[], max = 100): ScriptDiagnostic[] {
    const sorted = diagnostics.map((d, i) => ({ d, i })).sort((a, b) => {
      const x = a.d.span;
      const y = b.d.span;
      if (x.startLine !== y.startLine) return x.startLine - y.startLine;
      if (x.startColumn !== y.startColumn) return x.startColumn - y.startColumn;
      if (a.d.code !== b.d.code) return a.d.code < b.d.code ? -1 : 1;
      return a.i - b.i;
    });
    const seen = new Set<string>();
    const result: ScriptDiagnostic[] = [];
    for (const { d } of sorted) {
      const key = `${d.code}@${d.span.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(d);
      if (result.length === max) break;
    }
    return result;
  },
} as const;

/** The values of the limits of CharacterScript.md §17 (see `ScriptLimits`). */
export interface ScriptLimitValues {
  /** Script size in UTF-8 bytes (`document-too-large`). */
  maxScriptBytes: number;
  /** Bytes of one physical line without its line end (`line-too-long`). */
  maxLineBytes: number;
  /** Nesting of blocks inside a procedure (`nesting-too-deep`). */
  maxBlockNesting: number;
  /** Nesting of `Parallel` blocks (`nesting-too-deep`). */
  maxParallelNesting: number;
  /** Depth of one expression (`expression-too-complex`). */
  maxExpressionDepth: number;
  /** Nodes of one expression (`expression-too-complex`). */
  maxExpressionNodes: number;
  maxStatements: number;
  maxProcedures: number;
  maxModuleVariables: number;
  maxRecordTypes: number;
  maxRecordFields: number;
  maxParameters: number;
  maxBranches: number;
  maxHostCallArguments: number;
  /** Elements of one array (error 7). */
  maxArrayElements: number;
  /** Storage cells of an instance (§17.1; error 7). */
  maxStorageCells: number;
  /** String data of an instance in Unicode scalar values (§17.1; error 7). */
  maxStringData: number;
  /** Call depth including recursion and handlers (error 28). */
  maxCallDepth: number;
  /** Work units of one execution at one logical time (error 1050). */
  maxStatementsPerTime: number;
  /** String length in Unicode scalar values (error 14); can only be lowered. */
  maxStringLength: number;
  /** `Sleep` and `Wait` duration in milliseconds (error 5). */
  maxSleepMilliseconds: number;
  /** Requests per execution (error 1050). */
  maxRequestsPerExecution: number;
  /** Characters loaded by an instance (error 1050). */
  maxCharactersPerInstance: number;
  /** Queued events per instance (the event is dropped). */
  maxQueuedEvents: number;
}

const DEFAULT_LIMITS: Readonly<ScriptLimitValues> = Object.freeze({
  maxScriptBytes: 1_048_576,
  maxLineBytes: 1_000,
  maxBlockNesting: 32,
  maxParallelNesting: 4,
  maxExpressionDepth: 32,
  maxExpressionNodes: 256,
  maxStatements: 10_000,
  maxProcedures: 500,
  maxModuleVariables: 1_000,
  maxRecordTypes: 100,
  maxRecordFields: 64,
  maxParameters: 16,
  maxBranches: 8,
  maxHostCallArguments: 16,
  maxArrayElements: 1_000_000,
  maxStorageCells: 1_000_000,
  maxStringData: 16_777_216,
  maxCallDepth: 64,
  maxStatementsPerTime: 100_000,
  maxStringLength: 65_536,
  maxSleepMilliseconds: 600_000,
  maxRequestsPerExecution: 100_000,
  maxCharactersPerInstance: 16,
  maxQueuedEvents: 64,
});

/** A limit outside 1 … twice its default (misuse of the API, never a problem of the script). */
export class ScriptLimitsOutOfRange extends RangeError {
  constructor(readonly limit: string, readonly value: number, readonly maximum: number) {
    super(`${limit} must lie in 1 … ${maximum} (CharacterScript.md §17); it is ${value}.`);
    this.name = 'ScriptLimitsOutOfRange';
  }
}

/**
 * The limits of CharacterScript.md §17 with their defaults. A host may lower any limit or raise it up to twice its default (the string
 * length can only be lowered); the language does not change. Immutable: derive changed limits with `with`.
 */
export class ScriptLimits implements Readonly<ScriptLimitValues> {
  /** The defaults of §17. */
  static readonly default = new ScriptLimits();

  declare readonly maxScriptBytes: number;
  declare readonly maxLineBytes: number;
  declare readonly maxBlockNesting: number;
  declare readonly maxParallelNesting: number;
  declare readonly maxExpressionDepth: number;
  declare readonly maxExpressionNodes: number;
  declare readonly maxStatements: number;
  declare readonly maxProcedures: number;
  declare readonly maxModuleVariables: number;
  declare readonly maxRecordTypes: number;
  declare readonly maxRecordFields: number;
  declare readonly maxParameters: number;
  declare readonly maxBranches: number;
  declare readonly maxHostCallArguments: number;
  declare readonly maxArrayElements: number;
  declare readonly maxStorageCells: number;
  declare readonly maxStringData: number;
  declare readonly maxCallDepth: number;
  declare readonly maxStatementsPerTime: number;
  declare readonly maxStringLength: number;
  declare readonly maxSleepMilliseconds: number;
  declare readonly maxRequestsPerExecution: number;
  declare readonly maxCharactersPerInstance: number;
  declare readonly maxQueuedEvents: number;

  /** Limits with the defaults, changed by `changes`. Not validated: see `validate`. */
  constructor(changes: Partial<ScriptLimitValues> = {}) {
    Object.assign(this, DEFAULT_LIMITS);
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ScriptLimitValues)[]) {
      const value = changes[key];
      if (value !== undefined) (this as ScriptLimitValues)[key] = value;
    }
    Object.freeze(this);
  }

  /** These limits with some values changed. */
  with(changes: Partial<ScriptLimitValues>): ScriptLimits {
    return new ScriptLimits({ ...this.values(), ...changes });
  }

  /** The values as a plain object. */
  values(): ScriptLimitValues {
    const result = {} as ScriptLimitValues;
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ScriptLimitValues)[]) result[key] = this[key];
    return result;
  }

  /** Throws `ScriptLimitsOutOfRange` when a limit is not an integer in 1 … twice its default (the string length can only be lowered). */
  validate(): void {
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ScriptLimitValues)[]) {
      const value = this[key];
      const max = key === 'maxStringLength' ? DEFAULT_LIMITS[key] : 2 * DEFAULT_LIMITS[key];
      if (!Number.isInteger(value) || value < 1 || value > max) throw new ScriptLimitsOutOfRange(key, value, max);
    }
  }
}

