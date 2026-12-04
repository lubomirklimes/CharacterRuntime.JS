// Translated from CharacterRuntime.NET (MIT).

import { ScriptScalarType, ScriptValue } from '../values/script-value.js';
import { ScriptConversions, ScriptOperators, ScriptRuntimeError, type ScriptBinaryOperator } from '../values/value-contracts.js';
import { ScriptDiagnosticCodes as Codes } from '../syntax/script-diagnostic.js';
import {
  BinaryExpression, InvocationExpression, LiteralExpression, MemberAccessExpression, NameExpression, ParenthesizedExpression,
  UnaryExpression, type ArgumentNode, type ScriptExpression, type ScriptNode,
} from '../syntax/script-nodes.js';
import { ScriptTokenKind as K, type ScriptTokenKind } from '../syntax/script-token.js';
import { ASCII } from '../syntax/source-text.js';
import { Binder } from './binder.js';
import {
  BoundBinary, BoundConversion, BoundElementReference, BoundError, BoundFieldReference, BoundIs, BoundLiteral, BoundNothing,
  BoundPropertyRead, BoundReference, BoundUnary, BoundUnchecked, BoundVariableReference, BoundWithReference, type BoundExpression,
  type ConversionKind,
} from './bound-nodes.js';
import { ArrayType, NothingType, ObjectType, RecordType, ScalarType, UncheckedType, VoidType, type BoundType } from './bound-types.js';
import { MemberCatalog } from './members.js';
import { ConstantSymbol, ProcedureSymbol, VariableSymbol } from './symbols.js';

declare module './binder.js' {
  interface Binder {
    bindExpression(e: ScriptExpression): BoundExpression;
    bindValue(e: ScriptExpression): BoundExpression;
    requireValue(bound: BoundExpression, at: ScriptNode): BoundExpression;
    bindCall(callee: ScriptExpression, args: readonly ArgumentNode[], syntax: ScriptNode, statement: boolean): BoundExpression;
    bindArgumentsForErrors(args: readonly ArgumentNode[]): void;
    bindMemberAccess(m: MemberAccessExpression, target: BoundExpression, args: readonly ArgumentNode[] | undefined, statement: boolean,
      syntax: ScriptNode): BoundExpression;
    uncheckedMember(m: MemberAccessExpression, type: ObjectType): void;
    convert(e: BoundExpression, target: ScalarType, at: ScriptNode, kind?: ConversionKind, foldable?: boolean): BoundExpression;
    fold(at: ScriptNode, evaluate: () => ScriptValue, runtime: () => BoundExpression): BoundExpression;
    convertAssignment(value: BoundExpression, target: BoundType, at: ScriptNode, what: string): BoundExpression;
  }
}

// ───────────────────────────── helpers ─────────────────────────────

export function isErr(target: ScriptExpression | undefined): boolean {
  return target instanceof NameExpression && target.name.kind === K.identifier && ASCII.equalsIgnoringCase(target.identifier, 'Err');
}

/**
 * A designator that names storage (§7.4 "assignable arguments"): variables, elements, fields of assignable records and the reference
 * held by a record `With`; never a parenthesized expression.
 */
export function assignable(bound: BoundExpression, syntax: ScriptExpression): boolean {
  return !(syntax instanceof ParenthesizedExpression) && bound instanceof BoundReference && isAssignable(bound);
}

export function isAssignable(r: BoundReference): boolean {
  if (r instanceof BoundVariableReference) return true;
  if (r instanceof BoundElementReference) return isAssignable(r.array);
  if (r instanceof BoundFieldReference) return r.record instanceof BoundReference && isAssignable(r.record);
  if (r instanceof BoundWithReference) return r.with.isReference;
  return false;
}

/** A literal with its constant value. */
export function literal(at: ScriptNode, value: ScriptValue): BoundLiteral {
  const l = new BoundLiteral(at, value);
  l.constant = value;
  return l;
}

export function capitalize(s: string): string {
  if (s.length === 0) return s;
  return ASCII.upper(s.substring(0, 1)) + s.substring(1);
}

/** The binary comparison operator of a comparison token. */
export function comparisonOperator(kind: ScriptTokenKind): ScriptBinaryOperator {
  switch (kind) {
    case K.notEquals: return 'notEqual';
    case K.less: return 'less';
    case K.greater: return 'greater';
    case K.lessOrEqual: return 'lessOrEqual';
    case K.greaterOrEqual: return 'greaterOrEqual';
    default: return 'equal';
  }
}

/** The evaluation the value contract defines for each operator. */
export function evaluateBinary(op: ScriptBinaryOperator, left: ScriptValue, right: ScriptValue): ScriptValue {
  switch (op) {
    case 'add': case 'subtract': case 'multiply': case 'divide': case 'integerDivide': case 'modulo':
      return ScriptOperators.arithmetic(op, left, right);
    case 'power': return ScriptOperators.power(left, right);
    case 'concatenate': return ScriptOperators.concatenate(left, right);
    case 'equal': case 'notEqual': case 'less': case 'greater': case 'lessOrEqual': case 'greaterOrEqual':
      return ScriptOperators.compare(op, left, right);
    default: return ScriptOperators.logical(op, left, right);
  }
}

/** `+ - *` (§6.3): the higher rank, except Single with Long gives Double. */
export function arithmeticType(a: ScalarType, b: ScalarType): ScalarType {
  const S = ScriptScalarType;
  if ((a.scalar === S.single && b.scalar === S.long) || (a.scalar === S.long && b.scalar === S.single)) return ScalarType.double;
  return a.scalar >= b.scalar ? a : b;
}

/** `/` (§6.3): Single when one operand is Single and the other Byte, Integer or Single; otherwise Double. */
export function divisionType(a: ScalarType, b: ScalarType): ScalarType {
  const S = ScriptScalarType;
  const small = (t: ScalarType): boolean => t.scalar === S.byte || t.scalar === S.integer || t.scalar === S.single;
  return (a.scalar === S.single && small(b)) || (b.scalar === S.single && small(a)) ? ScalarType.single : ScalarType.double;
}

/** `\`, `Mod` and bitwise operators (§6.3, §6.5): Byte when both are Byte, Integer when both are Byte or Integer, otherwise Long. */
export function integerDivisionType(a: ScalarType, b: ScalarType): ScalarType {
  const S = ScriptScalarType;
  if (a.scalar === S.byte && b.scalar === S.byte) return ScalarType.byte;
  if (a.scalar <= S.integer && b.scalar <= S.integer) return ScalarType.integer;
  return ScalarType.long;
}

function hint(from: ScalarType, to: ScalarType): string {
  switch (to.scalar) {
    case ScriptScalarType.string: return 'CStr or &';
    case ScriptScalarType.boolean: return 'CBool or a comparison';
    default: return from.scalar === ScriptScalarType.string ? 'CLng, CDbl or Val' : 'CInt or CLng';
  }
}

// ───────────────────────────── entry points ─────────────────────────────

function bindLiteral(l: LiteralExpression): BoundExpression {
  switch (l.token.kind) {
    case K.stringLiteral: return literal(l, ScriptValue.string(l.token.stringValue ?? ''));
    case K.true: return literal(l, ScriptValue.boolean(true));
    case K.false: return literal(l, ScriptValue.boolean(false));
    case K.nothing: return new BoundNothing(l);
    default: return l.token.value !== undefined ? literal(l, l.token.value) : new BoundError(l);
  }
}

// ───────────────────────────── names ─────────────────────────────

function bindName(b: Binder, n: NameExpression): BoundExpression {
  if (n.name.kind !== K.identifier) {
    b.noteBuiltin(n.name, n.identifier);
    return b.bindBuiltin(n.identifier, [], n, false, false);
  }
  const symbol = b.lookup(n.identifier);
  b.note(n.name, symbol);
  if (symbol === undefined) b.noteBuiltin(n.name, n.identifier);
  if (symbol instanceof VariableSymbol) {
    symbol.referenced = true;
    return new BoundVariableReference(n, symbol);
  }
  if (symbol instanceof ConstantSymbol) {
    symbol.referenced = true;
    b.evaluateConstant(symbol);
    return symbol.value !== undefined ? literal(n, symbol.value) : new BoundError(n);
  }
  if (symbol instanceof ProcedureSymbol) {
    if (symbol === b.proc && symbol.result !== undefined) return new BoundVariableReference(n, symbol.result);
    return b.bindProcedureCall(symbol, [], n);
  }
  if (symbol === undefined) {
    if (Binder.isBuiltinName(n.identifier)) return b.bindBuiltin(n.identifier, [], n, false, false);
    b.report(Codes.unknownName, n, `'${n.identifier}' is not declared; declare it with Dim or Const (CharacterScript.md §5.1).`);
    return new BoundError(n);
  }
  b.report(Codes.typeMismatch, n, `'${symbol.name}' is not a value.`);
  return new BoundError(n);
}

/** `a(i, …)` (§5.2): positional Long indexes; for arrays of known rank the count must match (`index-count`). */
function index(b: Binder, array: BoundExpression, args: readonly ArgumentNode[], syntax: ScriptNode): BoundExpression {
  const type = array.type as ArrayType;
  let valid = true;
  for (const a of args) {
    if (a.name === undefined) continue;
    b.report(Codes.unknownArgument, a.name, 'Array indexes are positional (CharacterScript.md §5.2).');
    valid = false;
  }
  const rank = type.rank;
  if (b.invalidArrays.has(type)) valid = false;
  else if (rank !== undefined && rank !== args.length) {
    b.report(Codes.indexCount, syntax, `The array has ${rank} dimension(s); give ${rank} index(es) (CharacterScript.md §5.2).`);
    valid = false;
  } else if (args.length === 0 || args.length > 8) {
    b.report(Codes.indexCount, syntax, 'An array is indexed with 1 to 8 indexes (CharacterScript.md §5.2).');
    valid = false;
  }
  const indexes = args.map((a) => b.longValue(a.value, 'an array index'));
  if (!valid || !(array instanceof BoundReference)) return new BoundError(syntax);
  return new BoundElementReference(syntax, array, indexes);
}

// ───────────────────────────── conversions (§6.2) ─────────────────────────────

// ───────────────────────────── operators (§6.3–§6.6) ─────────────────────────────

function bindUnary(b: Binder, u: UnaryExpression): BoundExpression {
  const operand = b.bindValue(u.operand);
  if (operand.type.isLenient) return new BoundError(u);
  if (u.operatorToken.kind === K.minus) {
    const t = operand.type;
    if (!(t instanceof ScalarType) || !t.isNumeric) {
      b.report(Codes.typeMismatch, u, `Unary minus needs a number, not ${operand.type.name} (CharacterScript.md §6.3).`);
      return new BoundError(u);
    }
    const type = t.scalar === ScriptScalarType.byte ? ScalarType.integer : t;
    const converted = b.convert(operand, type, u.operand);
    const c = converted.constant;
    if (c !== undefined) return b.fold(u, () => ScriptOperators.negate(c), () => new BoundUnary(u, 'negate', converted));
    return converted.type.isLenient ? converted : new BoundUnary(u, 'negate', converted);
  }
  let value: BoundExpression;
  switch (operand.type.scalarOf) {
    case ScriptScalarType.boolean: case ScriptScalarType.byte: case ScriptScalarType.integer: case ScriptScalarType.long:
      value = operand;
      break;
    case ScriptScalarType.single: case ScriptScalarType.double:
      value = b.convert(operand, ScalarType.long, u.operand);
      break;
    default:
      b.report(Codes.typeMismatch, u, `Not needs a Boolean or a number, not ${operand.type.name} (CharacterScript.md §6.5).`);
      return new BoundError(u);
  }
  const v = value.constant;
  if (v !== undefined) return b.fold(u, () => ScriptOperators.not(v), () => new BoundUnary(u, 'not', value));
  return value.type.isLenient ? value : new BoundUnary(u, 'not', value);
}

function bindBinary(b: Binder, e: BinaryExpression): BoundExpression {
  const left = b.bindValue(e.left);
  const right = b.bindValue(e.right);
  if (left.type.isLenient || right.type.isLenient) return new BoundError(e);
  const kind = e.operatorToken.kind;
  if (kind === K.is) return bindIs(b, e, left, right);
  if (kind === K.ampersand) {
    if (!(left.type instanceof ScalarType) || !(right.type instanceof ScalarType)) return mismatch(b, e, left, right, '& joins scalar values');
    return makeBinary(b, e, 'concatenate', b.convert(left, ScalarType.string, e.left, 'explicit'),
      b.convert(right, ScalarType.string, e.right, 'explicit'), ScalarType.string);
  }
  const lt = left.type instanceof ScalarType ? left.type : undefined;
  const rt = right.type instanceof ScalarType ? right.type : undefined;
  const ln = lt?.isNumeric === true;
  const rn = rt?.isNumeric === true;
  const S = ScriptScalarType;
  switch (kind) {
    case K.plus: case K.minus: case K.asterisk: {
      const op: ScriptBinaryOperator = kind === K.plus ? 'add' : kind === K.minus ? 'subtract' : 'multiply';
      if (kind === K.plus && lt?.scalar === S.string && rt?.scalar === S.string) return makeBinary(b, e, 'concatenate', left, right, ScalarType.string);
      if (!ln || !rn) {
        return mismatch(b, e, left, right, kind === K.plus ? '+ adds two numbers or joins two Strings; use & to join other values' : 'arithmetic needs numbers');
      }
      const type = arithmeticType(lt!, rt!);
      return makeBinary(b, e, op, b.convert(left, type, e.left), b.convert(right, type, e.right), type);
    }
    case K.slash: {
      if (!ln || !rn) return mismatch(b, e, left, right, '/ needs numbers');
      const type = divisionType(lt!, rt!);
      return makeBinary(b, e, 'divide', b.convert(left, type, e.left), b.convert(right, type, e.right), type);
    }
    case K.backslash: case K.mod: {
      if (!ln || !rn) return mismatch(b, e, left, right, '\\ and Mod need numbers');
      const type = integerDivisionType(lt!, rt!);
      return makeBinary(b, e, kind === K.mod ? 'modulo' : 'integerDivide', b.convert(left, type, e.left), b.convert(right, type, e.right), type);
    }
    case K.caret:
      if (!ln || !rn) return mismatch(b, e, left, right, '^ needs numbers');
      return makeBinary(b, e, 'power', b.convert(left, ScalarType.double, e.left), b.convert(right, ScalarType.double, e.right), ScalarType.double);
    case K.equals: case K.notEquals: case K.less: case K.greater: case K.lessOrEqual: case K.greaterOrEqual: {
      const op = comparisonOperator(kind);
      if (ln && rn) {
        return makeBinary(b, e, op, b.convert(left, ScalarType.double, e.left), b.convert(right, ScalarType.double, e.right), ScalarType.boolean);
      }
      if (lt?.scalar === S.string && rt?.scalar === S.string) return makeBinary(b, e, op, left, right, ScalarType.boolean);
      if (lt?.scalar === S.boolean && rt?.scalar === S.boolean) {
        if (op === 'equal' || op === 'notEqual') return makeBinary(b, e, op, left, right, ScalarType.boolean);
        return mismatch(b, e, left, right, 'Booleans compare with = and <> only');
      }
      return mismatch(b, e, left, right,
        left.type.isObject || right.type.isObject ? 'objects are compared with Is' : 'comparison needs two numbers, two Strings or two Booleans');
    }
    default: {
      const op: ScriptBinaryOperator = kind === K.and ? 'and' : kind === K.or ? 'or' : kind === K.xor ? 'xor' : kind === K.eqv ? 'eqv' : 'imp';
      if (lt?.scalar === S.boolean && rt?.scalar === S.boolean) return makeBinary(b, e, op, left, right, ScalarType.boolean);
      if (!ln || !rn) return mismatch(b, e, left, right, 'logical operators need two Booleans or two numbers');
      const type = !lt!.isIntegral || !rt!.isIntegral ? ScalarType.long : integerDivisionType(lt!, rt!);
      return makeBinary(b, e, op, b.convert(left, type, e.left), b.convert(right, type, e.right), type);
    }
  }
}

function mismatch(b: Binder, e: BinaryExpression, left: BoundExpression, right: BoundExpression, rule: string): BoundExpression {
  b.report(Codes.typeMismatch, e, `Type mismatch: ${left.type.name} ${e.operatorToken.text} ${right.type.name} — ${rule} (CharacterScript.md §6.2–§6.6).`);
  return new BoundError(e);
}

function bindIs(b: Binder, e: BinaryExpression, left: BoundExpression, right: BoundExpression): BoundExpression {
  const l = left.type;
  const r = right.type;
  let compatible: boolean;
  if (l instanceof NothingType) compatible = r instanceof NothingType || r instanceof ObjectType;
  else if (l instanceof ObjectType) compatible = r instanceof NothingType || (r instanceof ObjectType && l.sameAs(r));
  else compatible = false;
  if (!compatible) return mismatch(b, e, left, right, 'Is compares two references of the same object type or Nothing');
  return new BoundIs(e, left, right);
}

function makeBinary(b: Binder, e: BinaryExpression, op: ScriptBinaryOperator, left: BoundExpression, right: BoundExpression, type: ScalarType):
  BoundExpression {
  if (left.type.isLenient || right.type.isLenient) return new BoundError(e);
  const l = left.constant;
  const r = right.constant;
  if (l !== undefined && r !== undefined) return b.fold(e, () => evaluateBinary(op, l, r), () => new BoundBinary(e, op, left, right, type));
  return new BoundBinary(e, op, left, right, type);
}

/** Installs this part's methods on the binder class (called once by the binder entry point). @internal */
export function installBinderExpressions(binder: typeof Binder): void {
  /** Binds an expression in any position (values, references, arrays, calls without value). */
  binder.prototype.bindExpression = function (this: Binder, e: ScriptExpression): BoundExpression {
    if (e instanceof LiteralExpression) return bindLiteral(e);
    if (e instanceof ParenthesizedExpression) return this.bindExpression(e.expression);
    if (e instanceof NameExpression) return bindName(this, e);
    if (e instanceof MemberAccessExpression) {
      if (isErr(e.target)) return this.bindErr(e, undefined, false, e);
      const target = this.memberTarget(e);
      if (target === undefined) return new BoundError(e);
      return this.bindMemberAccess(e, target, undefined, false, e);
    }
    if (e instanceof InvocationExpression) return this.bindCall(e.target, e.arguments, e, false);
    if (e instanceof UnaryExpression) return bindUnary(this, e);
    if (e instanceof BinaryExpression) return bindBinary(this, e);
    return new BoundError(e);
  };

  /** A value: not a call without value (§7.3) and not a whole array (§5.2). */
  binder.prototype.bindValue = function (this: Binder, e: ScriptExpression): BoundExpression {
    const bound = this.requireValue(this.bindExpression(e), e);
    if (bound.type instanceof ArrayType) {
      this.report(Codes.typeMismatch, e, 'A whole array cannot be used here; index it, or pass it to an array parameter (CharacterScript.md §5.2).');
      return new BoundError(e);
    }
    return bound;
  };

  binder.prototype.requireValue = function (this: Binder, bound: BoundExpression, at: ScriptNode): BoundExpression {
    if (!(bound.type instanceof VoidType)) return bound;
    this.report(Codes.typeMismatch, at, 'This call returns no value: a Sub or a method can only be called as a statement (CharacterScript.md §7.3).');
    return new BoundError(at);
  };

  /**
   * A call, an array index or the index of an array field (§15.5 rule 3), decided from the declaration; in statement position only
   * procedures, methods and built-in subs (§7.3).
   */
  binder.prototype.bindCall = function (this: Binder, callee: ScriptExpression, args: readonly ArgumentNode[], syntax: ScriptNode, statement: boolean):
    BoundExpression {
    if (callee instanceof NameExpression) {
      if (callee.name.kind !== K.identifier) {
        this.noteBuiltin(callee.name, callee.identifier);
        return this.bindBuiltin(callee.identifier, args, syntax, statement, !statement);
      }
      const symbol = this.lookup(callee.identifier);
      this.note(callee.name, symbol);
      if (symbol === undefined) this.noteBuiltin(callee.name, callee.identifier);
      if (symbol instanceof ProcedureSymbol) return this.bindProcedureCall(symbol, args, syntax);
      if (symbol instanceof VariableSymbol && !statement && symbol.type instanceof ArrayType) {
        symbol.referenced = true;
        return index(this, new BoundVariableReference(callee, symbol), args, syntax);
      }
      if (symbol === undefined) {
        if (Binder.isBuiltinName(callee.identifier)) return this.bindBuiltin(callee.identifier, args, syntax, statement, !statement);
        this.bindArgumentsForErrors(args);
        this.report(Codes.unknownName, callee, `'${callee.identifier}' is not declared (CharacterScript.md §5.1, §7.3).`);
        return new BoundError(syntax);
      }
      this.bindArgumentsForErrors(args);
      if (symbol instanceof VariableSymbol) symbol.referenced = true;
      this.report(Codes.typeMismatch, callee, statement ? `'${symbol.name}' is not a procedure.` : `'${symbol.name}' is neither an array nor a function.`);
      return new BoundError(syntax);
    }
    if (callee instanceof MemberAccessExpression) {
      if (isErr(callee.target)) return this.bindErr(callee, args, statement, syntax);
      const target = this.memberTarget(callee);
      if (target === undefined) {
        this.bindArgumentsForErrors(args);
        return new BoundError(syntax);
      }
      return this.bindMemberAccess(callee, target, args, statement, syntax);
    }
    const bound = this.bindExpression(callee);
    this.bindArgumentsForErrors(args);
    if (!bound.type.isLenient) this.report(Codes.typeMismatch, callee, statement ? 'This is not a procedure.' : 'Only arrays and functions take arguments in parentheses.');
    return new BoundError(syntax);
  };

  binder.prototype.bindArgumentsForErrors = function (this: Binder, args: readonly ArgumentNode[]): void {
    for (const a of args) this.bindExpression(a.value);
  };

  /** `target.Member[(args)]`: a record field (§5.3) or a member of `Character`, `Resource` or a host interface (§8.3, §10.2, §10.3). */
  binder.prototype.bindMemberAccess = function (this: Binder, m: MemberAccessExpression, target: BoundExpression,
    args: readonly ArgumentNode[] | undefined, statement: boolean, syntax: ScriptNode): BoundExpression {
    const name = m.member.text;
    const type = target.type;
    if (type instanceof RecordType) {
      const field = type.field(name);
      if (field === undefined) {
        if (args !== undefined) this.bindArgumentsForErrors(args);
        this.report(Codes.unknownMember, m.member, `The record '${type.name}' has no field '${name}' (CharacterScript.md §5.3).`);
        return new BoundError(syntax);
      }
      this.note(m.member, field);
      const reference = new BoundFieldReference(m, target, field);
      if (statement) {
        if (args !== undefined) this.bindArgumentsForErrors(args);
        this.report(Codes.typeMismatch, m.member, `'${field.name}' is a field, not a procedure.`);
        return new BoundError(syntax);
      }
      if (args === undefined) return reference;
      if (field.type instanceof ArrayType) return index(this, reference, args, syntax);
      this.bindArgumentsForErrors(args);
      this.report(Codes.typeMismatch, syntax, `The field '${field.name}' is not an array.`);
      return new BoundError(syntax);
    }
    if (type instanceof ObjectType) {
      const member = MemberCatalog.find(type, name);
      this.note(m.member, member);
      if (member === undefined) {
        if (args !== undefined) this.bindArgumentsForErrors(args);
        if (type.kind === 'host' && type.interface === undefined) {
          this.uncheckedMember(m, type);
          if (args !== undefined && args.length > this.limits.maxHostCallArguments) {
            this.report(Codes.limitExceeded, args[this.limits.maxHostCallArguments],
              `A host call has at most ${this.limits.maxHostCallArguments} arguments (CharacterScript.md §17).`);
          }
          if (target instanceof BoundReference) this.recordLease(target, syntax);
          return new BoundUnchecked(syntax);
        }
        this.report(Codes.unknownMember, m.member, `'${type.name}' has no member '${name}' (CharacterScript.md §8.3, §10.2, §10.3).`);
        return new BoundError(syntax);
      }
      if (member.kind === 'property') {
        if (args !== undefined && args.length > 0) {
          this.bindArgumentsForErrors(args);
          this.report(Codes.tooManyArguments, args[0], `The property '${member.name}' takes no arguments.`);
          return new BoundError(syntax);
        }
        if (statement) {
          this.report(Codes.typeMismatch, m.member, `'${member.name}' is a property: read it in an expression or assign it (CharacterScript.md §7.1).`);
          return new BoundError(syntax);
        }
        return new BoundPropertyRead(syntax, target, member);
      }
      return this.bindMemberCall(syntax, target, member, args ?? []);
    }
    if (args !== undefined) this.bindArgumentsForErrors(args);
    if (type instanceof UncheckedType) return new BoundUnchecked(syntax);
    if (!type.isLenient) this.report(Codes.typeMismatch, m.member, `A value of type ${type.name} has no members.`);
    return new BoundError(syntax);
  };

  /** A member of an interface without description: accepted with the warning `unchecked-member` (§10.2, §16.3). */
  binder.prototype.uncheckedMember = function (this: Binder, m: MemberAccessExpression, type: ObjectType): void {
    this.uncheckedMembers = true;
    this.warn(Codes.uncheckedMember, m.member, `The interface '${type.name}' is not described: '${m.member.text}' is not checked (CharacterScript.md §10.2).`);
  };

  /** A conversion to a scalar type (numeric conversion or a conversion function), folded when the operand is constant. */
  binder.prototype.convert = function (this: Binder, e: BoundExpression, target: ScalarType, at: ScriptNode, kind: ConversionKind = 'numeric',
    foldable = true): BoundExpression {
    if (e.type.isLenient) return e;
    if (e.type instanceof ScalarType && e.type.scalar === target.scalar) return e;
    const c = e.constant;
    if (foldable && c !== undefined) {
      return this.fold(at,
        () => (kind === 'numeric' ? ScriptConversions.toNumeric(c, target.scalar) : ScriptConversions.explicit(c, target.scalar)),
        () => new BoundConversion(at, e, target, kind));
    }
    return new BoundConversion(at, e, target, kind);
  };

  /**
   * Evaluates a constant expression with the run-time rules (§5.1, §6.3). A run-time error is `constant-error` in a `Const` value, a
   * declared bound or an `Optional` default; elsewhere the expression is left to run time (`runtime`), where it raises the error.
   */
  binder.prototype.fold = function (this: Binder, at: ScriptNode, evaluate: () => ScriptValue, runtime: () => BoundExpression): BoundExpression {
    let value: ScriptValue;
    try {
      value = evaluate();
    } catch (error) {
      if (!this.constantContext) return runtime();
      if (error instanceof ScriptRuntimeError) {
        this.report(Codes.constantError, at,
          `Evaluating this constant expression fails with error ${error.number} (${error.errorDescription}) (CharacterScript.md §5.1).`);
      } else {
        this.report(Codes.constantError, at, 'Evaluating this constant expression fails (CharacterScript.md §5.1).');
      }
      return new BoundError(at);
    }
    return literal(at, value);
  };

  /**
   * Implicit conversion as for assignment (§6.2): numeric to numeric (narrowing included), String, Boolean and records only to their own
   * type, objects to the same object type or from `Nothing`.
   */
  binder.prototype.convertAssignment = function (this: Binder, value: BoundExpression, target: BoundType, at: ScriptNode, what: string): BoundExpression {
    if (target.isLenient || value.type.isLenient) return value;
    const s = value.type;
    if (target instanceof ScalarType) {
      if (s instanceof ScalarType) {
        if (s.isNumeric && target.isNumeric) return this.convert(value, target, at);
        if (s.scalar === target.scalar) return value;
        this.report(Codes.typeMismatch, at,
          `A ${s.name} cannot be assigned to ${what} of type ${target.name} without a conversion; use ${hint(s, target)} (CharacterScript.md §6.2).`);
        return new BoundError(at);
      }
    } else if (target instanceof ObjectType) {
      if (s instanceof NothingType || (s instanceof ObjectType && s.sameAs(target))) return value;
    } else if (target instanceof RecordType) {
      if (s === target) return value;
    }
    this.report(Codes.typeMismatch, at, `A ${s.name} cannot be assigned to ${what} of type ${target.name} (CharacterScript.md §6.2).`);
    return new BoundError(at);
  };
}
