// Translated from CharacterRuntime.NET (MIT).

import type { ScriptValue } from '../values/script-value.js';
import type {
  BranchClause, ConstantDeclarator, EventDeclaration, LabelNode, ProcedureDeclaration, ScriptNode,
} from '../syntax/script-nodes.js';
import { FunctionProcedure } from '../syntax/script-nodes.js';
import { ASCII, CaseInsensitiveMap, type SourceSpan } from '../syntax/source-text.js';
import type { BoundBlock } from './bound-nodes.js';
import { ErrorType, VoidType, type BoundType, type RecordType, type ScalarType } from './bound-types.js';

/**
 * A declared name (CharacterScript.md §16.1 "Binding"): its declared spelling and the span of its declaration. Symbols are compared by
 * identity. (Swift and .NET call this type `Symbol`; the name would shadow JavaScript's global `Symbol`.)
 */
export abstract class ScriptSymbol {
  constructor(
    /** The spelling of the declaration (references are compared ignoring ASCII case). */
    readonly name: string,
    readonly span: SourceSpan,
  ) {}

  toString(): string {
    return this.name;
  }
}

/**
 * Where a variable lives. `module`: slot in the instance's module storage (allocated by `createInstance`); `static`: slot in the
 * instance's static storage (shared by all activations of its procedure); `local`: slot in the frame of each call; `parameter`: slot in
 * the frame holding a value (`ByVal`) or a reference (`ByRef`, arrays); `functionResult`: the return value of a `Function` (assigned
 * through the function's name), a slot in the frame.
 */
export type VariableKind = 'module' | 'static' | 'local' | 'parameter' | 'functionResult';

/**
 * Parameter passing (§7.4). `byVal`: a writable local copy initialized from the argument converted as for assignment; `byRef`: the
 * argument's storage location (or a temporary for a non-assignable argument); `array`: an array parameter `Name() As T`, always a
 * reference to the caller's array.
 */
export type ParameterPassing = 'byVal' | 'byRef' | 'array';

/**
 * A variable, parameter or function result. `slot` indexes the module storage (`module`), the instance's static storage (`static`) or
 * the frame (`ProcedureSymbol.frameSlots`) of its procedure. A frame slot of a `ByRef` or array parameter holds a reference (§7.4),
 * every other slot holds storage of `type` (default-initialized, §5.1).
 */
export class VariableSymbol extends ScriptSymbol {
  slot = -1;
  /** A module `Dim WithEvents` variable (§9.5). */
  isWithEvents = false;
  // parameters
  parameterIndex = -1;
  passing: ParameterPassing = 'byVal';
  isOptional = false;
  /**
   * The default of an `Optional` parameter, converted to the parameter type (§7.3); undefined for object parameters (whose default is
   * `Nothing`).
   */
  defaultValue: ScriptValue | undefined;
  /** Static rule data: the variable is referenced somewhere (for `unused-variable`). @internal */
  referenced = false;
  /** The `Branch` a local variable is declared in (§9.4 "locals of a branch"). @internal */
  declaringBranch: BranchClause | undefined;

  constructor(
    name: string,
    span: SourceSpan,
    readonly kind: VariableKind,
    public type: BoundType,
    /** The owning procedure; undefined for module variables. */
    readonly procedure: ProcedureSymbol | undefined,
    readonly declaration: ScriptNode,
  ) {
    super(name, span);
  }

  /** True when the frame slot holds a reference rather than storage (`ByRef` and array parameters). */
  get isReference(): boolean {
    return this.kind === 'parameter' && this.passing !== 'byVal';
  }
}

/** A `Const` (module or procedure) with its value (§5.1); `value` is undefined when its evaluation failed. */
export class ConstantSymbol extends ScriptSymbol {
  type: BoundType = ErrorType.instance;
  value: ScriptValue | undefined;
  /** 0 not evaluated, 1 evaluating, 2 done. @internal */
  state = 0;
  /** @internal */
  referenced = false;

  constructor(name: string, span: SourceSpan, readonly declaration: ConstantDeclarator, readonly procedure: ProcedureSymbol | undefined) {
    super(name, span);
  }
}

/** A parameter of a script-declared event. */
export interface EventParameter {
  readonly name: string;
  readonly type: ScalarType;
}

/** A script-declared event (§9.5): parameters are `ByVal` scalars. */
export class EventSymbol extends ScriptSymbol {
  readonly parameters: EventParameter[] = [];
  constructor(name: string, span: SourceSpan, readonly declaration: EventDeclaration) {
    super(name, span);
  }
}

/** A record type name in the module scope. */
export class RecordSymbol extends ScriptSymbol {
  constructor(name: string, span: SourceSpan, readonly type: RecordType) {
    super(name, span);
  }
}

/** A label (§12.2) and the node whose body owns it (the procedure or a `Branch`); undefined for a label nested in another block. */
export interface LabelInfo {
  readonly name: string;
  readonly node: LabelNode;
  readonly scope: ScriptNode | undefined;
}

/**
 * A `Sub` or `Function` (§7.3) with its frame layout: `frameSlots` lists the parameters (in order), then the function result, then the
 * non-static locals; `statics` are its `Static` locals (instance storage). A call allocates `frameCells` storage cells plus the argument
 * temporaries (§17.1).
 */
export class ProcedureSymbol extends ScriptSymbol {
  readonly parameters: VariableSymbol[] = [];
  returnType: BoundType = VoidType.instance;
  result: VariableSymbol | undefined;
  readonly frameSlots: VariableSymbol[] = [];
  readonly statics: VariableSymbol[] = [];
  readonly constants: ConstantSymbol[] = [];
  /** Number of `With` statements in the procedure: each has a frame-local holder (`BoundWith.slot`). */
  withSlots = 0;
  /** The bound body; undefined only when binding failed before the body. */
  body: BoundBlock | undefined;
  /** An entry point (§3.2): a `Public Sub` with scalar parameters. */
  isEntry = false;
  /** The event this procedure handles (§9.5), or undefined. */
  handledEvent: EventKind | undefined;
  /** Storage cells of a frame without argument temporaries: `ByVal` parameters, non-static locals and the result. */
  frameCells = 0;
  /** Per parameter (in order): the procedure may write it, directly or through calls (§7.4 may-write fixed point). */
  mayWriteParameter: boolean[] = [];
  /** Module variables and `Static` locals the procedure may write, directly or through calls (§9.4 write sets). */
  readonly mayWriteGlobals = new Set<VariableSymbol>();
  /** @internal */
  readonly scope = new CaseInsensitiveMap<ScriptSymbol>();
  /** @internal */
  readonly labels = new CaseInsensitiveMap<LabelInfo>();

  constructor(name: string, span: SourceSpan, readonly declaration: ProcedureDeclaration) {
    super(name, span);
  }

  get isFunction(): boolean {
    return this.declaration instanceof FunctionProcedure;
  }

  /** The declaration as a function, when it is one. */
  get functionDeclaration(): FunctionProcedure | undefined {
    return this.declaration instanceof FunctionProcedure ? this.declaration : undefined;
  }

  get isPublic(): boolean {
    return this.declaration.isPublic;
  }
}

/**
 * An event kind (§9.5): the `WithEvents` module variable and the event name (canonical spelling of the event's declaration when known,
 * else as written). Character events are `Click` and `DoubleClick`; host events come from the interface. Kinds are interned by the
 * binder: compare them by identity.
 */
export class EventKind {
  constructor(readonly source: VariableSymbol, readonly event: string, readonly parameterTypes: readonly ScalarType[]) {}

  matches(other: EventKind): boolean {
    return this.source === other.source && ASCII.equalsIgnoringCase(this.event, other.event);
  }

  toString(): string {
    return this.source.name + '.' + this.event;
  }
}
