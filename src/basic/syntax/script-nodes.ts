// Translated from CharacterRuntime.NET (MIT).

import { ScriptCanonicalForm as Canon, type ScriptCanonicalObject } from './script-canonical-form.js';
import { SourceSpan } from './source-text.js';
import { ScriptSyntaxElement, ScriptTokenKind, type ScriptToken } from './script-token.js';

/** Node kinds of the concrete tree, one per production of CharacterScript.md §15 (§16.1); the `kind` value of the canonical form. */
export type ScriptSyntaxKind =
  | 'Script' | 'VersionDirective' | 'OptionExplicitStatement' | 'ConstStatement' | 'Constant' | 'DimStatement' | 'StaticStatement'
  | 'Variable' | 'ArrayBound' | 'EventDeclaration' | 'TypeDeclaration' | 'Field' | 'SubProcedure' | 'FunctionProcedure' | 'Parameter'
  | 'ReDimStatement' | 'ReDimItem' | 'EraseStatement' | 'AssignmentStatement' | 'SetStatement' | 'CallStatement' | 'Argument'
  | 'ExitStatement' | 'OnErrorStatement' | 'ResumeStatement' | 'RaiseEventStatement' | 'SleepStatement' | 'WaitForStatement'
  | 'UnloadStatement' | 'DoEventsStatement' | 'EndStatement' | 'Label' | 'SingleLineIf' | 'IfBlock' | 'ElseIfClause' | 'ElseClause'
  | 'SelectBlock' | 'CaseClause' | 'CaseElseClause' | 'CaseValue' | 'CaseRange' | 'CaseIs' | 'ForBlock' | 'DoBlock' | 'LoopCondition'
  | 'WhileBlock' | 'WithBlock' | 'ParallelBlock' | 'BranchClause' | 'LiteralExpression' | 'NameExpression' | 'MemberAccess'
  | 'InvocationExpression' | 'UnaryExpression' | 'BinaryExpression' | 'ParenthesizedExpression' | 'InvalidStatement';

/**
 * A node of the concrete syntax tree (CharacterScript.md §16.1). `elements` holds every token and child node in source order, so the
 * tree reproduces the source exactly; the typed properties of each node kind give the parts. `statementId` is the statement id
 * (pre-order index, §16.1) for statement and clause nodes inside procedures, otherwise −1.
 */
export abstract class ScriptNode extends ScriptSyntaxElement {
  /** Tokens and child nodes in source order. */
  readonly elements: readonly ScriptSyntaxElement[];
  /** The parent node; undefined for the root. */
  parent: ScriptNode | undefined;
  /** The statement id (§16.1), or −1 when the node is not a statement or clause inside a procedure. */
  statementId = -1;

  constructor(elements: readonly ScriptSyntaxElement[]) {
    super();
    this.elements = elements;
    for (const e of elements) if (e instanceof ScriptNode) e.parent = this;
  }

  abstract get kind(): ScriptSyntaxKind;

  /**
   * True for the kinds that receive statement ids inside procedures: statements, block statements and the clauses `ElseIf`, `Else`,
   * `Case`, `Case Else` and `Branch`.
   */
  get isStatement(): boolean {
    return false;
  }

  get childNodes(): ScriptNode[] {
    return this.elements.filter((e): e is ScriptNode => e instanceof ScriptNode);
  }

  override get firstToken(): ScriptToken | undefined {
    for (const e of this.elements) {
      const t = e.firstToken;
      if (t !== undefined) return t;
    }
    return undefined;
  }

  override get lastToken(): ScriptToken | undefined {
    for (let i = this.elements.length - 1; i >= 0; i--) {
      const t = this.elements[i].lastToken;
      if (t !== undefined) return t;
    }
    return undefined;
  }

  override get span(): SourceSpan {
    const first = this.firstToken;
    if (first === undefined) return SourceSpan.origin;
    const last = this.significantLast() ?? first;
    return first.source.span(first.offset, Math.max(first.offset, last.end));
  }

  override get fullSpan(): SourceSpan {
    const first = this.firstToken;
    const last = this.lastToken;
    if (first === undefined || last === undefined) return SourceSpan.origin;
    return first.source.span(first.fullSpan.start, last.end);
  }

  /** The last token that is not a line end (spans of statements and blocks end before their final line end). */
  significantLast(): ScriptToken | undefined {
    for (let i = this.elements.length - 1; i >= 0; i--) {
      const e = this.elements[i];
      if (e instanceof ScriptNode) {
        const t = e.significantLast();
        if (t !== undefined) return t;
      } else {
        const t = e as ScriptToken;
        if (t.kind !== ScriptTokenKind.newLine && t.kind !== ScriptTokenKind.endOfFile) return t;
      }
    }
    return undefined;
  }

  /** All tokens of the subtree in source order. */
  tokens(): ScriptToken[] {
    const result: ScriptToken[] = [];
    this.collectTokens(result);
    return result;
  }

  private collectTokens(result: ScriptToken[]): void {
    for (const e of this.elements) {
      if (e instanceof ScriptNode) e.collectTokens(result);
      else result.push(e as ScriptToken);
    }
  }

  /** All nodes of the subtree in pre-order (this node first). */
  descendantsAndSelf(): ScriptNode[] {
    const result: ScriptNode[] = [];
    this.collectNodes(result);
    return result;
  }

  private collectNodes(result: ScriptNode[]): void {
    result.push(this);
    for (const e of this.elements) if (e instanceof ScriptNode) e.collectNodes(result);
  }

  override writeTo(out: string[]): void {
    for (const e of this.elements) e.writeTo(out);
  }

  /** The members of the canonical form other than `kind`, `line`, `column` and `id`. @internal */
  addCanonical(_m: ScriptCanonicalObject): void {}
}

/** Base of statement nodes (§15.3) and of the module-level declarations that share their productions. */
export abstract class ScriptStatement extends ScriptNode {
  override get isStatement(): boolean {
    return true;
  }
}

/** Base of expression nodes (§15.4). */
export abstract class ScriptExpression extends ScriptNode {
  /** Depth of the expression tree below and including this node (§17 expression limits). @internal */
  treeDepth = 1;
  /** Expression nodes of the subtree (§17 expression limits). @internal */
  treeNodes = 1;
}

// ───────────────────────────────── module ─────────────────────────────────

/** The whole script (§15.2). */
export class ScriptRoot extends ScriptNode {
  constructor(
    e: readonly ScriptSyntaxElement[],
    /** The version line; undefined only in a tree with a `missing-version` diagnostic. */
    readonly version: VersionDirective | undefined,
    /** Module lines: declarations, procedures and (in a tree with errors) invalid statements. */
    readonly members: readonly ScriptNode[],
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'Script'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.version = Canon.node(this.version); m.members = Canon.nodes(this.members); }
}

/** `Version major.minor` (§3.1). */
export class VersionDirective extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly major: number, readonly minor: number) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'VersionDirective'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.major = this.major; m.minor = this.minor; }
}

/** `Option Explicit` (no effect: declarations are always required). */
export class OptionExplicitStatement extends ScriptStatement {
  override get kind(): ScriptSyntaxKind { return 'OptionExplicitStatement'; }
  override get isStatement(): boolean { return false; }
}

/** `Const` with one or more items (module or procedure). */
export class ConstStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly constants: readonly ConstantDeclarator[]) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'ConstStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.constants = Canon.nodes(this.constants); }
}

/** `Name [As Type] = expression` of a `Const`. */
export class ConstantDeclarator extends ScriptNode {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly name: ScriptToken,
    /** The type token, or undefined when `As` is missing (`missing-type`). */
    readonly typeName: ScriptToken | undefined,
    readonly value: ScriptExpression,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'Constant'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.name = this.name.text; m.type = Canon.name(this.typeName); m.value = Canon.node(this.value);
  }
}

/** `Dim [WithEvents] var, …` (module or procedure). */
export class DimStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly withEvents: boolean, readonly variables: readonly VariableDeclarator[]) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'DimStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.withEvents = this.withEvents; m.variables = Canon.nodes(this.variables); }
}

/** `Static var, …` (procedure). */
export class StaticStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly variables: readonly VariableDeclarator[]) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'StaticStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.variables = Canon.nodes(this.variables); }
}

/**
 * `name[(bounds)] [As Type]`: `bounds` is undefined for a scalar, empty for a dynamic array (`()`), else the dimensions of a
 * fixed-size array.
 */
export class VariableDeclarator extends ScriptNode {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly name: ScriptToken,
    readonly bounds: readonly ArrayBound[] | undefined,
    readonly typeName: ScriptToken | undefined,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'Variable'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.name = this.name.text; m.bounds = Canon.bounds(this.bounds); m.type = Canon.name(this.typeName);
  }
}

/** One dimension `[lower To] upper`. */
export class ArrayBound extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly lower: ScriptExpression | undefined, readonly upper: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'ArrayBound'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.lower = Canon.node(this.lower); m.upper = Canon.node(this.upper); }
}

/** `Event Name[(params)]` (§9.5). */
export class EventDeclaration extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly name: ScriptToken, readonly parameters: readonly ParameterDeclaration[]) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'EventDeclaration'; }
  override get isStatement(): boolean { return false; }
  override addCanonical(m: ScriptCanonicalObject): void { m.name = this.name.text; m.parameters = Canon.nodes(this.parameters); }
}

/** `[Private] Type Name … End Type` (§5.3). */
export class TypeDeclaration extends ScriptStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly isPrivate: boolean,
    readonly name: ScriptToken,
    readonly fields: readonly FieldDeclarator[],
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'TypeDeclaration'; }
  override get isStatement(): boolean { return false; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.private = this.isPrivate; m.name = this.name.text; m.fields = Canon.nodes(this.fields);
  }
}

/** A record field `name[(bounds)] [As Type]`. */
export class FieldDeclarator extends ScriptNode {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly name: ScriptToken,
    readonly bounds: readonly ArrayBound[] | undefined,
    readonly typeName: ScriptToken | undefined,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'Field'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.name = this.name.text; m.bounds = Canon.bounds(this.bounds); m.type = Canon.name(this.typeName);
  }
}

/** Base of `Sub` and `Function` procedures (§7.3). */
export abstract class ProcedureDeclaration extends ScriptStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    /** The `Public` or `Private` keyword, or undefined. */
    readonly access: ScriptToken | undefined,
    readonly name: ScriptToken,
    readonly parameters: readonly ParameterDeclaration[],
    /** Statements and labels. */
    readonly body: readonly ScriptNode[],
  ) {
    super(e);
  }
  override get isStatement(): boolean { return false; }
  get isPublic(): boolean { return this.access?.kind === ScriptTokenKind.public; }
}

export class SubProcedure extends ProcedureDeclaration {
  override get kind(): ScriptSyntaxKind { return 'SubProcedure'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.access = Canon.name(this.access); m.name = this.name.text; m.parameters = Canon.nodes(this.parameters); m.body = Canon.nodes(this.body);
  }
}

export class FunctionProcedure extends ProcedureDeclaration {
  constructor(
    e: readonly ScriptSyntaxElement[],
    access: ScriptToken | undefined,
    name: ScriptToken,
    parameters: readonly ParameterDeclaration[],
    readonly returnType: ScriptToken | undefined,
    body: readonly ScriptNode[],
  ) {
    super(e, access, name, parameters, body);
  }
  override get kind(): ScriptSyntaxKind { return 'FunctionProcedure'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.access = Canon.name(this.access); m.name = this.name.text; m.parameters = Canon.nodes(this.parameters);
    m.returnType = Canon.name(this.returnType); m.body = Canon.nodes(this.body);
  }
}

/** `[Optional] [ByVal|ByRef] name[()] [As Type] [= default]`. */
export class ParameterDeclaration extends ScriptNode {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly isOptional: boolean,
    /** The `ByVal` or `ByRef` keyword, or undefined (ByRef by default, §7.4). */
    readonly passing: ScriptToken | undefined,
    readonly name: ScriptToken,
    readonly isArray: boolean,
    readonly typeName: ScriptToken | undefined,
    readonly defaultValue: ScriptExpression | undefined,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'Parameter'; }
  get isByVal(): boolean { return this.passing?.kind === ScriptTokenKind.byVal; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.optional = this.isOptional; m.passing = Canon.name(this.passing); m.name = this.name.text; m.array = this.isArray;
    m.type = Canon.name(this.typeName); m.default = Canon.node(this.defaultValue);
  }
}

// ───────────────────────────────── statements ─────────────────────────────────

/** `ReDim [Preserve] item, …`. */
export class ReDimStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly preserve: boolean, readonly items: readonly ReDimItem[]) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'ReDimStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.preserve = this.preserve; m.items = Canon.nodes(this.items); }
}

/** `target(bounds) [As Type]` of a `ReDim`. */
export class ReDimItem extends ScriptNode {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly target: ScriptExpression,
    readonly bounds: readonly ArrayBound[],
    readonly typeName: ScriptToken | undefined,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'ReDimItem'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.target = Canon.node(this.target); m.bounds = Canon.nodes(this.bounds); m.type = Canon.name(this.typeName);
  }
}

export class EraseStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly targets: readonly ScriptExpression[]) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'EraseStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.targets = Canon.nodes(this.targets); }
}

/** `[Let] target = value`. */
export class AssignmentStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly hasLet: boolean, readonly target: ScriptExpression, readonly value: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'AssignmentStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.let = this.hasLet; m.target = Canon.node(this.target); m.value = Canon.node(this.value); }
}

/** `Set target = value`. */
export class SetStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly target: ScriptExpression, readonly value: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'SetStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.target = Canon.node(this.target); m.value = Canon.node(this.value); }
}

/**
 * A call statement (§7.3, §15.5 rules 2 and 4): `Name args` or `Call Name(args)`. An argument written as a parenthesized expression is
 * a `ParenthesizedExpression` (it passes a temporary, §7.4).
 */
export class CallStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly hasCall: boolean, readonly callee: ScriptExpression, readonly arguments_: readonly ArgumentNode[]) { super(e); }
  /** The arguments in source order. */
  get arguments(): readonly ArgumentNode[] { return this.arguments_; }
  override get kind(): ScriptSyntaxKind { return 'CallStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.call = this.hasCall; m.callee = Canon.node(this.callee); m.arguments = Canon.nodes(this.arguments_);
  }
}

/** `[Name :=] value`. */
export class ArgumentNode extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly name: ScriptToken | undefined, readonly value: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'Argument'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.name = Canon.text(this.name); m.value = Canon.node(this.value); }
}

/** `Exit Do|For|Sub|Function`. */
export class ExitStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly target: ScriptToken) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'ExitStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.target = this.target.canonicalText; }
}

/** The forms of `On Error` (§12.2): the canonical `mode`. */
export type OnErrorMode = 'GoTo' | 'Disable' | 'ResumeNext';

export class OnErrorStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly mode: OnErrorMode, readonly label: ScriptToken | undefined) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'OnErrorStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.mode = this.mode; m.label = Canon.text(this.label); }
}

/** `Resume Next` (`label` undefined) or `Resume label`. */
export class ResumeStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly label: ScriptToken | undefined) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'ResumeStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.label = Canon.text(this.label); }
}

export class RaiseEventStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly name: ScriptToken, readonly arguments_: readonly ArgumentNode[]) { super(e); }
  get arguments(): readonly ArgumentNode[] { return this.arguments_; }
  override get kind(): ScriptSyntaxKind { return 'RaiseEventStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.name = this.name.text; m.arguments = Canon.nodes(this.arguments_); }
}

export class SleepStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly duration: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'SleepStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.duration = Canon.node(this.duration); }
}

/** `Wait For object.Event[(captures)]` (§9.5). */
export class WaitForStatement extends ScriptStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly source: ScriptToken,
    readonly eventName: ScriptToken,
    readonly captures: readonly ScriptToken[],
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'WaitForStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.object = this.source.text; m.event = this.eventName.text; m.captures = this.captures.map((c) => c.text);
  }
}

export class UnloadStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly target: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'UnloadStatement'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.target = Canon.node(this.target); }
}

export class DoEventsStatement extends ScriptStatement {
  override get kind(): ScriptSyntaxKind { return 'DoEventsStatement'; }
}

/** `End` alone: ends the instance (§9.7). */
export class EndStatement extends ScriptStatement {
  override get kind(): ScriptSyntaxKind { return 'EndStatement'; }
}

/** A label line `name:` (§4.2); not a statement. */
export class LabelNode extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly name: ScriptToken) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'Label'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.name = this.name.text; }
}

/** A single-line `If c Then stmts [Else stmts]` (§15.5 rule 6). */
export class SingleLineIfStatement extends ScriptStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly condition: ScriptExpression,
    readonly thenStatements: readonly ScriptStatement[],
    readonly elseStatements: readonly ScriptStatement[] | undefined,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'SingleLineIf'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.condition = Canon.node(this.condition); m.then = Canon.nodes(this.thenStatements);
    m.else = this.elseStatements === undefined ? null : Canon.nodes(this.elseStatements);
  }
}

/** Base of block statements, whose body is a list of statements and labels. */
export abstract class BlockStatement extends ScriptStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly body: readonly ScriptNode[]) { super(e); }
}

/** Base of the clauses that carry statement ids (`ElseIf`, `Else`, `Case`, `Case Else`, `Branch`). */
export abstract class ScriptClause extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly body: readonly ScriptNode[]) { super(e); }
  override get isStatement(): boolean { return true; }
}

export class IfBlock extends BlockStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly condition: ScriptExpression,
    body: readonly ScriptNode[],
    readonly elseIfs: readonly ElseIfClause[],
    readonly elseClause: ElseClause | undefined,
  ) {
    super(e, body);
  }
  override get kind(): ScriptSyntaxKind { return 'IfBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.condition = Canon.node(this.condition); m.body = Canon.nodes(this.body); m.elseIfs = Canon.nodes(this.elseIfs);
    m.else = Canon.node(this.elseClause);
  }
}

export class ElseIfClause extends ScriptClause {
  constructor(e: readonly ScriptSyntaxElement[], readonly condition: ScriptExpression, body: readonly ScriptNode[]) { super(e, body); }
  override get kind(): ScriptSyntaxKind { return 'ElseIfClause'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.condition = Canon.node(this.condition); m.body = Canon.nodes(this.body); }
}

export class ElseClause extends ScriptClause {
  override get kind(): ScriptSyntaxKind { return 'ElseClause'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.body = Canon.nodes(this.body); }
}

export class SelectBlock extends BlockStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly selector: ScriptExpression,
    readonly cases: readonly CaseClause[],
    readonly elseClause: CaseElseClause | undefined,
  ) {
    super(e, []);
  }
  override get kind(): ScriptSyntaxKind { return 'SelectBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.expression = Canon.node(this.selector); m.cases = Canon.nodes(this.cases); m.else = Canon.node(this.elseClause);
  }
}

export class CaseClause extends ScriptClause {
  constructor(
    e: readonly ScriptSyntaxElement[],
    /** `CaseValueItem`, `CaseRangeItem` and `CaseIsItem` nodes. */
    readonly items: readonly ScriptNode[],
    body: readonly ScriptNode[],
  ) {
    super(e, body);
  }
  override get kind(): ScriptSyntaxKind { return 'CaseClause'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.items = Canon.nodes(this.items); m.body = Canon.nodes(this.body); }
}

export class CaseElseClause extends ScriptClause {
  override get kind(): ScriptSyntaxKind { return 'CaseElseClause'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.body = Canon.nodes(this.body); }
}

export class CaseValueItem extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly value: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'CaseValue'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.value = Canon.node(this.value); }
}

export class CaseRangeItem extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly lower: ScriptExpression, readonly upper: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'CaseRange'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.lower = Canon.node(this.lower); m.upper = Canon.node(this.upper); }
}

/** `Is op value` (op one of `= <> < > <= >=`). */
export class CaseIsItem extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly operatorToken: ScriptToken, readonly value: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'CaseIs'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.operator = this.operatorToken.text; m.value = Canon.node(this.value); }
}

export class ForBlock extends BlockStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly variable: ScriptToken,
    readonly start: ScriptExpression,
    readonly end: ScriptExpression,
    readonly step: ScriptExpression | undefined,
    body: readonly ScriptNode[],
    readonly nextVariable: ScriptToken | undefined,
  ) {
    super(e, body);
  }
  override get kind(): ScriptSyntaxKind { return 'ForBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.variable = this.variable.text; m.start = Canon.node(this.start); m.end = Canon.node(this.end); m.step = Canon.node(this.step);
    m.body = Canon.nodes(this.body); m.next = Canon.text(this.nextVariable);
  }
}

/** `While c` or `Until c` after `Do` or `Loop`. */
export class LoopCondition extends ScriptNode {
  constructor(e: readonly ScriptSyntaxElement[], readonly isUntil: boolean, readonly condition: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'LoopCondition'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.until = this.isUntil; m.condition = Canon.node(this.condition); }
}

export class DoBlock extends BlockStatement {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly doCondition: LoopCondition | undefined,
    body: readonly ScriptNode[],
    readonly loopCondition: LoopCondition | undefined,
  ) {
    super(e, body);
  }
  override get kind(): ScriptSyntaxKind { return 'DoBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.doCondition = Canon.node(this.doCondition); m.body = Canon.nodes(this.body); m.loopCondition = Canon.node(this.loopCondition);
  }
}

export class WhileBlock extends BlockStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly condition: ScriptExpression, body: readonly ScriptNode[]) { super(e, body); }
  override get kind(): ScriptSyntaxKind { return 'WhileBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.condition = Canon.node(this.condition); m.body = Canon.nodes(this.body); }
}

export class WithBlock extends BlockStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly expression: ScriptExpression, body: readonly ScriptNode[]) { super(e, body); }
  override get kind(): ScriptSyntaxKind { return 'WithBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.expression = Canon.node(this.expression); m.body = Canon.nodes(this.body); }
}

/** `Parallel [Any]` … `End Parallel` (§9.4). */
export class ParallelBlock extends BlockStatement {
  constructor(e: readonly ScriptSyntaxElement[], readonly isAny: boolean, readonly branches: readonly BranchClause[]) { super(e, []); }
  override get kind(): ScriptSyntaxKind { return 'ParallelBlock'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.any = this.isAny; m.branches = Canon.nodes(this.branches); }
}

export class BranchClause extends ScriptClause {
  override get kind(): ScriptSyntaxKind { return 'BranchClause'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.body = Canon.nodes(this.body); }
}

/** Text the parser could not read (always with a parse diagnostic); keeps the tokens for round-tripping. */
export class InvalidStatement extends ScriptStatement {
  override get kind(): ScriptSyntaxKind { return 'InvalidStatement'; }
  override get isStatement(): boolean { return false; }
}

// ───────────────────────────────── expressions ─────────────────────────────────

/** A literal (§4.2): numeric, string, `True`, `False` or `Nothing`. */
export class LiteralExpression extends ScriptExpression {
  constructor(e: readonly ScriptSyntaxElement[], readonly token: ScriptToken) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'LiteralExpression'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    switch (this.token.kind) {
      case ScriptTokenKind.stringLiteral: m.type = 'String'; m.value = this.token.stringValue ?? ''; return;
      case ScriptTokenKind.true:
      case ScriptTokenKind.false: m.type = 'Boolean'; m.value = this.token.kind === ScriptTokenKind.true; return;
      case ScriptTokenKind.nothing: m.type = 'Nothing'; m.value = null; return;
      default: {
        const v = this.token.value;
        if (v === undefined) { m.type = null; m.value = null; return; }
        m.type = TYPE_NAMES[v.type];
        const n = v.exactInteger;
        m.value = n !== undefined ? n : this.token.text;
      }
    }
  }
}

const TYPE_NAMES = ['Byte', 'Integer', 'Long', 'Single', 'Double', 'Boolean', 'String'];

/** A name (identifier, string-function name such as `Left$`, or the keyword `String` used as a function). */
export class NameExpression extends ScriptExpression {
  constructor(e: readonly ScriptSyntaxElement[], readonly name: ScriptToken) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'NameExpression'; }
  /** The name as written (a keyword in canonical spelling), with `$` for string-function names. */
  get identifier(): string { return this.name.canonicalText; }
  override addCanonical(m: ScriptCanonicalObject): void { m.name = this.identifier; }
}

/** `target.Member`, or `.Member` inside `With` (`target` undefined). */
export class MemberAccessExpression extends ScriptExpression {
  constructor(e: readonly ScriptSyntaxElement[], readonly target: ScriptExpression | undefined, readonly member: ScriptToken) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'MemberAccess'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.target = Canon.node(this.target); m.member = this.member.text; }
}

/** `target(args)`: a call, an array index or the index of an array field (§15.5 rule 3; the binder decides). */
export class InvocationExpression extends ScriptExpression {
  constructor(e: readonly ScriptSyntaxElement[], readonly target: ScriptExpression, readonly arguments_: readonly ArgumentNode[]) { super(e); }
  get arguments(): readonly ArgumentNode[] { return this.arguments_; }
  override get kind(): ScriptSyntaxKind { return 'InvocationExpression'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.target = Canon.node(this.target); m.arguments = Canon.nodes(this.arguments_); }
}

/** Unary `-` or `Not`. */
export class UnaryExpression extends ScriptExpression {
  constructor(e: readonly ScriptSyntaxElement[], readonly operatorToken: ScriptToken, readonly operand: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'UnaryExpression'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.operator = Canon.operatorText(this.operatorToken); m.operand = Canon.node(this.operand); }
}

export class BinaryExpression extends ScriptExpression {
  constructor(
    e: readonly ScriptSyntaxElement[],
    readonly left: ScriptExpression,
    readonly operatorToken: ScriptToken,
    readonly right: ScriptExpression,
  ) {
    super(e);
  }
  override get kind(): ScriptSyntaxKind { return 'BinaryExpression'; }
  override addCanonical(m: ScriptCanonicalObject): void {
    m.operator = Canon.operatorText(this.operatorToken); m.left = Canon.node(this.left); m.right = Canon.node(this.right);
  }
}

export class ParenthesizedExpression extends ScriptExpression {
  constructor(e: readonly ScriptSyntaxElement[], readonly expression: ScriptExpression) { super(e); }
  override get kind(): ScriptSyntaxKind { return 'ParenthesizedExpression'; }
  override addCanonical(m: ScriptCanonicalObject): void { m.expression = Canon.node(this.expression); }
}
