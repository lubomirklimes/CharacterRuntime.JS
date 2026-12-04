// Translated from CharacterRuntime.NET (MIT).
//
// The symbols of the semantic model (CharacterScript.md §16.7) and the built-in names and members of the language as semantic symbols.
// Data only: the model itself is in semantic-model.ts, the recording of resolutions in the binder.

import type { SourceSpan } from '../syntax/source-text.js';
import { ScriptFormatting } from '../values/value-contracts.js';
import { ScriptScalarType, ScriptValue } from '../values/script-value.js';
import { ASCII } from '../syntax/source-text.js';
import { ObjectType, ScalarType } from './bound-types.js';
import { MemberCatalog, type ObjectMember } from './members.js';
import type { ScriptInterfaceDescription } from './script-environment.js';

/** The kind of a symbol of the semantic model (§16.7). */
export type ScriptSemanticSymbolKind =
  | 'sub' | 'function' | 'parameter' | 'local' | 'static' | 'module-variable' | 'constant' | 'record' | 'field' | 'event' | 'label'
  /** A member of an object type without a value (character request and control methods, host subs, `Err.Raise`). */
  | 'method'
  /** A property of an object type (§8.3, §10.2, §10.3, `Err`). */
  | 'property'
  | 'builtin-function' | 'builtin-sub' | 'builtin-constant' | 'builtin-object' | 'builtin-type';

/** How a parameter is passed (§7.4): `ByVal`, `ByRef`, or an array parameter (always a reference, §5.2). */
export type ScriptParameterPassing = 'ByVal' | 'ByRef' | 'array';

/** One dimension of an array: its lower and upper bound. */
export interface ScriptArrayBound {
  readonly lower: number;
  readonly upper: number;
}

/**
 * A parameter of a procedure, an event, a built-in function or a member: name, type name, passing (null for built-ins and members, which
 * take values), whether it is optional, and the typed default of an optional parameter that has one.
 */
export interface ScriptSemanticParameter {
  readonly name: string;
  readonly type: string;
  readonly passing: ScriptParameterPassing | null;
  readonly optional: boolean;
  readonly defaultValue: ScriptValue | null;
}

/** The members of a symbol (§16.7); those that do not apply to its kind are null. */
export interface ScriptSemanticSymbolInit {
  readonly type?: string | null;
  readonly container?: string | null;
  readonly declaration?: SourceSpan | null;
  readonly access?: 'Public' | 'Private' | null;
  readonly isEntry?: boolean | null;
  readonly handler?: string | null;
  readonly parameters?: readonly ScriptSemanticParameter[] | null;
  readonly value?: ScriptValue | null;
  readonly withEvents?: boolean | null;
  readonly bounds?: readonly ScriptArrayBound[] | null;
  readonly writable?: boolean | null;
  readonly isRequest?: boolean | null;
}

/**
 * A symbol of the semantic model (§16.7): a declaration of the script, a built-in name or a member of a type. Members that do not apply
 * to the symbol's kind are null. Immutable.
 */
export class ScriptSemanticSymbol {
  /**
   * The value type name (§16.6 type names, `T()` for arrays); for a function its result type; null for subs, events, labels, records,
   * methods without value and built-in objects and types.
   */
  readonly type: string | null;
  /** The procedure, record or type the symbol belongs to; null at module level and for built-in names. */
  readonly container: string | null;
  /** The span of the declared name (§4.1); null for built-in names and members of object types. */
  readonly declaration: SourceSpan | null;
  /** Procedures: `Public` or `Private`. */
  readonly access: 'Public' | 'Private' | null;
  /** Procedures: an entry point (§3.2). */
  readonly isEntry: boolean | null;
  /** A handler (§9.5): the event kind it handles, `variable.Event`. */
  readonly handler: string | null;
  /** Procedures, events, built-in functions and methods: the parameters in order. */
  readonly parameters: readonly ScriptSemanticParameter[] | null;
  /** Constants: the typed value (null when its evaluation failed). */
  readonly value: ScriptValue | null;
  /** Module variables: declared `WithEvents`. */
  readonly withEvents: boolean | null;
  /** Fixed-size arrays: the constant bounds. */
  readonly bounds: readonly ScriptArrayBound[] | null;
  /** Properties: writable. */
  readonly writable: boolean | null;
  /** Methods: a character request method (§8.3). */
  readonly isRequest: boolean | null;

  /** @internal */
  constructor(readonly name: string, readonly kind: ScriptSemanticSymbolKind, init: ScriptSemanticSymbolInit = {}) {
    this.type = init.type ?? null;
    this.container = init.container ?? null;
    this.declaration = init.declaration ?? null;
    this.access = init.access ?? null;
    this.isEntry = init.isEntry ?? null;
    this.handler = init.handler ?? null;
    this.parameters = init.parameters ? Object.freeze(init.parameters.map((p) => Object.freeze({ ...p }))) : null;
    this.value = init.value ?? null;
    this.withEvents = init.withEvents ?? null;
    this.bounds = init.bounds ? Object.freeze(init.bounds.map((b) => Object.freeze({ lower: b.lower, upper: b.upper }))) : null;
    this.writable = init.writable ?? null;
    this.isRequest = init.isRequest ?? null;
    Object.freeze(this);
  }

  /** A one-line signature for display, for example `Function Twice(ByVal V As Long) As Long`; not normative. */
  get signature(): string {
    let s = '';
    switch (this.kind) {
      case 'sub': case 'builtin-sub': s = 'Sub '; break;
      case 'function': case 'builtin-function': s = 'Function '; break;
      case 'event': s = 'Event '; break;
      case 'constant': case 'builtin-constant': s = 'Const '; break;
      case 'property': s = 'Property '; break;
      case 'record': s = 'Type '; break;
      default: break;
    }
    if (this.container !== null && (this.kind === 'method' || this.kind === 'property' || this.kind === 'field')) s += this.container + '.';
    s += this.name;
    const ps = this.parameters;
    if (ps !== null) {
      s += '(' + ps.map((p) => {
        let t = p.optional ? 'Optional ' : '';
        if (p.passing === 'ByVal') t += 'ByVal ';
        else if (p.passing === 'ByRef') t += 'ByRef ';
        t += p.name;
        if (p.passing === 'array') t += '()';
        t += ' As ' + (p.passing === 'array' && p.type.endsWith('()') ? p.type.substring(0, p.type.length - 2) : p.type);
        if (p.defaultValue !== null) t += ' = ' + display(p.defaultValue);
        return t;
      }).join(', ') + ')';
    }
    if (this.type !== null) s += ' As ' + this.type;
    if (this.value !== null) s += ' = ' + display(this.value);
    return s;
  }

  toString(): string {
    return this.signature;
  }
}

function display(v: ScriptValue): string {
  switch (v.type) {
    case ScriptScalarType.string: return '"' + (v.stringValue ?? '').replaceAll('"', '""') + '"';
    case ScriptScalarType.boolean: return v.booleanValue ? 'True' : 'False';
    default: return ScriptFormatting.toText(v);
  }
}

/** A `Wait For` event name: an event of the object type (§9.5), resolved against the member lists of the model. @internal */
export class SemanticEventReference {
  constructor(readonly type: string, readonly event: string) {}
}

// ───────────────────────────── the built-in names (§16.7) ─────────────────────────────

const L1 = ScriptValue.long(1);
const L0 = ScriptValue.long(0);
const LM1 = ScriptValue.long(-1);

function P(name: string, type: string, optional = false, defaultValue: ScriptValue | null = null): ScriptSemanticParameter {
  return { name, type, passing: null, optional, defaultValue };
}

function F(name: string, type: string | null, ...parameters: ScriptSemanticParameter[]): ScriptSemanticSymbol {
  return new ScriptSemanticSymbol(name, 'builtin-function', { type, parameters });
}

/** `builtins()` in the order of §16.7. */
const BUILTINS: readonly ScriptSemanticSymbol[] = Object.freeze([
  F('Len', 'Long', P('s', 'String')),
  F('Left$', 'String', P('s', 'String'), P('n', 'Long')),
  F('Right$', 'String', P('s', 'String'), P('n', 'Long')),
  F('Mid$', 'String', P('s', 'String'), P('start', 'Long'), P('length', 'Long', true)),
  F('InStr', 'Long', P('start', 'Long', true, L1), P('s', 'String'), P('find', 'String')),
  F('InStrRev', 'Long', P('s', 'String'), P('find', 'String'), P('start', 'Long', true, LM1)),
  F('UCase$', 'String', P('s', 'String')),
  F('LCase$', 'String', P('s', 'String')),
  F('Trim$', 'String', P('s', 'String')),
  F('LTrim$', 'String', P('s', 'String')),
  F('RTrim$', 'String', P('s', 'String')),
  F('Space$', 'String', P('n', 'Long')),
  F('String$', 'String', P('n', 'Long'), P('c', 'scalar')),
  F('Replace', 'String', P('s', 'String'), P('find', 'String'), P('repl', 'String'), P('start', 'Long', true, L1), P('count', 'Long', true, LM1)),
  F('Asc', 'Long', P('s', 'String')),
  F('Chr$', 'String', P('n', 'Long')),
  F('Str$', 'String', P('x', 'numeric')),
  F('Val', 'Double', P('s', 'String')),
  F('Hex$', 'String', P('n', 'Long')),
  F('Oct$', 'String', P('n', 'Long')),
  F('Abs', 'numeric', P('x', 'numeric')),
  F('Sgn', 'Integer', P('x', 'numeric')),
  F('Int', 'numeric', P('x', 'numeric')),
  F('Fix', 'numeric', P('x', 'numeric')),
  F('Round', 'numeric', P('x', 'numeric'), P('digits', 'Long', true, L0)),
  F('Sqr', 'Double', P('x', 'Double')),
  F('Sin', 'Double', P('x', 'Double')),
  F('Cos', 'Double', P('x', 'Double')),
  F('Tan', 'Double', P('x', 'Double')),
  F('Atn', 'Double', P('x', 'Double')),
  F('Log', 'Double', P('x', 'Double')),
  F('Exp', 'Double', P('x', 'Double')),
  F('CByte', 'Byte', P('x', 'scalar')),
  F('CInt', 'Integer', P('x', 'scalar')),
  F('CLng', 'Long', P('x', 'scalar')),
  F('CSng', 'Single', P('x', 'scalar')),
  F('CDbl', 'Double', P('x', 'scalar')),
  F('CBool', 'Boolean', P('x', 'scalar')),
  F('CStr', 'String', P('x', 'scalar')),
  F('Rnd', 'Single'),
  F('LBound', 'Long', P('a', 'array'), P('d', 'Long', true, L1)),
  F('UBound', 'Long', P('a', 'array'), P('d', 'Long', true, L1)),
  F('LoadCharacter', 'Character', P('id', 'String')),
  F('HostCharacter', 'Character', P('name', 'String')),
  F('HostObject', null, P('name', 'String')),
  F('LoadResource', 'Resource', P('id', 'String')),
  F('LoadResString', 'String', P('id', 'String')),
  new ScriptSemanticSymbol('Randomize', 'builtin-sub', { parameters: [P('seed', 'Long', true)] }),
  new ScriptSemanticSymbol('Pi', 'builtin-constant', { type: 'Double' }),
  new ScriptSemanticSymbol('vbCrLf', 'builtin-constant', { type: 'String' }),
  new ScriptSemanticSymbol('vbLf', 'builtin-constant', { type: 'String' }),
  new ScriptSemanticSymbol('vbTab', 'builtin-constant', { type: 'String' }),
  new ScriptSemanticSymbol('Err', 'builtin-object'),
  ...['Byte', 'Integer', 'Long', 'Single', 'Double', 'Boolean', 'String', 'Character', 'Resource']
    .map((t) => new ScriptSemanticSymbol(t, 'builtin-type')),
]);

const trimDollars = (s: string): string => s.replace(/\$+$/, '');
const BUILTIN_BY_NAME = new Map(BUILTINS.map((b) => [ASCII.upper(trimDollars(b.name)), b]));

const ERR_MEMBERS: readonly ScriptSemanticSymbol[] = Object.freeze([
  new ScriptSemanticSymbol('Number', 'property', { type: 'Long', container: 'Err', writable: false }),
  new ScriptSemanticSymbol('Description', 'property', { type: 'String', container: 'Err', writable: false }),
  new ScriptSemanticSymbol('Source', 'property', { type: 'String', container: 'Err', writable: false }),
  new ScriptSemanticSymbol('Clear', 'method', { container: 'Err', parameters: [], isRequest: false }),
  new ScriptSemanticSymbol('Raise', 'method', {
    container: 'Err', parameters: [P('number', 'Long'), P('source', 'String', true), P('description', 'String', true)], isRequest: false,
  }),
]);

function member(m: ObjectMember, container: string): ScriptSemanticSymbol {
  const kind: ScriptSemanticSymbolKind = m.kind === 'method' ? 'method' : m.kind === 'function' ? 'function' : 'property';
  return new ScriptSemanticSymbol(m.name, kind, {
    container,
    type: m.valueType?.name ?? null,
    parameters: m.kind === 'property' ? null : m.parameters.map((p) => P(p.name, p.type.name, p.isOptional, p.defaultValue ?? null)),
    writable: m.kind === 'property' ? m.isWritable : null,
    isRequest: m.kind === 'method' ? m.isRequest : null,
  });
}

function eventMember(name: string, container: string, parameters: readonly ScriptSemanticParameter[]): ScriptSemanticSymbol {
  return new ScriptSemanticSymbol(name, 'event', { container, parameters });
}

const CHARACTER_MEMBERS: readonly ScriptSemanticSymbol[] = Object.freeze([
  ...MemberCatalog.character.map((m) => member(m, 'Character')),
  ...MemberCatalog.characterEvents.map((e) => eventMember(e, 'Character', [])),
]);

const RESOURCE_MEMBERS: readonly ScriptSemanticSymbol[] = Object.freeze(MemberCatalog.resource.map((m) => member(m, 'Resource')));

/** The built-in names (§11, §12.2, §6.1) and the members of the built-in object types as semantic symbols (§16.7). @internal */
export const SemanticCatalog = {
  builtins: BUILTINS,
  errMembers: ERR_MEMBERS,
  characterMembers: CHARACTER_MEMBERS,
  resourceMembers: RESOURCE_MEMBERS,

  /** The built-in name a written name denotes (with or without `$`, ignoring case), or undefined. */
  builtin(written: string): ScriptSemanticSymbol | undefined {
    return BUILTIN_BY_NAME.get(ASCII.upper(trimDollars(written)));
  },

  errMember(name: string): ScriptSemanticSymbol | undefined {
    return ERR_MEMBERS.find((m) => ASCII.equalsIgnoringCase(m.name, name));
  },

  /** The members and then the events of a described interface, in the order of its description. */
  interfaceMembers(description: ScriptInterfaceDescription): readonly ScriptSemanticSymbol[] {
    const type = ObjectType.host(description.name, description);
    const list: ScriptSemanticSymbol[] = [];
    for (const m of description.members) {
      const found = MemberCatalog.find(type, m.name);
      if (found !== undefined) list.push(member(found, description.name));
    }
    for (const e of description.events) {
      list.push(eventMember(e.name, description.name, e.parameters.map((p) => P(p.name, ScalarType.of(p.type).name))));
    }
    return Object.freeze(list);
  },

  /** The member symbol of a resolved object member, from the member lists of the model. */
  memberSymbol(m: ObjectMember, members: ReadonlyMap<string, readonly ScriptSemanticSymbol[]>): ScriptSemanticSymbol | undefined {
    const container = m.owner === 'character' ? 'Character' : m.owner === 'resource' ? 'Resource' : (m.interface ?? '');
    return members.get(ASCII.upper(container))?.find((s) => s.kind !== 'event' && ASCII.equalsIgnoringCase(s.name, m.name));
  },
} as const;
