// Translated from CharacterRuntime.NET (MIT).
//
// The bound tree is the contract between the binder and the interpreter (CharacterScript.md §14, §16.1 "Binding"). It is produced only
// for scripts without errors and contains everything an asynchronous tree-walking interpreter needs: typed expressions with every
// conversion explicit, exact literal values, resolved storage (module, static and frame slots, element and field designators),
// procedures with frame layouts, statement ids, resolved labels and the static data of Parallel blocks. It holds no runtime objects:
// characters, resources and host members are referenced by name and descriptor. Dispatch on node classes with `instanceof`.

import type { ScriptValue } from '../values/script-value.js';
import type { BuiltinFunction, ScriptBinaryOperator } from '../values/value-contracts.js';
import type { OnErrorMode, ScriptNode } from '../syntax/script-nodes.js';
import { WhileBlock } from '../syntax/script-nodes.js';
import type { ScriptSyntaxTree } from '../syntax/script-syntax-tree.js';
import { ASCII, caseKey, type SourceSpan } from '../syntax/source-text.js';
import {
  ArrayType, ErrorType, NothingType, RecordType, ScalarType, UncheckedType, VoidType, type BoundType, type RecordField,
} from './bound-types.js';
import type { ObjectMember } from './members.js';
import type { EventKind, EventSymbol, ProcedureSymbol, VariableSymbol } from './symbols.js';

/**
 * A bound script (§3): module storage layout, procedures, records, events and the facts the interpreter and `createInstance` need.
 * Executable only when `isExecutable` is true (no errors and no unchecked host members, §10.2).
 */
export class BoundProgram {
  constructor(
    readonly tree: ScriptSyntaxTree,
    /** Module variables by `VariableSymbol.slot` (module storage, default-initialized by `createInstance`). */
    readonly moduleVariables: readonly VariableSymbol[],
    /** `Static` locals of all procedures by `VariableSymbol.slot` (instance storage). */
    readonly staticVariables: readonly VariableSymbol[],
    readonly procedures: readonly ProcedureSymbol[],
    readonly records: readonly RecordType[],
    /** Events the script raises (`Event` declarations, §9.5). */
    readonly events: readonly EventSymbol[],
    /** Every observed event kind (§9.5): handled or named by a `Wait For`. Kinds are interned: the same instance everywhere. */
    readonly observedEvents: readonly EventKind[],
    /** Handlers by event kind (§9.5). */
    readonly handlers: ReadonlyMap<EventKind, ProcedureSymbol>,
    /** Storage cells allocated by `createInstance`: module variables and all `Static` locals (§17.1). */
    readonly moduleCells: number,
    readonly hasErrors: boolean,
    /** The script refers to host members of interfaces that were not described: it validates with warnings but cannot run. */
    readonly hasUncheckedMembers: boolean,
    /** All bound statements by statement id (§16.1); clauses map to their block statement. */
    readonly statementsById: ReadonlyMap<number, BoundStatement>,
  ) {}

  get isExecutable(): boolean {
    return !this.hasErrors && !this.hasUncheckedMembers;
  }

  /** An entry point by name, ignoring ASCII case (§3.2, §10.1). */
  entry(name: string): ProcedureSymbol | undefined {
    return this.procedures.find((p) => p.isEntry && ASCII.equalsIgnoringCase(p.name, name));
  }
}

/** A bound node with the syntax it came from. */
export abstract class BoundNode {
  constructor(readonly syntax: ScriptNode) {}
  get span(): SourceSpan {
    return this.syntax.span;
  }
}

// ─────────────────────────────────────────── statements ───────────────────────────────────────────

/**
 * A statement list (a procedure body, a clause body, a `Branch` body). Declarations (`Dim`, `Static`, `Const` in a procedure) are not
 * part of it: frames are default-initialized when a call starts (§5.1). `labels` maps the labels of this list (by `caseKey`) to the
 * index of the statement that follows them (§12.2); labels exist only in procedure bodies and `Branch` bodies.
 */
export class BoundBlock {
  readonly statements: BoundStatement[] = [];
  readonly labels = new Map<string, number>();

  /** The index of the statement after the label `name` (compared ignoring ASCII case), or undefined. */
  label(name: string): number | undefined {
    return this.labels.get(caseKey(name));
  }
}

/**
 * A label resolved to the block that owns it (a procedure body or a `Branch` body); execution continues at `index` of that block (the
 * statement after the label), unwinding the blocks entered since.
 */
export class BoundLabel {
  constructor(readonly name: string, readonly block: BoundBlock) {}
  get index(): number {
    return this.block.label(this.name) ?? this.block.statements.length;
  }
}

/**
 * A statement with its id (§16.1). The interpreter executes statements one at a time; a statement is also the unit of error resumption
 * (§12.2): an error while evaluating a block statement's header (condition, selector, `For` bounds, `With` expression) has the whole
 * block as resumption statement, an error inside a body statement has that statement.
 */
export abstract class BoundStatement extends BoundNode {
  get id(): number {
    return this.syntax.statementId;
  }
}

/**
 * `x = e`, `a(i) = e`, `p.X = e` (§7.1): `value` is already converted to the target's type. For a record the value is copied field by
 * field; for an array (`isArrayCopy`, §5.2) the target dynamic array receives a copy of the source array's storage. The target's indexes
 * are evaluated before the value (§6.8).
 */
export class BoundAssignment extends BoundStatement {
  constructor(syntax: ScriptNode, readonly target: BoundReference, readonly value: BoundExpression) { super(syntax); }
  get isRecordCopy(): boolean { return this.target.type instanceof RecordType; }
  get isArrayCopy(): boolean { return this.target.type instanceof ArrayType; }
}

/** `Set x = obj` (§7.1). When `target` is a `WithEvents` variable, the assignment ends the old subscription and starts a new one (§9.5). */
export class BoundSet extends BoundStatement {
  constructor(syntax: ScriptNode, readonly target: BoundReference, readonly value: BoundExpression) { super(syntax); }
  get withEventsVariable(): VariableSymbol | undefined {
    const t = this.target;
    return t instanceof BoundVariableReference && t.variable.isWithEvents ? t.variable : undefined;
  }
}

/** A property write on a character or host object (§8.3, §10.2): an ordinary operation for `Parallel` leases. */
export class BoundPropertyAssignment extends BoundStatement {
  constructor(syntax: ScriptNode, readonly target: BoundExpression, readonly member: ObjectMember, readonly value: BoundExpression) { super(syntax); }
}

/** A call statement (§7.3): the value of a function is discarded. */
export class BoundCallStatement extends BoundStatement {
  /** A `BoundProcedureCall`, `BoundMemberCall`, `BoundBuiltinCall` or `BoundIntrinsicCall`. */
  constructor(syntax: ScriptNode, readonly call: BoundExpression) { super(syntax); }
}

/** A condition and the block it guards (an `If` or `ElseIf` clause). */
export class BoundConditional {
  constructor(readonly syntax: ScriptNode, readonly condition: BoundExpression, readonly body: BoundBlock) {}
}

/**
 * Block and single-line `If` (§7.2): the first clause whose Boolean condition is true runs, else `elseBlock`. The first clause is the
 * `If` itself (this statement's id); `ElseIf` clauses have their own ids (errors in an `ElseIf` condition resume after the whole block).
 */
export class BoundIf extends BoundStatement {
  constructor(syntax: ScriptNode, readonly clauses: readonly BoundConditional[], readonly elseBlock: BoundBlock | undefined) { super(syntax); }
}

export type CaseItemKind = 'value' | 'range' | 'is';

/** A `Case` item, its values converted to the comparison type: `v` (equality), `a To b` (a ≤ e ≤ b) or `Is op v`. */
export class BoundCaseItem {
  constructor(
    readonly kind: CaseItemKind,
    readonly value: BoundExpression,
    readonly upper: BoundExpression | undefined = undefined,
    readonly op: ScriptBinaryOperator = 'equal',
  ) {}
}

export class BoundCase {
  constructor(readonly syntax: ScriptNode, readonly items: readonly BoundCaseItem[], readonly body: BoundBlock) {}
}

/**
 * `Select Case` (§7.2): `selector` (converted to `comparisonType`: Double for numbers, String or Boolean) is evaluated once; items are
 * compared with `ScriptOperators.compare` in order until one matches; the first matching case runs.
 */
export class BoundSelect extends BoundStatement {
  constructor(
    syntax: ScriptNode,
    readonly selector: BoundExpression,
    readonly comparisonType: ScalarType,
    readonly cases: readonly BoundCase[],
    readonly elseCase: BoundCase | undefined,
  ) {
    super(syntax);
  }
}

/**
 * `For v = a To b [Step s]` (§7.2): start, limit and step are converted to the variable's type and evaluated once in that order; the
 * step defaults to 1; a zero step is error 5; the increment uses `ScriptOperators.arithmetic('add', …)` in the variable's type.
 */
export class BoundFor extends BoundStatement {
  constructor(
    syntax: ScriptNode,
    readonly variable: BoundVariableReference,
    readonly start: BoundExpression,
    readonly limit: BoundExpression,
    readonly step: BoundExpression,
    readonly body: BoundBlock,
  ) {
    super(syntax);
  }
  get type(): ScalarType {
    return this.variable.type as ScalarType;
  }
}

/** A loop condition: run while the Boolean condition is true, or until it is true (`isUntil`). */
export class BoundLoopCondition {
  constructor(readonly isUntil: boolean, readonly condition: BoundExpression) {}
}

/** `Do [While|Until c] … Loop [While|Until c]` and `While c … Wend` (as a `Do While`). */
export class BoundDo extends BoundStatement {
  constructor(
    syntax: ScriptNode,
    readonly preCondition: BoundLoopCondition | undefined,
    readonly postCondition: BoundLoopCondition | undefined,
    readonly body: BoundBlock,
  ) {
    super(syntax);
  }
  /** A `While … Wend` loop: `Exit Do` never leaves it (§7.2). */
  get isWhileWend(): boolean {
    return this.syntax instanceof WhileBlock;
  }
}

/**
 * `With e … End With` (§7.2): evaluates `target` once into the frame's with-holder `slot`: an object value, or (`isReference`) a
 * reference to a record variable, element or field, which locks an array like an element reference (§5.2). `BoundWithReference` reads
 * the holder.
 */
export class BoundWith extends BoundStatement {
  readonly body = new BoundBlock();
  constructor(syntax: ScriptNode, readonly slot: number, readonly target: BoundExpression) { super(syntax); }
  get isReference(): boolean {
    return this.target instanceof BoundReference && this.target.type instanceof RecordType;
  }
}

/**
 * One `Branch` (§9.4). `writeSet` lists the variables whose storage the branch may write (directly, through procedures it calls and
 * through `ByRef` arguments): the run-time rule resolves each to its storage location at the `Parallel` statement (a reference parameter
 * to the location it refers to, an element reference to its array; a module or static variable to its slot; a local to the current
 * frame's slot) and raises error 1032 when two branches' resolved sets intersect. The body's labels are the branch's own (own error
 * handler state and own `Err`, §12.2).
 */
export class BoundBranch extends BoundNode {
  readonly writeSet: VariableSymbol[] = [];
  constructor(syntax: ScriptNode, readonly body: BoundBlock) { super(syntax); }
  get id(): number {
    return this.syntax.statementId;
  }
}

/** `Parallel [Any] … End Parallel` (§9.4). */
export class BoundParallel extends BoundStatement {
  constructor(syntax: ScriptNode, readonly isAny: boolean, readonly branches: readonly BoundBranch[]) { super(syntax); }
}

/** One dimension of a `ReDim` item: Long expressions; a missing lower bound is 0. */
export interface BoundReDimBound {
  readonly lower: BoundExpression | undefined;
  readonly upper: BoundExpression;
}

/** New bounds for a dynamic array (§5.2): bounds are Long expressions evaluated left to right. */
export class BoundReDimItem {
  constructor(readonly target: BoundReference, readonly bounds: readonly BoundReDimBound[]) {}
}

export class BoundReDim extends BoundStatement {
  constructor(syntax: ScriptNode, readonly preserve: boolean, readonly items: readonly BoundReDimItem[]) { super(syntax); }
}

/** `Erase a, …` (§5.2): resets a fixed-size array, releases a dynamic one. */
export class BoundErase extends BoundStatement {
  constructor(syntax: ScriptNode, readonly targets: readonly BoundReference[]) { super(syntax); }
}

export type ExitKind = 'sub' | 'function' | 'do' | 'for';

/** `Exit Sub|Function|Do|For`: leaves the procedure or the innermost loop of that kind (never a `Branch`). */
export class BoundExit extends BoundStatement {
  constructor(syntax: ScriptNode, readonly kind: ExitKind) { super(syntax); }
}

/** `On Error GoTo label | GoTo 0 | Resume Next` (§12.2), for the current activation (or branch). */
export class BoundOnError extends BoundStatement {
  constructor(syntax: ScriptNode, readonly mode: OnErrorMode, readonly label: BoundLabel | undefined) { super(syntax); }
}

/** `Resume Next` (`label` undefined) or `Resume label` (§12.2). */
export class BoundResume extends BoundStatement {
  constructor(syntax: ScriptNode, readonly label: BoundLabel | undefined) { super(syntax); }
}

/** `RaiseEvent Name(args)` (§9.5): arguments converted to the event's parameter types, in parameter order. */
export class BoundRaiseEvent extends BoundStatement {
  constructor(syntax: ScriptNode, readonly event: EventSymbol, readonly arguments_: readonly BoundExpression[]) { super(syntax); }
  get arguments(): readonly BoundExpression[] { return this.arguments_; }
}

/** `Sleep ms` (§9.2): a Long duration, 0 … 600,000 (error 5 otherwise). */
export class BoundSleep extends BoundStatement {
  constructor(syntax: ScriptNode, readonly duration: BoundExpression) { super(syntax); }
}

/**
 * `Wait For x.Event[(captures)]` (§9.5): takes the oldest queued event of the kind and writes its arguments into the capture variables
 * (exactly the event's parameter types).
 */
export class BoundWaitFor extends BoundStatement {
  constructor(syntax: ScriptNode, readonly kind: EventKind, readonly captures: readonly BoundVariableReference[]) { super(syntax); }
}

/** `Unload x` (§8.2): `target` is a `Character` value. */
export class BoundUnload extends BoundStatement {
  constructor(syntax: ScriptNode, readonly target: BoundExpression) { super(syntax); }
}

/** `DoEvents` (§9.5). */
export class BoundDoEvents extends BoundStatement {}

/** `End` (§9.7). */
export class BoundEnd extends BoundStatement {}

// ─────────────────────────────────────────── expressions ───────────────────────────────────────────

/**
 * A typed expression. When `constant` is set the expression is a constant expression (§5.1) already evaluated by the binder: the
 * interpreter uses the value and evaluates nothing.
 */
export abstract class BoundExpression extends BoundNode {
  constant: ScriptValue | undefined;
  constructor(syntax: ScriptNode, readonly type: BoundType) { super(syntax); }
}

/** A literal or folded constant (exact value; Single and Double keep their bits). */
export class BoundLiteral extends BoundExpression {
  constructor(syntax: ScriptNode, readonly value: ScriptValue) { super(syntax, ScalarType.of(value.type)); }
}

/** `Nothing`. */
export class BoundNothing extends BoundExpression {
  constructor(syntax: ScriptNode) { super(syntax, NothingType.instance); }
}

/**
 * `numeric`: §6.2 numeric conversion (`ScriptConversions.toNumeric`): widening of operands, assignment narrowing. `explicit`: the
 * conversion functions `CByte … CStr` and the `CStr` of `&` operands (`ScriptConversions.explicit`).
 */
export type ConversionKind = 'numeric' | 'explicit';

export class BoundConversion extends BoundExpression {
  constructor(syntax: ScriptNode, readonly operand: BoundExpression, target: ScalarType, readonly kind: ConversionKind) { super(syntax, target); }
  get target(): ScalarType {
    return this.type as ScalarType;
  }
}

export type UnaryOperator = 'negate' | 'not';

/**
 * Unary `-` (`ScriptOperators.negate`; a Byte operand was converted to Integer) or `Not` (`ScriptOperators.not`; Single and Double
 * operands were converted to Long).
 */
export class BoundUnary extends BoundExpression {
  constructor(syntax: ScriptNode, readonly op: UnaryOperator, readonly operand: BoundExpression) { super(syntax, operand.type); }
}

/**
 * A binary operator with operands already converted as the value contract requires: `add … modulo` → `ScriptOperators.arithmetic`,
 * `power` → `ScriptOperators.power`, `concatenate` (`&` and String `+`) → `ScriptOperators.concatenate`, comparisons →
 * `ScriptOperators.compare` (Boolean result), `and … imp` → `ScriptOperators.logical`. Both operands are always evaluated, left first
 * (§6.5).
 */
export class BoundBinary extends BoundExpression {
  constructor(syntax: ScriptNode, readonly op: ScriptBinaryOperator, readonly left: BoundExpression, readonly right: BoundExpression, type: BoundType) {
    super(syntax, type);
  }
}

/** `a Is b`: reference identity of two objects (or both `Nothing`). */
export class BoundIs extends BoundExpression {
  constructor(syntax: ScriptNode, readonly left: BoundExpression, readonly right: BoundExpression) { super(syntax, ScalarType.boolean); }
}

/** A pure built-in (§11) with exactly the arguments `Builtins.evaluate` expects (converted, defaults filled). */
export class BoundBuiltinCall extends BoundExpression {
  constructor(syntax: ScriptNode, readonly fn: BuiltinFunction, readonly arguments_: readonly BoundExpression[], type: BoundType) {
    super(syntax, type);
  }
  /** The built-in function (Swift/.NET `function`). */
  get function(): BuiltinFunction { return this.fn; }
  get arguments(): readonly BoundExpression[] { return this.arguments_; }
}

/**
 * Built-ins that are not pure (§11): they need the instance, the execution or the host.
 * - `rnd` → Single (§11.5).
 * - `randomize [seed]`: argument 0 is a Long (already converted with `CLng`) or absent (instance seed).
 * - `lBound(a[, d])`, `uBound(a[, d])` → Long: argument 0 is an array reference, argument 1 a Long or absent (1).
 * - `loadCharacter(id)`, `hostCharacter(name)` → Character; `BoundIntrinsicCall.name` is the constant.
 * - `hostObject(name)` → the target's interface type (`BoundIntrinsicCall.interface`).
 * - `loadResource(id)` → Resource; `loadResString(id)` → String (§10.3).
 * - `errNumber` → Long, `errDescription`, `errSource` → String (§12.2).
 * - `errRaise number[, source[, description]]`: Long, String, String (absent when not written).
 * - `errClear`.
 */
export type Intrinsic =
  | 'rnd' | 'randomize' | 'lBound' | 'uBound' | 'loadCharacter' | 'hostCharacter' | 'hostObject' | 'loadResource' | 'loadResString'
  | 'errNumber' | 'errDescription' | 'errSource' | 'errRaise' | 'errClear';

/** A non-pure built-in. Arguments are converted; an absent optional argument is undefined. */
export class BoundIntrinsicCall extends BoundExpression {
  constructor(
    syntax: ScriptNode,
    readonly intrinsic: Intrinsic,
    readonly arguments_: readonly (BoundExpression | undefined)[],
    type: BoundType,
    /** The constant id or binding name of `LoadCharacter`, `HostCharacter`, `HostObject`, `LoadResource`, `LoadResString`. */
    readonly name: string | undefined = undefined,
    readonly interface_: string | undefined = undefined,
  ) {
    super(syntax, type);
  }
  /** The interface the target of `HostObject` declares (checked against the binding at `createInstance`). */
  get interface(): string | undefined { return this.interface_; }
  get arguments(): readonly (BoundExpression | undefined)[] { return this.arguments_; }
}

/**
 * How a procedure argument is passed.
 * - `value`: `ByVal`: `BoundArgument.value` converted to the parameter type, copied into a new frame slot.
 * - `reference`: `ByRef` with an assignable argument of exactly the parameter type: `BoundArgument.value` is a `BoundReference` whose
 *   location the parameter refers to (indexes evaluated once at the call; an element or a field of an element locks its array until
 *   the call returns).
 * - `temporary`: `ByRef` with another argument (expression, constant, parenthesized, property, `With` object member): a temporary
 *   initialized with `BoundArgument.value` (converted), counted as a storage cell (§17.1).
 * - `array`: an array parameter: `BoundArgument.value` is a reference to an array of exactly the element type.
 * - `default`: an omitted `Optional` argument: `BoundArgument.defaultValue` (undefined for an object parameter: `Nothing`); a `ByRef`
 *   parameter receives a temporary holding it.
 */
export type ArgumentKind = 'value' | 'reference' | 'temporary' | 'array' | 'default';

export class BoundArgument {
  constructor(
    readonly kind: ArgumentKind,
    readonly value: BoundExpression | undefined,
    readonly defaultValue: ScriptValue | undefined = undefined,
  ) {}
}

/**
 * A call of a script procedure (§7.3): one argument per parameter, in parameter order (named arguments are already placed). The
 * arguments are evaluated left to right in source order (§6.8): `evaluationOrder` lists parameter indexes in the order their arguments
 * were written; omitted ones follow.
 */
export class BoundProcedureCall extends BoundExpression {
  constructor(
    syntax: ScriptNode,
    readonly procedure: ProcedureSymbol,
    readonly arguments_: readonly BoundArgument[],
    readonly evaluationOrder: readonly number[],
  ) {
    super(syntax, procedure.isFunction ? procedure.returnType : VoidType.instance);
  }
  get arguments(): readonly BoundArgument[] { return this.arguments_; }
}

/**
 * A method or function call on a character or host object (§8.3, §10.2). `target` is evaluated first (error 91 for `Nothing`), then the
 * arguments in `evaluationOrder`. `arguments` has one entry per member parameter in parameter order, converted to the parameter type;
 * undefined for an omitted optional parameter without default (passed as absent).
 */
export class BoundMemberCall extends BoundExpression {
  constructor(
    syntax: ScriptNode,
    readonly target: BoundExpression,
    readonly member: ObjectMember,
    readonly arguments_: readonly (BoundExpression | undefined)[],
    readonly evaluationOrder: readonly number[],
  ) {
    super(syntax, member.valueType ?? VoidType.instance);
  }
  get arguments(): readonly (BoundExpression | undefined)[] { return this.arguments_; }
}

/** A property read of a character, resource or host object (synchronous; no lease, §9.4). */
export class BoundPropertyRead extends BoundExpression {
  constructor(syntax: ScriptNode, readonly target: BoundExpression, readonly member: ObjectMember) {
    super(syntax, member.valueType ?? ErrorType.instance);
  }
}

/** An access to a member of an interface without description (§10.2): accepted with `unchecked-member`, never executable. */
export class BoundUnchecked extends BoundExpression {
  constructor(syntax: ScriptNode) { super(syntax, UncheckedType.instance); }
}

/** An expression after a reported error. */
export class BoundError extends BoundExpression {
  constructor(syntax: ScriptNode) { super(syntax, ErrorType.instance); }
}

// ─────────────────────────────────────────── references ───────────────────────────────────────────

/**
 * A storage designator (§7.4 "Representation"): read as a value in value positions, used as a location for assignment targets, `ByRef`
 * arguments, `With` holders, `ReDim`/`Erase` and captures.
 */
export abstract class BoundReference extends BoundExpression {
  /** The variable whose storage contains the location (the `Parallel` storage unit, §9.4); undefined for a `With` holder of a value. */
  abstract get root(): VariableSymbol | undefined;
}

/** A variable, parameter or function result. A reference parameter's slot holds a reference that is followed. */
export class BoundVariableReference extends BoundReference {
  constructor(syntax: ScriptNode, readonly variable: VariableSymbol) { super(syntax, variable.type); }
  override get root(): VariableSymbol | undefined { return this.variable; }
}

/** `a(i, …)`: indexes are Long expressions, one per dimension (error 9 for a wrong count at run time for dynamic arrays). */
export class BoundElementReference extends BoundReference {
  constructor(syntax: ScriptNode, readonly array: BoundReference, readonly indexes: readonly BoundExpression[]) {
    super(syntax, array.type instanceof ArrayType ? array.type.element : ErrorType.instance);
  }
  override get root(): VariableSymbol | undefined { return this.array.root; }
}

/** `p.Field`: a field of a record designator (a location), or of a record value such as a function result (then only readable). */
export class BoundFieldReference extends BoundReference {
  constructor(syntax: ScriptNode, readonly record: BoundExpression, readonly field: RecordField) { super(syntax, field.type); }
  override get root(): VariableSymbol | undefined {
    return this.record instanceof BoundReference ? this.record.root : undefined;
  }
}

/** The value or reference held by an enclosing `With` (`BoundWith.slot`). */
export class BoundWithReference extends BoundReference {
  constructor(syntax: ScriptNode, readonly with_: BoundWith, type: BoundType) { super(syntax, type); }
  /** The `With` statement whose holder this reads (Swift/.NET `with`). */
  get with(): BoundWith { return this.with_; }
  get slot(): number { return this.with_.slot; }
  /** The root of the `With` expression when it is a designator (also for an object variable: its lease unit). */
  override get root(): VariableSymbol | undefined {
    const t = this.with_.target;
    return t instanceof BoundReference ? t.root : undefined;
  }
}
