// Translated from CharacterRuntime.NET (MIT).

import { ScriptValue } from '../values/script-value.js';
import { ScriptConversions } from '../values/value-contracts.js';
import { ScriptDiagnosticCodes as Codes } from '../syntax/script-diagnostic.js';
import {
  AssignmentStatement, BranchClause, CallStatement, CaseIsItem, CaseRangeItem, CaseValueItem, ConstStatement, DimStatement, DoBlock,
  DoEventsStatement, EndStatement, EraseStatement, ExitStatement, ForBlock, IfBlock, InvalidStatement, InvocationExpression, LabelNode,
  MemberAccessExpression, NameExpression, OnErrorStatement, ParallelBlock, ProcedureDeclaration, RaiseEventStatement, ReDimStatement,
  ResumeStatement, SelectBlock, SetStatement, SingleLineIfStatement, SleepStatement, StaticStatement, UnloadStatement, WaitForStatement,
  WhileBlock, WithBlock, type ScriptExpression, type ScriptNode, type VariableDeclarator,
} from '../syntax/script-nodes.js';
import { ScriptTokenKind as K, type ScriptToken } from '../syntax/script-token.js';
import { ASCII, caseKey } from '../syntax/source-text.js';
import { Binder } from './binder.js';
import { Context, Effects } from './binder-context.js';
import { trimDollars } from './binder-calls.js';
import { SemanticEventReference } from './semantic-symbols.js';
import { assignable, capitalize, comparisonOperator, isAssignable, isErr, literal } from './binder-expressions.js';
import {
  BoundAssignment, BoundBlock, BoundBranch, BoundCallStatement, BoundCase, BoundCaseItem, BoundConditional, BoundDo, BoundDoEvents,
  BoundEnd, BoundErase, BoundError, BoundExit, BoundFor, BoundIf, BoundIntrinsicCall, BoundLabel, BoundLoopCondition, BoundMemberCall,
  BoundOnError, BoundParallel, BoundPropertyAssignment, BoundProcedureCall, BoundRaiseEvent, BoundReDim, BoundReDimItem,
  BoundReference, BoundResume, BoundSelect, BoundSet, BoundSleep, BoundBuiltinCall, BoundUnload, BoundVariableReference, BoundWaitFor,
  BoundWith, BoundWithReference, type BoundExpression, type BoundReDimBound, type BoundStatement, type ExitKind,
} from './bound-nodes.js';
import { ArrayType, ErrorType, NothingType, ObjectType, RecordType, saturatingAdd, ScalarType, TypeFacts, type BoundType } from './bound-types.js';
import { MemberCatalog, MemberParameter, type ObjectMember } from './members.js';
import { ConstantSymbol, EventSymbol, ProcedureSymbol, VariableSymbol } from './symbols.js';

declare module './binder.js' {
  interface Binder {
    bindProcedure(p: ProcedureSymbol): void;
    bindList(nodes: readonly ScriptNode[], block: BoundBlock, owner: ScriptNode): void;
    bindBody(nodes: readonly ScriptNode[], owner: ScriptNode): BoundBlock;
    condition(expression: ScriptExpression): BoundExpression;
    longValue(expression: ScriptExpression, what: string): BoundExpression;
    memberTarget(m: MemberAccessExpression): BoundExpression | undefined;
  }
}

/** The target of an assignment: a storage reference, or a property of an object. */
interface Target {
  readonly reference: BoundReference | undefined;
  readonly object: BoundExpression | undefined;
  readonly property: ObjectMember | undefined;
}

export function ancestor<T extends ScriptNode>(node: ScriptNode, type: abstract new (...args: never[]) => T): T | undefined {
  for (let n = node.parent; n !== undefined; n = n.parent) if (n instanceof type) return n;
  return undefined;
}

// ───────────────────────────── procedures ─────────────────────────────

/** Declares the procedure's locals, `Static` locals, constants and labels (§5.1: the whole procedure is their scope; no block scope). */
function declareLocals(b: Binder, p: ProcedureSymbol): void {
  const declared: { variable: VariableSymbol; declaration: VariableDeclarator }[] = [];
  for (const root of p.declaration.body) {
    for (const node of root.descendantsAndSelf()) {
      b.currentStatement = node;
      if (node instanceof DimStatement || node instanceof StaticStatement) {
        const isStatic = node instanceof StaticStatement;
        for (const v of node.variables) {
          const variable = new VariableSymbol(v.name.text, v.name.span, isStatic ? 'static' : 'local', ErrorType.instance, p, v);
          variable.declaringBranch = ancestor(v, BranchClause);
          if (!b.declareLocalName(p, v.name, variable)) continue;
          declared.push({ variable, declaration: v });
        }
      } else if (node instanceof ConstStatement) {
        for (const d of node.constants) {
          const constant = new ConstantSymbol(d.name.text, d.name.span, d, p);
          if (b.declareLocalName(p, d.name, constant)) p.constants.push(constant);
        }
      } else if (node instanceof LabelNode) {
        const scope = node.parent instanceof ProcedureDeclaration || node.parent instanceof BranchClause ? node.parent : undefined;
        const first = p.labels.get(node.name.text);
        if (first !== undefined) {
          b.report(Codes.duplicateDeclaration, node.name, `The label '${node.name.text}' is already defined in this procedure (CharacterScript.md §12.2).`,
            [first.node.name.span]);
        } else {
          p.labels.set(node.name.text, { name: node.name.text, node, scope });
        }
      }
    }
  }
  for (const { variable, declaration } of declared) {
    b.currentStatement = declaration.parent;
    variable.type = b.declaredType(declaration.name, declaration.typeName, declaration.bounds);
    if (variable.kind === 'static') {
      variable.slot = b.staticVariables.length;
      b.staticVariables.push(variable);
      p.statics.push(variable);
    } else {
      variable.slot = p.frameSlots.length;
      p.frameSlots.push(variable);
    }
    b.locals.push(variable);
  }
  b.currentStatement = undefined;
}

// ───────────────────────────── statement lists ─────────────────────────────

function bindStatement(b: Binder, node: ScriptNode): BoundStatement | undefined {
  b.currentStatement = node;
  if (node instanceof DimStatement || node instanceof StaticStatement || node instanceof InvalidStatement) return undefined;
  if (node instanceof ConstStatement) {
    for (const d of node.constants) {
      const constant = b.proc!.scope.get(d.name.text);
      if (constant instanceof ConstantSymbol && constant.declaration === d) b.evaluateConstant(constant);
    }
    return undefined;
  }
  if (node instanceof AssignmentStatement) return bindAssignment(b, node);
  if (node instanceof SetStatement) return bindSet(b, node);
  if (node instanceof CallStatement) return bindCallStatement(b, node);
  if (node instanceof ExitStatement) return bindExit(b, node);
  if (node instanceof OnErrorStatement) return new BoundOnError(node, node.mode, node.mode === 'GoTo' && node.label !== undefined ? resolveLabel(b, node.label) : undefined);
  if (node instanceof ResumeStatement) return new BoundResume(node, node.label !== undefined ? resolveLabel(b, node.label) : undefined);
  if (node instanceof RaiseEventStatement) return bindRaiseEvent(b, node);
  if (node instanceof SleepStatement) return new BoundSleep(node, b.longValue(node.duration, 'a Sleep duration'));
  if (node instanceof WaitForStatement) return bindWaitFor(b, node);
  if (node instanceof UnloadStatement) return bindUnload(b, node);
  if (node instanceof DoEventsStatement) {
    for (const e of b.sinks()) e.doEvents.push(node);
    return new BoundDoEvents(node);
  }
  if (node instanceof EndStatement) {
    for (const e of b.sinks()) e.ends.push(node);
    return new BoundEnd(node);
  }
  if (node instanceof SingleLineIfStatement) {
    const condition = b.condition(node.condition);
    const then = b.bindBody(node.thenStatements, node);
    const elseBlock = node.elseStatements !== undefined ? b.bindBody(node.elseStatements, node) : undefined;
    return new BoundIf(node, [new BoundConditional(node, condition, then)], elseBlock);
  }
  if (node instanceof IfBlock) return bindIf(b, node);
  if (node instanceof SelectBlock) return bindSelect(b, node);
  if (node instanceof ForBlock) return bindFor(b, node);
  if (node instanceof DoBlock) return bindDo(b, node);
  if (node instanceof WhileBlock) {
    const condition = new BoundLoopCondition(false, b.condition(node.condition));
    b.contexts.push(new Context('while', node));
    const body = b.bindBody(node.body, node);
    b.contexts.pop();
    return new BoundDo(node, condition, undefined, body);
  }
  if (node instanceof WithBlock) return bindWith(b, node);
  if (node instanceof ParallelBlock) return bindParallel(b, node);
  if (node instanceof ReDimStatement) return bindReDim(b, node);
  if (node instanceof EraseStatement) return bindErase(b, node);
  b.report(Codes.unexpectedToken, node, 'This declaration is not allowed inside a procedure.');
  return undefined;
}

// ───────────────────────────── assignment ─────────────────────────────

function bindTarget(b: Binder, syntax: ScriptExpression): Target | undefined {
  if (syntax instanceof NameExpression) {
    const symbol = b.lookup(syntax.identifier);
    b.note(syntax.name, symbol);
    if (symbol === undefined) b.noteBuiltin(syntax.name, syntax.identifier);
    if (symbol instanceof VariableSymbol) {
      symbol.referenced = true;
      return { reference: new BoundVariableReference(syntax, symbol), object: undefined, property: undefined };
    }
    if (symbol instanceof ProcedureSymbol && symbol === b.proc && symbol.result !== undefined) {
      return { reference: new BoundVariableReference(syntax, symbol.result), object: undefined, property: undefined };
    }
    if (symbol instanceof ConstantSymbol) {
      b.report(Codes.readOnly, syntax, `'${symbol.name}' is a constant and cannot be assigned (CharacterScript.md §5.1).`);
      return undefined;
    }
    if (symbol instanceof ProcedureSymbol) {
      b.report(Codes.typeMismatch, syntax, symbol.isFunction
        ? `The return value of '${symbol.name}' can only be assigned inside '${symbol.name}' (CharacterScript.md §7.3).`
        : `'${symbol.name}' is a Sub, not a variable.`);
      return undefined;
    }
    if (symbol === undefined) {
      if (Binder.isBuiltinName(trimDollars(syntax.identifier))) {
        b.report(Codes.readOnly, syntax, `'${syntax.identifier}' is built in and cannot be assigned (CharacterScript.md §11).`);
        return undefined;
      }
      b.report(Codes.unknownName, syntax, `'${syntax.identifier}' is not declared; declare it with Dim (CharacterScript.md §5.1).`);
      return undefined;
    }
    b.report(Codes.typeMismatch, syntax, `'${symbol.name}' is not a variable.`);
    return undefined;
  }
  if (syntax instanceof MemberAccessExpression) {
    if (isErr(syntax.target)) {
      b.report(Codes.readOnly, syntax, 'The members of Err are read-only; use Err.Raise and Err.Clear (CharacterScript.md §12.2).');
      return undefined;
    }
    const target = b.memberTarget(syntax);
    if (target === undefined) return undefined;
    const type = target.type;
    if (type instanceof RecordType) {
      const r = b.bindMemberAccess(syntax, target, undefined, false, syntax);
      if (r instanceof BoundReference) return { reference: r, object: undefined, property: undefined };
      return undefined;
    }
    if (type instanceof ObjectType) {
      const member = MemberCatalog.find(type, syntax.member.text);
      b.note(syntax.member, member);
      if (member === undefined) {
        if (type.kind === 'host' && type.interface === undefined) {
          b.uncheckedMember(syntax, type);
          return { reference: undefined, object: target, property: undefined };
        }
        b.report(Codes.unknownMember, syntax.member, `'${type.name}' has no member '${syntax.member.text}' (CharacterScript.md §8.3, §10.2).`);
        return undefined;
      }
      if (member.kind !== 'property') {
        b.report(Codes.typeMismatch, syntax.member, `'${member.name}' is a method, not a property.`);
        return undefined;
      }
      if (!member.isWritable) {
        b.report(Codes.readOnly, syntax.member, `The property '${member.name}' is read-only (CharacterScript.md §8.3, §10.2).`);
        return undefined;
      }
      return { reference: undefined, object: target, property: member };
    }
    if (!type.isLenient) b.report(Codes.typeMismatch, syntax.member, `A value of type ${type.name} has no members.`);
    return undefined;
  }
  const bound = b.bindExpression(syntax);
  if (bound instanceof BoundReference && assignable(bound, syntax)) return { reference: bound, object: undefined, property: undefined };
  if (!bound.type.isLenient) {
    b.report(Codes.typeMismatch, syntax, 'Only variables, array elements, record fields and writable properties can be assigned (CharacterScript.md §7.1).');
  }
  return undefined;
}

function innermostWith(b: Binder): BoundWith | undefined {
  for (let i = b.contexts.length - 1; i >= 0; i--) if (b.contexts[i].kind === 'with') return b.contexts[i].with;
  return undefined;
}

/** `.NET string.Trim()` for the ASCII whitespace that occurs in source text (spaces, tabs, line ends). */
function trimAsciiWhitespace(s: string): string {
  return s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
}

function bindAssignment(b: Binder, a: AssignmentStatement): BoundStatement | undefined {
  const target = bindTarget(b, a.target);
  if (target === undefined) {
    b.bindExpression(a.value);
    return undefined;
  }
  if (target.property !== undefined) {
    const value = b.convertAssignment(b.bindValue(a.value), target.property.valueType!, a.value, `the property ${target.property.name}`);
    b.recordLease(target.object!, a);
    return new BoundPropertyAssignment(a, target.object!, target.property, value);
  }
  const reference = target.reference;
  if (reference === undefined) {
    b.bindExpression(a.value);
    return undefined;
  }
  checkLoopVariable(b, reference, a.target);
  b.recordWrite(reference, a);
  const type = reference.type;
  if (type instanceof ObjectType) {
    b.bindExpression(a.value);
    b.report(Codes.setRequired, a,
      'Object references are assigned with Set: write Set ' + trimAsciiWhitespace(a.target.toFullString()) + ' = … (CharacterScript.md §7.1).');
    return undefined;
  }
  if (type instanceof ArrayType) {
    const value = b.bindExpression(a.value);
    if (type.isFixed === true) {
      b.report(Codes.arrayFixed, a.target, 'A fixed-size array cannot be assigned; only dynamic arrays receive copies (CharacterScript.md §5.2).');
      return undefined;
    }
    if (value.type.isLenient) return undefined;
    const source = value.type;
    if (!(value instanceof BoundReference) || !(source instanceof ArrayType) || !TypeFacts.sameType(source.element, type.element)) {
      b.report(Codes.typeMismatch, a.value, `An array of ${type.element.name} can only receive an array with the same element type (CharacterScript.md §5.2).`);
      return undefined;
    }
    return new BoundAssignment(a, reference, value);
  }
  const value = b.convertAssignment(b.bindValue(a.value), type, a.value, 'the target');
  return new BoundAssignment(a, reference, value);
}

function bindSet(b: Binder, s: SetStatement): BoundStatement | undefined {
  const target = bindTarget(b, s.target);
  if (target === undefined) {
    b.bindExpression(s.value);
    return undefined;
  }
  const reference = target.reference;
  if (target.property !== undefined || reference === undefined) {
    b.bindExpression(s.value);
    if (target.property !== undefined) b.report(Codes.setNotAllowed, s, 'Properties have scalar types: assign them without Set (CharacterScript.md §7.1).');
    return undefined;
  }
  checkLoopVariable(b, reference, s.target);
  b.recordWrite(reference, s);
  const objectType = reference.type;
  if (!(objectType instanceof ObjectType)) {
    b.bindExpression(s.value);
    if (!objectType.isLenient) {
      b.report(Codes.setNotAllowed, s, `Set assigns object references; a ${objectType.name} is assigned without Set (CharacterScript.md §7.1).`);
    }
    return undefined;
  }
  const invocation = hostObjectCall(s.value);
  const value = invocation !== undefined ? b.bindHostObject(invocation, objectType) : b.requireValue(b.bindExpression(s.value), s.value);
  if (!value.type.isLenient) {
    const t = value.type;
    const compatible = t instanceof NothingType || (t instanceof ObjectType && t.sameAs(objectType));
    if (!compatible) {
      b.report(Codes.typeMismatch, s.value, `A ${t.name} cannot be assigned to a ${objectType.name} reference (CharacterScript.md §6.2).`);
      return undefined;
    }
  }
  const root = reference.root;
  if (root !== undefined) b.recordSource(root, value);
  return new BoundSet(s, reference, value);
}

function hostObjectCall(e: ScriptExpression): InvocationExpression | undefined {
  if (!(e instanceof InvocationExpression)) return undefined;
  const n = e.target;
  if (!(n instanceof NameExpression) || n.name.kind !== K.identifier || !ASCII.equalsIgnoringCase(n.identifier, 'HostObject')) return undefined;
  return e;
}

/** A direct assignment of the active `For` variable (§7.2 `loop-variable-assigned`). */
function checkLoopVariable(b: Binder, reference: BoundReference, at: ScriptNode): void {
  if (!(reference instanceof BoundVariableReference)) return;
  const v = reference.variable;
  if (b.contexts.some((c) => c.kind === 'for' && c.forVariable === v)) {
    b.report(Codes.loopVariableAssigned, at, `'${v.name}' is the variable of an enclosing For loop and cannot be assigned in its body (CharacterScript.md §7.2).`);
  }
}

// ───────────────────────────── calls ─────────────────────────────

function bindCallStatement(b: Binder, c: CallStatement): BoundStatement | undefined {
  const call = b.bindCall(c.callee, c.arguments, c, true);
  return call instanceof BoundMemberCall || call instanceof BoundProcedureCall || call instanceof BoundIntrinsicCall || call instanceof BoundBuiltinCall
    ? new BoundCallStatement(c, call) : undefined;
}

// ───────────────────────────── control flow ─────────────────────────────

function bindIf(b: Binder, i: IfBlock): BoundStatement {
  const clauses = [new BoundConditional(i, b.condition(i.condition), b.bindBody(i.body, i))];
  for (const e of i.elseIfs) {
    b.currentStatement = e;
    clauses.push(new BoundConditional(e, b.condition(e.condition), b.bindBody(e.body, e)));
  }
  let elseBlock: BoundBlock | undefined;
  if (i.elseClause !== undefined) {
    b.currentStatement = i.elseClause;
    elseBlock = b.bindBody(i.elseClause.body, i.elseClause);
  }
  const result = new BoundIf(i, clauses, elseBlock);
  for (const e of i.elseIfs) registerClause(b, e, result);
  if (i.elseClause !== undefined) registerClause(b, i.elseClause, result);
  return result;
}

/** Clauses have statement ids (§16.1); they map to the block statement they belong to. */
function registerClause(b: Binder, clause: ScriptNode, owner: BoundStatement): void {
  if (clause.statementId >= 0) b.statementsById.set(clause.statementId, owner);
}

function bindSelect(b: Binder, s: SelectBlock): BoundStatement | undefined {
  const selector = b.bindValue(s.selector);
  let comparison: ScalarType | undefined;
  const t = selector.type;
  if (t instanceof ScalarType) comparison = t.isNumeric ? ScalarType.double : t;
  if (comparison === undefined && !t.isLenient) {
    b.report(Codes.typeMismatch, s.selector, `Select Case compares numbers, Strings or Booleans, not ${t.name} (CharacterScript.md §7.2).`);
  }
  const converted = comparison !== undefined ? b.convert(selector, comparison, s.selector) : selector;
  const cases: BoundCase[] = [];
  for (const clause of s.cases) {
    b.currentStatement = clause;
    const items: BoundCaseItem[] = [];
    for (const item of clause.items) {
      if (item instanceof CaseValueItem) items.push(new BoundCaseItem('value', caseOperand(b, item.value, comparison, false)));
      else if (item instanceof CaseRangeItem) {
        items.push(new BoundCaseItem('range', caseOperand(b, item.lower, comparison, true), caseOperand(b, item.upper, comparison, true)));
      } else if (item instanceof CaseIsItem) {
        const op = comparisonOperator(item.operatorToken.kind);
        items.push(new BoundCaseItem('is', caseOperand(b, item.value, comparison, !(op === 'equal' || op === 'notEqual')), undefined, op));
      }
    }
    cases.push(new BoundCase(clause, items, b.bindBody(clause.body, clause)));
  }
  let elseCase: BoundCase | undefined;
  if (s.elseClause !== undefined) {
    b.currentStatement = s.elseClause;
    elseCase = new BoundCase(s.elseClause, [], b.bindBody(s.elseClause.body, s.elseClause));
  }
  b.currentStatement = s;
  if (comparison === undefined) return undefined;
  const result = new BoundSelect(s, converted, comparison, cases, elseCase);
  for (const c of s.cases) registerClause(b, c, result);
  if (s.elseClause !== undefined) registerClause(b, s.elseClause, result);
  return result;
}

/** A `Case` value: compared with the selector "as for =" (§7.2); Booleans have no order. */
function caseOperand(b: Binder, expression: ScriptExpression, comparison: ScalarType | undefined, ordered: boolean): BoundExpression {
  const value = b.bindValue(expression);
  if (comparison === undefined || value.type.isLenient) return value;
  const compatible = comparison === ScalarType.double ? value.type.isNumeric : value.type.is(comparison.scalar);
  if (!compatible) {
    b.report(Codes.typeMismatch, expression, `A ${value.type.name} cannot be compared with the Select Case value (CharacterScript.md §6.5, §7.2).`);
    return new BoundError(expression);
  }
  if (ordered && comparison === ScalarType.boolean) {
    b.report(Codes.typeMismatch, expression, 'Booleans compare with = and <> only (CharacterScript.md §6.5).');
    return new BoundError(expression);
  }
  return b.convert(value, comparison, expression);
}

function describe(v: VariableSymbol): string {
  switch (v.kind) {
    case 'module': return 'a module variable';
    case 'static': return 'a Static variable';
    case 'parameter': return 'a ByRef parameter';
    case 'functionResult': return 'a function result';
    case 'local': return 'a local variable';
  }
}

function bindFor(b: Binder, f: ForBlock): BoundStatement | undefined {
  let variable: BoundVariableReference | undefined;
  const symbol = b.lookup(f.variable.text);
  b.note(f.variable, symbol);
  if (symbol instanceof VariableSymbol) {
    symbol.referenced = true;
    if (!(symbol.kind === 'local' || (symbol.kind === 'parameter' && symbol.passing === 'byVal'))) {
      b.report(Codes.typeMismatch, f.variable, `The variable of a For loop is a local variable of the procedure, not ${describe(symbol)} (CharacterScript.md §7.2).`);
    } else if (!symbol.type.isLenient && !symbol.type.isNumeric) {
      b.report(Codes.typeMismatch, f.variable, `The variable of a For loop has a numeric type, not ${symbol.type.name} (CharacterScript.md §7.2).`);
    } else {
      variable = new BoundVariableReference(f, symbol);
    }
    if (b.contexts.some((c) => c.kind === 'for' && c.forVariable === symbol)) {
      b.report(Codes.loopVariableAssigned, f.variable, `'${symbol.name}' is already the variable of an enclosing For loop (CharacterScript.md §7.2).`);
    }
  } else if (symbol === undefined) {
    b.report(Codes.unknownName, f.variable, `'${f.variable.text}' is not declared; declare the loop variable with Dim (CharacterScript.md §5.1).`);
  } else {
    b.report(Codes.typeMismatch, f.variable, `'${f.variable.text}' is not a variable.`);
  }
  const type: BoundType = variable?.type ?? ErrorType.instance;
  const start = b.convertAssignment(b.bindValue(f.start), type, f.start, 'the loop variable');
  const limit = b.convertAssignment(b.bindValue(f.end), type, f.end, 'the loop variable');
  let step: BoundExpression;
  if (f.step !== undefined) {
    step = b.convertAssignment(b.bindValue(f.step), type, f.step, 'the loop variable');
  } else if (type instanceof ScalarType && type.isNumeric) {
    let one: ScriptValue | undefined;
    try {
      one = ScriptConversions.toNumeric(ScriptValue.integer(1), type.scalar);
    } catch {
      one = undefined;
    }
    step = one !== undefined ? literal(f, one) : new BoundError(f);
  } else {
    step = new BoundError(f);
  }
  if (variable !== undefined) b.recordWrite(variable, f);
  const context = new Context('for', f);
  context.forVariable = variable?.variable;
  b.contexts.push(context);
  const body = b.bindBody(f.body, f);
  b.contexts.pop();
  b.currentStatement = f;
  if (variable === undefined) return undefined;
  b.forChecks.push({ variable: variable.variable, context });
  return new BoundFor(f, variable, start, limit, step, body);
}

function bindDo(b: Binder, d: DoBlock): BoundStatement {
  const pre = d.doCondition !== undefined ? new BoundLoopCondition(d.doCondition.isUntil, b.condition(d.doCondition.condition)) : undefined;
  const post = d.loopCondition !== undefined ? new BoundLoopCondition(d.loopCondition.isUntil, b.condition(d.loopCondition.condition)) : undefined;
  b.contexts.push(new Context('do', d));
  const body = b.bindBody(d.body, d);
  b.contexts.pop();
  return new BoundDo(d, pre, post, body);
}

function bindExit(b: Binder, e: ExitStatement): BoundStatement | undefined {
  const t = e.target.kind;
  const kind: ExitKind = t === K.sub ? 'sub' : t === K.function ? 'function' : t === K.do ? 'do' : 'for';
  let problem: string | undefined;
  if (kind === 'sub' || kind === 'function') {
    if ((kind === 'function') !== b.proc!.isFunction) {
      problem = kind === 'function' ? 'Exit Function is only valid in a Function' : 'Exit Sub is only valid in a Sub';
    } else if (b.contexts.some((c) => c.kind === 'branch')) {
      problem = `Exit ${e.target.text} cannot leave a Branch of a Parallel block (CharacterScript.md §9.4)`;
    }
  } else {
    const wanted = kind === 'do' ? 'do' : 'for';
    problem = `Exit ${e.target.text} is only valid inside a ${kind === 'do' ? 'Do … Loop' : 'For … Next'} loop`;
    for (let i = b.contexts.length - 1; i >= 0; i--) {
      const c = b.contexts[i];
      if (c.kind === wanted) {
        problem = undefined;
        break;
      }
      if (c.kind === 'branch') {
        problem = `Exit ${e.target.text} cannot leave a Branch of a Parallel block (CharacterScript.md §9.4)`;
        break;
      }
    }
  }
  if (problem !== undefined) {
    b.report(Codes.invalidExit, e, problem + ' (CharacterScript.md §7.2).');
    return undefined;
  }
  return new BoundExit(e, kind);
}

/**
 * A label of `On Error GoTo` or `Resume` (§12.2): defined in the same procedure, in the same scope (the procedure body, or the body of
 * the innermost enclosing `Branch`, which has its own error handling, §9.4).
 */
function resolveLabel(b: Binder, label: ScriptToken): BoundLabel | undefined {
  const p = b.proc!;
  let scopeBlock = p.body!;
  let scopeNode: ScriptNode = p.declaration;
  for (let i = b.contexts.length - 1; i >= 0; i--) {
    const c = b.contexts[i];
    if (c.kind === 'branch') {
      scopeBlock = c.body!;
      scopeNode = c.node;
      break;
    }
  }
  const info = p.labels.get(label.text);
  b.note(label, info);
  if (info === undefined) {
    b.report(Codes.unknownLabel, label, `There is no label '${label.text}' in this procedure (CharacterScript.md §12.2).`);
    return undefined;
  }
  if (info.scope !== scopeNode) {
    b.report(Codes.unknownLabel, label, info.scope === undefined
      ? `The label '${label.text}' is inside a block; error-handler labels stand at the top level of the procedure or of a Branch (CharacterScript.md §12.2).`
      : `The label '${label.text}' belongs to another part of the procedure (a Parallel Branch has its own labels and error handling, CharacterScript.md §9.4, §12.2).`,
    [info.node.span]);
    return undefined;
  }
  return new BoundLabel(info.name, scopeBlock);
}

function bindWith(b: Binder, w: WithBlock): BoundStatement | undefined {
  const target = b.requireValue(b.bindExpression(w.expression), w.expression);
  let valid = target.type.isLenient;
  if (target.type instanceof ObjectType) valid = true;
  else if (target.type instanceof RecordType) {
    if (target instanceof BoundReference && assignable(target, w.expression)) valid = true;
    else b.report(Codes.typeMismatch, w.expression, 'With needs a record variable, element or field (assign the value to a variable first) (CharacterScript.md §7.2).');
  } else if (!target.type.isLenient) {
    b.report(Codes.typeMismatch, w.expression, `With applies to an object or a record, not ${target.type.name} (CharacterScript.md §7.2).`);
  }
  const with_ = new BoundWith(w, b.withSlots, valid ? target : new BoundError(w.expression));
  b.withSlots++;
  const context = new Context('with', w);
  context.with = with_;
  b.contexts.push(context);
  b.bindList(w.body, with_.body, w);
  b.contexts.pop();
  return valid ? with_ : undefined;
}

function bindParallel(b: Binder, p: ParallelBlock): BoundStatement {
  if (p.branches.length > b.limits.maxBranches) {
    b.report(Codes.limitExceeded, p.branches[b.limits.maxBranches], `A Parallel block has at most ${b.limits.maxBranches} branches (CharacterScript.md §9.4, §17).`);
  }
  const branches: BoundBranch[] = [];
  const effects: Effects[] = [];
  for (const branch of p.branches) {
    b.currentStatement = branch;
    const body = new BoundBlock();
    const e = new Effects();
    const context = new Context('branch', branch);
    context.effects = e;
    context.body = body;
    b.contexts.push(context);
    b.bindList(branch.body, body, branch);
    b.contexts.pop();
    branches.push(new BoundBranch(branch, body));
    effects.push(e);
  }
  b.currentStatement = p;
  const result = new BoundParallel(p, p.isAny, branches);
  for (const branch of p.branches) registerClause(b, branch, result);
  b.parallels.push({ block: result, branches: effects });
  return result;
}

// ───────────────────────────── arrays ─────────────────────────────

function bindReDim(b: Binder, r: ReDimStatement): BoundStatement | undefined {
  const items: BoundReDimItem[] = [];
  for (const item of r.items) {
    const target = b.bindExpression(item.target);
    // more than 8 dimensions is run-time error 9 (CharacterScript.md §5.2)
    const bounds: BoundReDimBound[] = [];
    for (const bound of item.bounds) {
      const lower = bound.lower !== undefined ? b.longValue(bound.lower, 'an array bound') : undefined;
      bounds.push({ lower, upper: b.longValue(bound.upper, 'an array bound') });
    }
    if (target.type.isLenient) continue;
    const array = target.type;
    if (!(target instanceof BoundReference) || !(array instanceof ArrayType) || !isAssignable(target)) {
      b.report(Codes.typeMismatch, item.target, 'ReDim needs a dynamic array declared with Dim a() As T (CharacterScript.md §5.2, §15.5).');
      continue;
    }
    if (array.isFixed === true) {
      b.report(Codes.redimFixed, item.target, 'A fixed-size array cannot be redimensioned; declare it as a dynamic array with Dim a() As T (CharacterScript.md §5.2).');
      continue;
    }
    const typeName = item.typeName;
    if (typeName !== undefined) {
      const declared = b.resolveType(typeName, typeName);
      if (!declared.isLenient && !TypeFacts.sameType(declared, array.element)) {
        b.report(Codes.typeMismatch, typeName, `The array was declared with the element type ${array.element.name} (CharacterScript.md §5.2).`);
      }
    }
    b.recordWrite(target, r);
    items.push(new BoundReDimItem(target, bounds));
  }
  return items.length === r.items.length ? new BoundReDim(r, r.preserve, items) : undefined;
}

function bindErase(b: Binder, e: EraseStatement): BoundStatement | undefined {
  const targets: BoundReference[] = [];
  for (const t of e.targets) {
    const target = b.bindExpression(t);
    if (target.type.isLenient) continue;
    if (target instanceof BoundReference && target.type instanceof ArrayType && assignable(target, t)) {
      b.recordWrite(target, e);
      targets.push(target);
    } else {
      b.report(Codes.typeMismatch, t, 'Erase needs an array (CharacterScript.md §5.2).');
    }
  }
  return targets.length === e.targets.length ? new BoundErase(e, targets) : undefined;
}

// ───────────────────────────── events and objects ─────────────────────────────

function bindRaiseEvent(b: Binder, r: RaiseEventStatement): BoundStatement | undefined {
  const symbol = b.lookup(r.name.text);
  b.note(r.name, symbol);
  if (!(symbol instanceof EventSymbol)) {
    for (const a of r.arguments) b.bindExpression(a.value);
    if (symbol === undefined) {
      b.report(Codes.unknownName, r.name, `There is no event '${r.name.text}'; declare it with Event at module level (CharacterScript.md §9.5).`);
    } else {
      b.report(Codes.typeMismatch, r.name, `'${r.name.text}' is not an event.`);
    }
    return undefined;
  }
  const parameters = symbol.parameters.map((x) => new MemberParameter(x.name, x.type, false));
  const order: number[] = [];
  const args = b.bindValueArguments(parameters, r.arguments, r, `the event ${symbol.name}`, order);
  if (args === undefined) return undefined;
  return new BoundRaiseEvent(r, symbol, args.map((x) => x!));
}

function bindWaitFor(b: Binder, w: WaitForStatement): BoundStatement | undefined {
  const symbol = b.lookup(w.source.text);
  b.note(w.source, symbol);
  if (!(symbol instanceof VariableSymbol) || symbol.kind !== 'module' || !symbol.isWithEvents) {
    if (symbol === undefined) b.report(Codes.unknownName, w.source, `'${w.source.text}' is not declared (CharacterScript.md §9.5).`);
    else b.report(Codes.typeMismatch, w.source, `Wait For needs a module variable declared with Dim WithEvents; '${w.source.text}' is not one (CharacterScript.md §9.5).`);
    return undefined;
  }
  const source = symbol;
  source.referenced = true;
  const type = source.type;
  if (!(type instanceof ObjectType)) return undefined;
  const captures: BoundVariableReference[] = [];
  const captureTypes: BoundType[] = [];
  for (const c of w.captures) {
    const cs = b.lookup(c.text);
    b.note(c, cs);
    if (cs instanceof VariableSymbol) {
      cs.referenced = true;
      const reference = new BoundVariableReference(w, cs);
      captures.push(reference);
      captureTypes.push(cs.type);
      checkLoopVariable(b, reference, w);
      b.recordWrite(reference, w);
    } else if (cs === undefined) {
      b.report(Codes.unknownName, c, `'${c.text}' is not declared (CharacterScript.md §9.5).`);
    } else {
      b.report(Codes.typeMismatch, c, `'${c.text}' is not a variable; Wait For captures arguments into variables (CharacterScript.md §9.5).`);
    }
  }
  if (captures.length !== w.captures.length) return undefined;
  let eventName = w.eventName.text;
  b.note(w.eventName, new SemanticEventReference(type.name, eventName));
  let parameterTypes: readonly ScalarType[];
  const known = MemberCatalog.events(type);
  if (known !== undefined) {
    const match = known.find((e) => ASCII.equalsIgnoringCase(e.name, eventName));
    if (match === undefined) {
      b.report(Codes.unknownMember, w.eventName, `'${type.name}' has no event '${eventName}' (CharacterScript.md §8.3, §10.2).`);
      return undefined;
    }
    eventName = match.name;
    parameterTypes = match.parameters;
  } else {
    b.uncheckedMembers = true;
    b.warn(Codes.uncheckedMember, w.eventName, `The interface '${type.name}' is not described: the event '${eventName}' is not checked (CharacterScript.md §10.2).`);
    parameterTypes = captureTypes.map((t) => (t instanceof ScalarType ? t : ScalarType.long));
  }
  let valid = true;
  if (captures.length > parameterTypes.length) {
    b.report(Codes.tooManyArguments, w.captures[parameterTypes.length],
      `The event ${source.name}.${eventName} has ${parameterTypes.length} argument(s) (CharacterScript.md §9.5).`);
    valid = false;
  } else if (captures.length > 0 && captures.length < parameterTypes.length) {
    b.report(Codes.missingArgument, w, `Capture all ${parameterTypes.length} arguments of ${source.name}.${eventName}, or none (CharacterScript.md §9.5).`);
    valid = false;
  }
  for (let i = 0; i < Math.min(captures.length, parameterTypes.length); i++) {
    if (captureTypes[i].isLenient || TypeFacts.sameType(captureTypes[i], parameterTypes[i])) continue;
    b.report(Codes.typeMismatch, w.captures[i], `The capture variable must have exactly the event's parameter type ${parameterTypes[i].name} (CharacterScript.md §9.5).`);
    valid = false;
  }
  const kind = b.intern(source, eventName, parameterTypes);
  b.observed.add(kind);
  b.waits.push({ kind, at: w });
  for (const e of b.sinks()) e.waits.add(kind);
  return valid ? new BoundWaitFor(w, kind, captures) : undefined;
}

function bindUnload(b: Binder, u: UnloadStatement): BoundStatement | undefined {
  const target = b.requireValue(b.bindExpression(u.target), u.target);
  if (target.type.isLenient) return undefined;
  const o = target.type;
  if (!(o instanceof ObjectType) || o.kind !== 'character') {
    b.report(Codes.typeMismatch, u.target, `Unload applies to characters, not ${target.type.name} (CharacterScript.md §8.2).`);
    return undefined;
  }
  return new BoundUnload(u, target);
}

/** Installs this part's methods on the binder class (called once by the binder entry point). @internal */
export function installBinderStatements(binder: typeof Binder): void {
  binder.prototype.bindProcedure = function (this: Binder, p: ProcedureSymbol): void {
    this.proc = p;
    const d = p.declaration;
    this.currentStatement = d;
    declareLocals(this, p);
    this.preEvaluateDeepConstants(p.constants, p);
    this.proc = p;
    this.currentStatement = d;
    const effects = new Effects();
    this.procEffects = effects;
    this.procedureEffects.set(p, effects);
    this.withSlots = 0;
    const body = new BoundBlock();
    p.body = body;
    this.bindList(d.body, body, d);
    p.withSlots = this.withSlots;
    let cells = 0;
    for (const v of p.frameSlots) if (!v.isReference) cells = saturatingAdd(cells, v.type.cells);
    p.frameCells = cells;
    this.proc = undefined;
    this.currentStatement = undefined;
  };

  /**
   * Binds a statement list. Labels are bound only in the list of their scope (a procedure or `Branch` body); statements after `Exit`,
   * `End` or `Resume` up to the next label are `unreachable-code`.
   */
  binder.prototype.bindList = function (this: Binder, nodes: readonly ScriptNode[], block: BoundBlock, owner: ScriptNode): void {
    let unreachable = false;
    let warned = false;
    for (const node of nodes) {
      if (node instanceof LabelNode) {
        const info = this.proc!.labels.get(node.name.text);
        if (info !== undefined && info.node === node && info.scope === owner) block.labels.set(caseKey(node.name.text), block.statements.length);
        unreachable = false;
        continue;
      }
      const bound = bindStatement(this, node);
      if (bound === undefined) continue;
      if (unreachable && !warned) {
        this.currentStatement = node;
        this.warn(Codes.unreachableCode, node, 'This statement can never run: it follows Exit, End or Resume without a label in between.');
        warned = true;
      }
      block.statements.push(bound);
      if (bound.id >= 0) this.statementsById.set(bound.id, bound);
      if (bound instanceof BoundExit || bound instanceof BoundEnd || bound instanceof BoundResume) unreachable = true;
    }
  };

  binder.prototype.bindBody = function (this: Binder, nodes: readonly ScriptNode[], owner: ScriptNode): BoundBlock {
    const block = new BoundBlock();
    this.bindList(nodes, block, owner);
    return block;
  };

  /** A condition (§6.5: Boolean only). */
  binder.prototype.condition = function (this: Binder, expression: ScriptExpression): BoundExpression {
    const value = this.bindValue(expression);
    if (value.type.isLenient || value.type.is(ScalarType.boolean.scalar)) return value;
    this.report(Codes.typeMismatch, expression,
      `A condition must be Boolean, not ${value.type.name}; compare explicitly, for example x <> 0 (CharacterScript.md §6.5).`);
    return new BoundError(expression);
  };

  /** A value converted to Long as for assignment (§6.2: indexes, bounds, durations, Long member arguments). */
  binder.prototype.longValue = function (this: Binder, expression: ScriptExpression, what: string): BoundExpression {
    const value = this.bindValue(expression);
    if (value.type.isLenient) return value;
    if (!value.type.isNumeric) {
      this.report(Codes.typeMismatch, expression, `${capitalize(what)} is a number, not ${value.type.name} (CharacterScript.md §6.2).`);
      return new BoundError(expression);
    }
    return this.convert(value, ScalarType.long, expression);
  };

  /** The object or record before `.Member` (or the `With` holder). */
  binder.prototype.memberTarget = function (this: Binder, m: MemberAccessExpression): BoundExpression | undefined {
    const targetSyntax = m.target;
    if (targetSyntax === undefined) {
      const with_ = innermostWith(this);
      if (with_ !== undefined) return new BoundWithReference(m, with_, with_.target.type);
      this.report(Codes.withRequired, m, "A member without an object ('.Name') is only valid inside With … End With (CharacterScript.md §7.2, §15.5).");
      return undefined;
    }
    const target = this.bindExpression(targetSyntax);
    return this.requireValue(target, targetSyntax);
  };
}
