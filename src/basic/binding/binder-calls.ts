// Translated from CharacterRuntime.NET (MIT).

import { ScriptValue } from '../values/script-value.js';
import { Builtins, type BuiltinFunction } from '../values/value-contracts.js';
import { ScriptDiagnosticCodes as Codes } from '../syntax/script-diagnostic.js';
import {
  InvocationExpression, NameExpression, type ArgumentNode, type MemberAccessExpression, type ScriptExpression, type ScriptNode,
} from '../syntax/script-nodes.js';
import { ASCII } from '../syntax/source-text.js';
import { Binder } from './binder.js';
import { CallSite } from './binder-context.js';
import { assignable, capitalize, literal } from './binder-expressions.js';
import {
  BoundArgument, BoundBuiltinCall, BoundError, BoundIntrinsicCall, BoundMemberCall, BoundProcedureCall, BoundReference,
  type ArgumentKind, type BoundExpression, type Intrinsic,
} from './bound-nodes.js';
import { ArrayType, ObjectType, ScalarType, TypeFacts, VoidType, type BoundType } from './bound-types.js';
import { MemberParameter, type ObjectMember } from './members.js';
import type { ProcedureSymbol, VariableSymbol } from './symbols.js';
import { SemanticCatalog } from './semantic-symbols.js';

declare module './binder.js' {
  interface Binder {
    bindProcedureCall(p: ProcedureSymbol, args: readonly ArgumentNode[], syntax: ScriptNode): BoundExpression;
    bindValueArguments(parameters: readonly MemberParameter[], args: readonly ArgumentNode[], syntax: ScriptNode, what: string, order: number[]):
      (BoundExpression | undefined)[] | undefined;
    bindMemberCall(syntax: ScriptNode, target: BoundExpression, member: ObjectMember, args: readonly ArgumentNode[]): BoundExpression;
    bindBuiltin(spelling: string, args: readonly ArgumentNode[], syntax: ScriptNode, statement: boolean, parenthesized: boolean): BoundExpression;
    bindHostObject(invocation: InvocationExpression, target: ObjectType): BoundExpression;
    bindErr(m: MemberAccessExpression, args: readonly ArgumentNode[] | undefined, statement: boolean, syntax: ScriptNode): BoundExpression;
  }
}

/** A name without its trailing `$` characters. */
export function trimDollars(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x24) end--;
  return s.substring(0, end);
}

// ───────────────────────────── argument lists (§7.3) ─────────────────────────────

/**
 * Places arguments on parameters: positional first, then named; each parameter at most once (`duplicate-argument`, `unknown-argument`,
 * `too-many-arguments`, `missing-argument`). Undefined (after binding the arguments for errors) when invalid.
 */
function placeArguments(b: Binder, names: readonly string[], optional: readonly boolean[], args: readonly ArgumentNode[], syntax: ScriptNode,
  what: string, order: number[]): (ArgumentNode | undefined)[] | undefined {
  const slots = new Array<ArgumentNode | undefined>(names.length).fill(undefined);
  let valid = true;
  let position = 0;
  for (const a of args) {
    let index: number;
    if (a.name !== undefined) {
      const name = a.name;
      const i = names.findIndex((n) => ASCII.equalsIgnoringCase(n, name.text));
      if (i < 0) {
        b.report(Codes.unknownArgument, name, `${capitalize(what)} has no parameter '${name.text}' (CharacterScript.md §7.3).`);
        valid = false;
        b.bindExpression(a.value);
        continue;
      }
      index = i;
    } else {
      index = position;
      position++;
      if (index >= names.length) {
        if (index === names.length) b.report(Codes.tooManyArguments, a, `${capitalize(what)} takes ${names.length} argument(s) (CharacterScript.md §7.3).`);
        valid = false;
        b.bindExpression(a.value);
        continue;
      }
    }
    if (slots[index] !== undefined) {
      b.report(Codes.duplicateArgument, a, `The parameter '${names[index]}' is given twice (CharacterScript.md §7.3).`);
      valid = false;
      b.bindExpression(a.value);
      continue;
    }
    slots[index] = a;
    order.push(index);
  }
  for (let i = 0; i < names.length; i++) {
    if (slots[i] === undefined && !optional[i]) {
      b.report(Codes.missingArgument, syntax, `${capitalize(what)} needs the argument '${names[i]}' (CharacterScript.md §7.3).`);
      valid = false;
    }
  }
  if (valid) return slots;
  for (const a of slots) if (a !== undefined) b.bindExpression(a.value);
  return undefined;
}

function bindArgument(b: Binder, parameter: VariableSymbol, syntax: ScriptExpression, value: BoundExpression): BoundArgument | undefined {
  if (value.type.isLenient || parameter.type.isLenient) return new BoundArgument('temporary', value);
  const what = `the parameter '${parameter.name}'`;
  switch (parameter.passing) {
    case 'array': {
      const element = (parameter.type as ArrayType).element;
      if (assignable(value, syntax) && value.type instanceof ArrayType && TypeFacts.sameType(value.type.element, element)) {
        return new BoundArgument('array', value);
      }
      b.report(Codes.byRefTypeMismatch, syntax,
        `${capitalize(what)} is an array of ${element.name}: pass an array variable or field of exactly that element type (CharacterScript.md §5.2).`);
      return undefined;
    }
    case 'byVal': {
      const v = b.requireValue(value, syntax);
      if (v.type instanceof ArrayType) {
        b.report(Codes.typeMismatch, syntax, 'A whole array can only be passed to an array parameter (CharacterScript.md §5.2).');
        return undefined;
      }
      const converted = b.convertAssignment(v, parameter.type, syntax, what);
      return converted instanceof BoundError ? undefined : new BoundArgument('value', converted);
    }
    case 'byRef': {
      if (assignable(value, syntax)) {
        if (TypeFacts.sameType(value.type, parameter.type) && !(value.type instanceof ArrayType)) return new BoundArgument('reference', value);
        b.report(Codes.byRefTypeMismatch, syntax,
          `A ${value.type.name} variable cannot be passed to the ByRef parameter '${parameter.name}' of type ${parameter.type.name}; pass (expression) to pass a converted copy, or declare the parameter ByVal (CharacterScript.md §7.4).`);
        return undefined;
      }
      const v = b.requireValue(value, syntax);
      if (v.type instanceof ArrayType) {
        b.report(Codes.typeMismatch, syntax, 'A whole array can only be passed to an array parameter (CharacterScript.md §5.2).');
        return undefined;
      }
      const converted = b.convertAssignment(v, parameter.type, syntax, what);
      return converted instanceof BoundError ? undefined : new BoundArgument('temporary', converted);
    }
  }
}

// ───────────────────────────── built-in functions (§11) ─────────────────────────────

/** Argument kinds of the built-ins: S String, L Long, D Double, N any numeric (unchanged), X any scalar. */
type ArgumentCode = 'S' | 'L' | 'D' | 'N' | 'X';

/**
 * The constant String argument of `LoadCharacter`, `HostCharacter`, `HostObject`, `LoadResource` and `LoadResString` (§8.1, §10.3:
 * `dynamic-name` otherwise).
 */
function constantName(b: Binder, syntax: ScriptExpression, fn: string): string | undefined {
  const value = b.bindValue(syntax);
  if (value.type.isLenient) return undefined;
  if (!value.type.is(ScalarType.string.scalar)) {
    b.report(Codes.typeMismatch, syntax, `${fn} takes a String (CharacterScript.md §8.1, §10.3).`);
    return undefined;
  }
  const constant = value.constant;
  if (constant === undefined) {
    b.report(Codes.dynamicName, syntax,
      `The argument of ${fn} must be a constant String expression, so that tools know every name without running the script (CharacterScript.md §8.1, §10.3).`);
    return undefined;
  }
  return constant.stringValue ?? '';
}

// ───────────────────────────── Err (§12.2) ─────────────────────────────

/** Installs this part's methods on the binder class (called once by the binder entry point). @internal */
export function installBinderCalls(binder: typeof Binder): void {
  /** A call of a script procedure (§7.3, §7.4) with `ByVal`, `ByRef`, array and omitted optional arguments. */
  binder.prototype.bindProcedureCall = function (this: Binder, p: ProcedureSymbol, args: readonly ArgumentNode[], syntax: ScriptNode): BoundExpression {
    const order: number[] = [];
    const slots = placeArguments(this, p.parameters.map((x) => x.name), p.parameters.map((x) => x.isOptional), args, syntax, `'${p.name}'`, order);
    if (slots === undefined) return new BoundError(syntax);
    const n = p.parameters.length;
    const bound: (BoundArgument | undefined)[] = new Array<BoundArgument | undefined>(n).fill(undefined);
    const kinds: ArgumentKind[] = new Array<ArgumentKind>(n).fill('default');
    const roots: (VariableSymbol | undefined)[] = new Array<VariableSymbol | undefined>(n).fill(undefined);
    const argumentSyntax: (ScriptNode | undefined)[] = new Array<ScriptNode | undefined>(n).fill(undefined);
    let valid = true;
    for (let i = 0; i < n; i++) {
      const parameter = p.parameters[i];
      const argument = slots[i];
      if (argument === undefined) {
        bound[i] = new BoundArgument('default', undefined, parameter.defaultValue);
        kinds[i] = 'default';
        continue;
      }
      const value = this.bindExpression(argument.value);
      argumentSyntax[i] = argument.value;
      roots[i] = value instanceof BoundReference ? value.root : undefined;
      const result = bindArgument(this, parameter, argument.value, value);
      if (result === undefined) {
        valid = false;
        continue;
      }
      bound[i] = result;
      kinds[i] = result.kind;
      const root = roots[i];
      if (result.kind === 'reference' && parameter.type instanceof ObjectType && root !== undefined) this.sourceUnknown.add(root);
    }
    if (!valid) return new BoundError(syntax);
    this.recordCall(new CallSite(p, kinds, roots, syntax, argumentSyntax));
    return new BoundProcedureCall(syntax, p, bound.map((x) => x!), order);
  };

  /** By-value arguments of members and events: converted as for assignment; undefined for an omitted optional parameter without default; defaults filled. */
  binder.prototype.bindValueArguments = function (this: Binder, parameters: readonly MemberParameter[], args: readonly ArgumentNode[],
    syntax: ScriptNode, what: string, order: number[]): (BoundExpression | undefined)[] | undefined {
    order.length = 0;
    const slots = placeArguments(this, parameters.map((x) => x.name), parameters.map((x) => x.isOptional), args, syntax, what, order);
    if (slots === undefined) return undefined;
    const values: (BoundExpression | undefined)[] = [];
    let valid = true;
    parameters.forEach((parameter, i) => {
      const argument = slots[i];
      if (argument === undefined) {
        values.push(parameter.defaultValue === undefined ? undefined : literal(syntax, parameter.defaultValue));
        return;
      }
      const converted = this.convertAssignment(this.bindValue(argument.value), parameter.type, argument.value, `the parameter '${parameter.name}'`);
      if (converted instanceof BoundError) valid = false;
      values.push(converted);
    });
    return valid ? values : undefined;
  };

  binder.prototype.bindMemberCall = function (this: Binder, syntax: ScriptNode, target: BoundExpression, member: ObjectMember,
    args: readonly ArgumentNode[]): BoundExpression {
    const order: number[] = [];
    const values = this.bindValueArguments(member.parameters, args, syntax, `'${member.name}'`, order);
    if (values === undefined) return new BoundError(syntax);
    const call = new BoundMemberCall(syntax, target, member, values, order);
    if (member.isRequest || member.character === 'DismissBalloon' || member.owner === 'host') this.recordLease(target, syntax);
    if (member.character === 'Play' || member.character === 'PlayState' || member.character === 'Speak') {
      this.requestChecks.push({ call, statement: this.currentStatement });
    }
    return call;
  };

  /**
   * A built-in function, constant or sub by name (the `$` form means the same, §11). Arguments are positional only (a named argument is
   * `unknown-argument`).
   */
  binder.prototype.bindBuiltin = function (this: Binder, spelling: string, args: readonly ArgumentNode[], syntax: ScriptNode, _statement: boolean,
    parenthesized: boolean): BoundExpression {
    const name = trimDollars(spelling);
    for (const a of args) {
      if (a.name === undefined) continue;
      this.report(Codes.unknownArgument, a.name, 'Built-in functions take positional arguments only (CharacterScript.md §11).');
      this.bindArgumentsForErrors(args);
      return new BoundError(syntax);
    }
    const count = (min: number, max: number): boolean => {
      if (args.length < min) {
        this.report(Codes.missingArgument, syntax, `${name} needs ${min === max ? `${min}` : `at least ${min}`} argument(s) (CharacterScript.md §11).`);
        this.bindArgumentsForErrors(args);
        return false;
      }
      if (args.length > max) {
        this.report(Codes.tooManyArguments, args[max], `${name} takes ${min === max ? `${max}` : `at most ${max}`} argument(s) (CharacterScript.md §11).`);
        this.bindArgumentsForErrors(args);
        return false;
      }
      return true;
    };
    const typed = (i: number, kind: ArgumentCode): BoundExpression | undefined => {
      const e = args[i].value;
      const v = this.bindValue(e);
      if (v.type.isLenient) return undefined;
      switch (kind) {
        case 'S':
          if (v.type.is(ScalarType.string.scalar)) return v;
          this.report(Codes.typeMismatch, e, `${name} needs a String here, not ${v.type.name}; use CStr (CharacterScript.md §11).`);
          return undefined;
        case 'L':
        case 'D':
          if (v.type.isNumeric) return this.convert(v, kind === 'L' ? ScalarType.long : ScalarType.double, e);
          this.report(Codes.typeMismatch, e, `${name} needs a number here, not ${v.type.name} (CharacterScript.md §11).`);
          return undefined;
        case 'N':
          if (v.type.isNumeric) return v;
          this.report(Codes.typeMismatch, e, `${name} needs a number, not ${v.type.name} (CharacterScript.md §11).`);
          return undefined;
        default:
          if (v.type instanceof ScalarType) return v;
          this.report(Codes.typeMismatch, e, `${name} needs a scalar value, not ${v.type.name} (CharacterScript.md §11).`);
          return undefined;
      }
    };
    const pure = (fn: BuiltinFunction, kinds: string, result: BoundType | undefined, optionalFrom = Number.MAX_SAFE_INTEGER,
      ...fills: ScriptValue[]): BoundExpression => {
      const k = kinds.split('') as ArgumentCode[];
      if (!count(Math.min(optionalFrom, k.length), k.length)) return new BoundError(syntax);
      const values: BoundExpression[] = [];
      let valid = true;
      for (let i = 0; i < args.length; i++) {
        const v = typed(i, k[i]);
        if (v !== undefined) values.push(v);
        else valid = false;
      }
      if (!valid) return new BoundError(syntax);
      for (let i = args.length; i < k.length && i - optionalFrom < fills.length; i++) values.push(literal(syntax, fills[i - optionalFrom]));
      const type = result ?? values[0].type;
      const constant = (fn === 'len' || fn === 'chr' || fn === 'abs') && values.every((v) => v.constant !== undefined);
      if (constant) {
        const constants = values.map((v) => v.constant!);
        return this.fold(syntax, () => Builtins.evaluate(fn, constants), () => new BoundBuiltinCall(syntax, fn, values, type));
      }
      return new BoundBuiltinCall(syntax, fn, values, type);
    };
    const conversion = (target: ScalarType, constant: boolean): BoundExpression => {
      if (!count(1, 1)) return new BoundError(syntax);
      const v = typed(0, 'X');
      if (v === undefined) return new BoundError(syntax);
      return this.convert(v, target, syntax, 'explicit', constant);
    };
    const value = (v: ScriptValue): BoundExpression => {
      if (args.length > 0 || (parenthesized && syntax instanceof InvocationExpression)) {
        this.report(Codes.tooManyArguments, syntax, `${name} is a constant and takes no arguments (CharacterScript.md §11).`);
        this.bindArgumentsForErrors(args);
        return new BoundError(syntax);
      }
      return literal(syntax, v);
    };
    const S = ScalarType.string;
    const L = ScalarType.long;
    const D = ScalarType.double;
    const upper = ASCII.upper(name);
    switch (upper) {
      case 'LEN': return pure('len', 'S', L);
      case 'LEFT': return pure('left', 'SL', S);
      case 'RIGHT': return pure('right', 'SL', S);
      case 'MID': return pure('mid', 'SLL', S, 2);
      case 'INSTR': {
        if (args.length === 2) {
          const c2 = pure('inStr', 'SS', L);
          if (!(c2 instanceof BoundBuiltinCall)) return new BoundError(syntax);
          return new BoundBuiltinCall(syntax, 'inStr', [literal(syntax, ScriptValue.long(1)), ...c2.arguments], L);
        }
        return pure('inStr', 'LSS', L, 2);
      }
      case 'INSTRREV': return pure('inStrRev', 'SSL', L, 2, ScriptValue.long(-1));
      case 'UCASE': return pure('uCase', 'S', S);
      case 'LCASE': return pure('lCase', 'S', S);
      case 'TRIM': return pure('trim', 'S', S);
      case 'LTRIM': return pure('lTrim', 'S', S);
      case 'RTRIM': return pure('rTrim', 'S', S);
      case 'SPACE': return pure('space', 'L', S);
      case 'STRING': {
        if (!count(2, 2)) return new BoundError(syntax);
        const n = typed(0, 'L');
        const c = this.bindValue(args[1].value);
        if (n === undefined || c.type.isLenient) return new BoundError(syntax);
        if (c.type.is(S.scalar)) return new BoundBuiltinCall(syntax, 'stringOfString', [n, c], S);
        if (c.type.isNumeric) return new BoundBuiltinCall(syntax, 'stringOfCode', [n, this.convert(c, L, args[1].value)], S);
        this.report(Codes.typeMismatch, args[1].value, `String$ repeats a String or a character code, not ${c.type.name} (CharacterScript.md §11.1).`);
        return new BoundError(syntax);
      }
      case 'REPLACE': return pure('replace', 'SSSLL', S, 3, ScriptValue.long(1), ScriptValue.long(-1));
      case 'ASC': return pure('asc', 'S', L);
      case 'CHR': return pure('chr', 'L', S);
      case 'STR': return pure('str', 'N', S);
      case 'VAL': return pure('val', 'S', D);
      case 'HEX': return pure('hex', 'L', S);
      case 'OCT': return pure('oct', 'L', S);
      case 'ABS': return pure('abs', 'N', undefined);
      case 'SGN': return pure('sgn', 'N', ScalarType.integer);
      case 'INT': return pure('int', 'N', undefined);
      case 'FIX': return pure('fix', 'N', undefined);
      case 'ROUND': return pure('round', 'NL', undefined, 1, ScriptValue.long(0));
      case 'SQR': return pure('sqr', 'D', D);
      case 'SIN': return pure('sin', 'D', D);
      case 'COS': return pure('cos', 'D', D);
      case 'TAN': return pure('tan', 'D', D);
      case 'ATN': return pure('atn', 'D', D);
      case 'LOG': return pure('log', 'D', D);
      case 'EXP': return pure('exp', 'D', D);
      case 'CBYTE': return conversion(ScalarType.byte, true);
      case 'CINT': return conversion(ScalarType.integer, true);
      case 'CLNG': return conversion(ScalarType.long, true);
      case 'CSNG': return conversion(ScalarType.single, true);
      case 'CDBL': return conversion(ScalarType.double, true);
      case 'CBOOL': return conversion(ScalarType.boolean, false);
      case 'CSTR': return conversion(ScalarType.string, false);
      case 'PI': return value(ScriptValue.double(Math.PI)!);
      case 'VBCRLF': return value(ScriptValue.string('\r\n'));
      case 'VBLF': return value(ScriptValue.string('\n'));
      case 'VBTAB': return value(ScriptValue.string('\t'));
      case 'RND':
        if (!count(0, 0)) return new BoundError(syntax);
        return new BoundIntrinsicCall(syntax, 'rnd', [], ScalarType.single);
      case 'RANDOMIZE': {
        if (!count(0, 1)) return new BoundError(syntax);
        if (args.length === 0) return new BoundIntrinsicCall(syntax, 'randomize', [undefined], VoidType.instance);
        const seed = typed(0, 'X');
        if (seed === undefined) return new BoundError(syntax);
        return new BoundIntrinsicCall(syntax, 'randomize', [this.convert(seed, L, args[0].value, 'explicit', false)], VoidType.instance);
      }
      case 'LBOUND':
      case 'UBOUND': {
        if (!count(1, 2)) return new BoundError(syntax);
        const array = this.bindExpression(args[0].value);
        const dimension = args.length === 2 ? typed(1, 'L') : undefined;
        if (array.type.isLenient || (args.length === 2 && dimension === undefined)) return new BoundError(syntax);
        if (!(array instanceof BoundReference) || !(array.type instanceof ArrayType)) {
          this.report(Codes.typeMismatch, args[0].value, `${name} needs an array (CharacterScript.md §5.2).`);
          return new BoundError(syntax);
        }
        return new BoundIntrinsicCall(syntax, upper === 'LBOUND' ? 'lBound' : 'uBound', [array, dimension], L);
      }
      case 'LOADCHARACTER':
      case 'HOSTCHARACTER':
      case 'LOADRESOURCE':
      case 'LOADRESSTRING': {
        if (!count(1, 1)) return new BoundError(syntax);
        const id = constantName(this, args[0].value, name);
        if (id === undefined) return new BoundError(syntax);
        const intrinsic: Intrinsic = upper === 'LOADCHARACTER' ? 'loadCharacter' : upper === 'HOSTCHARACTER' ? 'hostCharacter'
          : upper === 'LOADRESOURCE' ? 'loadResource' : 'loadResString';
        this.resolveObjectName(intrinsic, id, args[0].value);
        const type: BoundType = intrinsic === 'loadResource' ? ObjectType.resource : intrinsic === 'loadResString' ? S : ObjectType.character;
        return new BoundIntrinsicCall(syntax, intrinsic, [], type, id);
      }
      case 'HOSTOBJECT':
        this.bindArgumentsForErrors(args);
        this.report(Codes.typeMismatch, syntax,
          'HostObject("name") is assigned with Set to a variable of a host interface type, which gives the interface (CharacterScript.md §10.2).');
        return new BoundError(syntax);
      case 'ERR':
        this.bindArgumentsForErrors(args);
        this.report(Codes.typeMismatch, syntax,
          'Err is used through its members: Err.Number, Err.Description, Err.Source, Err.Raise, Err.Clear (CharacterScript.md §12.2).');
        return new BoundError(syntax);
      default:
        this.bindArgumentsForErrors(args);
        this.report(Codes.unknownName, syntax, `'${spelling}' is not declared.`);
        return new BoundError(syntax);
    }
  };

  /** `Set x = HostObject("name")` (§10.2): the object takes the interface type of the target. */
  binder.prototype.bindHostObject = function (this: Binder, invocation: InvocationExpression, target: ObjectType): BoundExpression {
    if (invocation.target instanceof NameExpression) this.noteBuiltin(invocation.target.name, 'HostObject');
    for (const a of invocation.arguments) {
      if (a.name === undefined) continue;
      this.report(Codes.unknownArgument, a.name, 'Built-in functions take positional arguments only (CharacterScript.md §11).');
      return new BoundError(invocation);
    }
    if (invocation.arguments.length !== 1) {
      this.bindArgumentsForErrors(invocation.arguments);
      this.report(invocation.arguments.length === 0 ? Codes.missingArgument : Codes.tooManyArguments, invocation,
        'HostObject takes one argument, the binding name (CharacterScript.md §10.2).');
      return new BoundError(invocation);
    }
    const name = constantName(this, invocation.arguments[0].value, 'HostObject');
    if (name === undefined) return new BoundError(invocation);
    if (target.kind !== 'host') {
      this.report(Codes.typeMismatch, invocation, target.kind === 'character'
        ? 'HostObject gives host objects; a character bound by the host is obtained with HostCharacter (CharacterScript.md §8.1).'
        : `HostObject gives host objects, not ${target.name} (CharacterScript.md §10.2).`);
      return new BoundError(invocation);
    }
    const key = name + '\u0000' + ASCII.lower(target.name);
    if (!this.hostObjectKeys.has(key)) {
      this.hostObjectKeys.add(key);
      this.hostObjects.push({ name, interface: target.name });
    }
    const bindings = this.env?.hostObjects;
    if (bindings !== undefined) {
      const at = invocation.arguments[0].value;
      const binding = bindings.find((x) => x.name === name);
      if (binding !== undefined) {
        const interfaces = this.env?.interfaces;
        if (interfaces !== undefined && !interfaces.some((i) => ASCII.equalsIgnoringCase(i.name, binding.interface))) {
          this.report(Codes.unknownInterface, at,
            `The host object "${name}" has the interface ${binding.interface}, which the environment does not describe (CharacterScript.md §10.2).`);
        } else if (!ASCII.equalsIgnoringCase(binding.interface, target.name)) {
          this.report(Codes.interfaceMismatch, at, `The host object "${name}" has the interface ${binding.interface}, not ${target.name} (CharacterScript.md §10.2).`);
        }
      } else {
        this.report(Codes.hostObjectMissing, at, `The host binds no object named "${name}" (CharacterScript.md §10.1, §10.2).`);
      }
    }
    return new BoundIntrinsicCall(invocation, 'hostObject', [], target, name, target.name);
  };

  binder.prototype.bindErr = function (this: Binder, m: MemberAccessExpression, argumentList: readonly ArgumentNode[] | undefined,
    statement: boolean, syntax: ScriptNode): BoundExpression {
    const args = argumentList ?? [];
    const member = m.member.text;
    if (m.target instanceof NameExpression) this.noteBuiltin(m.target.name, 'Err');
    this.note(m.member, SemanticCatalog.errMember(member));
    const upper = ASCII.upper(member);
    const property: Intrinsic | undefined = upper === 'NUMBER' ? 'errNumber' : upper === 'DESCRIPTION' ? 'errDescription'
      : upper === 'SOURCE' ? 'errSource' : undefined;
    if (property !== undefined) {
      if (args.length > 0) {
        this.bindArgumentsForErrors(args);
        this.report(Codes.tooManyArguments, args[0], `Err.${member} takes no arguments.`);
        return new BoundError(syntax);
      }
      if (statement) {
        this.report(Codes.typeMismatch, m, `Err.${member} is a property, not a statement (CharacterScript.md §12.2).`);
        return new BoundError(syntax);
      }
      return new BoundIntrinsicCall(syntax, property, [], property === 'errNumber' ? ScalarType.long : ScalarType.string);
    }
    if (upper === 'CLEAR') {
      if (args.length > 0) {
        this.bindArgumentsForErrors(args);
        this.report(Codes.tooManyArguments, args[0], 'Err.Clear takes no arguments.');
        return new BoundError(syntax);
      }
      return new BoundIntrinsicCall(syntax, 'errClear', [], VoidType.instance);
    }
    if (upper === 'RAISE') {
      for (const a of args) {
        if (a.name === undefined) continue;
        this.bindArgumentsForErrors(args);
        this.report(Codes.unknownArgument, a.name, 'Err.Raise takes positional arguments only: number[, source[, description]] (CharacterScript.md §12.2).');
        return new BoundError(syntax);
      }
      if (args.length === 0) {
        this.report(Codes.missingArgument, syntax, 'Err.Raise needs an error number (CharacterScript.md §12.2).');
        return new BoundError(syntax);
      }
      if (args.length > 3) {
        this.bindArgumentsForErrors(args);
        this.report(Codes.tooManyArguments, args[3], 'Err.Raise takes number[, source[, description]] (CharacterScript.md §12.2).');
        return new BoundError(syntax);
      }
      const values: (BoundExpression | undefined)[] = [];
      let valid = true;
      for (let i = 0; i < 3; i++) {
        if (i >= args.length) {
          values.push(undefined);
          continue;
        }
        const e = args[i].value;
        const v = this.bindValue(e);
        if (v.type.isLenient) {
          valid = false;
          continue;
        }
        if (i === 0 ? !v.type.isNumeric : !v.type.is(ScalarType.string.scalar)) {
          this.report(Codes.typeMismatch, e, i === 0 ? 'The error number is a number (CharacterScript.md §12.2).' : 'The source and description are Strings (CharacterScript.md §12.2).');
          valid = false;
          continue;
        }
        values.push(i === 0 ? this.convert(v, ScalarType.long, e) : v);
      }
      return valid ? new BoundIntrinsicCall(syntax, 'errRaise', values, VoidType.instance) : new BoundError(syntax);
    }
    this.bindArgumentsForErrors(args);
    this.report(Codes.unknownMember, m.member, `Err has no member '${member}'; it has Number, Description, Source, Raise and Clear (CharacterScript.md §12.2).`);
    return new BoundError(syntax);
  };
}
