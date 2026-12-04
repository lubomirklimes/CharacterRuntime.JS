// Translated from CharacterRuntime.NET (MIT).

import { ScriptScalarType, ScriptValue, isNumericType, scalarTypeName } from '../values/script-value.js';
import { ScriptConversions } from '../values/value-contracts.js';
import { ScriptDiagnostic, ScriptDiagnosticCodes } from '../syntax/script-diagnostic.js';
import { Keywords } from '../syntax/script-token.js';
import { ASCII, caseKey, SourceSpan } from '../syntax/source-text.js';
import { TypeFacts } from './bound-types.js';
import { jsonMember, parseStrictJson, StrictJsonFailure, type StrictJson } from './strict-json.js';

/**
 * What validation resolves a script against (CharacterScript.md §10.1, §16.3): characters with their animation and state names,
 * resources, host interface descriptions, host character bindings and host object bindings. A member left undefined is *not checked*
 * (its names produce no resolution diagnostics); an empty list means "none exist".
 */
export interface ScriptEnvironment {
  /** Characters a script may load with `LoadCharacter` (§8.1). */
  readonly characters?: readonly ScriptCharacterDescription[];
  /** Resources for `LoadResource` and `LoadResString` (§10.3); several entries may share an id (language variants). */
  readonly resources?: readonly ScriptResourceDescription[];
  /** Host interface descriptions (§10.2). When undefined, host members are reported as unchecked, never as valid. */
  readonly interfaces?: readonly ScriptInterfaceDescription[];
  /** Names the host binds for `HostCharacter` (§8.1). */
  readonly hostCharacters?: readonly string[];
  /** Objects the host binds for `HostObject` (§10.2) with their interface names. */
  readonly hostObjects?: readonly ScriptHostObjectDescription[];
}

/**
 * A character known to the validator: its id and the names of its animations and states (matched ignoring case, §8.3).
 * `unavailableAnimations` and `unusableStates` name the ones the character lists but cannot play (`unavailable-animation`,
 * `state-unusable`); `isInvalid`: the character exists but cannot be read (`character-invalid`). Ids are compared exactly.
 */
export interface ScriptCharacterDescription {
  readonly id: string;
  readonly animations: readonly string[];
  readonly states: readonly string[];
  readonly unavailableAnimations?: readonly string[];
  readonly unusableStates?: readonly string[];
  readonly isInvalid?: boolean;
}

/** A resource known to the validator (CharacterPack.md §5.5): id, media type, language (undefined: neutral) and declared duration. */
export interface ScriptResourceDescription {
  readonly id: string;
  readonly type: string;
  readonly language?: string;
  readonly durationMs?: number;
}

/** A host object binding: the `HostObject` name and the interface name of the bound object. */
export interface ScriptHostObjectDescription {
  readonly name: string;
  readonly interface: string;
}

/** The kinds of host interface members (§10.2). */
export type ScriptInterfaceMemberKind = 'sub' | 'function' | 'property';

/** A parameter of a host member or event: by value always (§7.4 host boundary), scalar, optionally with a default. */
export interface ScriptInterfaceParameter {
  readonly name: string;
  readonly type: ScriptScalarType;
  readonly defaultValue?: ScriptValue;
}

/**
 * A member of a host interface (§10.2): `type` is the result type of a function or the type of a property; `isWritable` marks a
 * `readwrite` property; `isOptional`: the member may be absent from a host (error 438).
 */
export interface ScriptInterfaceMember {
  readonly name: string;
  readonly kind: ScriptInterfaceMemberKind;
  readonly parameters: readonly ScriptInterfaceParameter[];
  readonly type?: ScriptScalarType;
  readonly isWritable?: boolean;
  readonly isOptional?: boolean;
}

/** An event of a host interface (§10.2). */
export interface ScriptInterfaceEvent {
  readonly name: string;
  readonly parameters: readonly ScriptInterfaceParameter[];
}

/** The result of creating or reading an interface description: the description, or undefined with `interface-invalid` diagnostics. */
export interface ScriptInterfaceResult {
  readonly description: ScriptInterfaceDescription | undefined;
  readonly diagnostics: readonly ScriptDiagnostic[];
}

function isAsciiLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

function invalid(problem: string): ScriptDiagnostic {
  return new ScriptDiagnostic(ScriptDiagnosticCodes.interfaceInvalid, 'error', SourceSpan.origin,
    `Invalid interface description: ${problem} (CharacterScript.md §10.2).`);
}

/**
 * A host interface description (CharacterScript.md §10.2): the interface name (a type name in scripts), its members and events.
 * Created only through `fromJson` or `create`, which refuse invalid descriptions with `interface-invalid` diagnostics (a `ByRef`
 * parameter, more than 16 parameters, a non-scalar type, duplicate names, …).
 */
export class ScriptInterfaceDescription {
  /** Parameters of one member or event (§17, host call arguments). */
  static readonly maxParameters = 16;

  private constructor(
    readonly name: string,
    readonly members: readonly ScriptInterfaceMember[],
    readonly events: readonly ScriptInterfaceEvent[],
  ) {}

  member(name: string): ScriptInterfaceMember | undefined {
    return this.members.find((m) => ASCII.equalsIgnoringCase(m.name, name));
  }

  event(name: string): ScriptInterfaceEvent | undefined {
    return this.events.find((e) => ASCII.equalsIgnoringCase(e.name, name));
  }

  /** Validates a description built in code; `description` is undefined with `interface-invalid` diagnostics when it is not valid. */
  static create(name: string, members: readonly ScriptInterfaceMember[], events: readonly ScriptInterfaceEvent[]): ScriptInterfaceResult {
    const problems: string[] = [];
    checkName(name, 'interface', problems, true);
    const memberNames = new Set<string>();
    for (const m of members) {
      checkName(m.name, `member '${m.name}'`, problems, false);
      if (memberNames.has(caseKey(m.name))) problems.push(`member '${m.name}' is declared twice`);
      memberNames.add(caseKey(m.name));
      if (m.kind === 'property') {
        if (m.parameters.length > 0) problems.push(`property '${m.name}' cannot have parameters`);
        if (m.type === undefined) problems.push(`property '${m.name}' needs a type`);
      } else {
        if (m.kind === 'function' && m.type === undefined) problems.push(`function '${m.name}' needs a result type`);
        if (m.kind === 'sub' && m.type !== undefined) problems.push(`sub '${m.name}' cannot return a value`);
        if (m.isWritable === true) problems.push(`member '${m.name}' is not a property`);
        checkParameters(m.parameters, `member '${m.name}'`, problems);
      }
    }
    const eventNames = new Set<string>();
    for (const e of events) {
      checkName(e.name, `event '${e.name}'`, problems, false);
      if (eventNames.has(caseKey(e.name))) problems.push(`event '${e.name}' is declared twice`);
      eventNames.add(caseKey(e.name));
      checkParameters(e.parameters, `event '${e.name}'`, problems);
      if (e.parameters.some((p) => p.defaultValue !== undefined)) problems.push(`event '${e.name}' parameters cannot have defaults`);
    }
    return {
      description: problems.length === 0 ? new ScriptInterfaceDescription(name, members, events) : undefined,
      diagnostics: problems.map(invalid),
    };
  }

  /**
   * Reads the JSON shape of §10.2: `{"interface", "members": [{"name", "kind": "sub"|"function"|"property", "optional", "parameters":
   * [{"name", "type", "default"}], "returns", "type", "access": "read"|"readwrite"}], "events": [{"name", "parameters"}]}`. A parameter
   * marked `"byRef": true` or `"passing": "ByRef"` is refused; unknown members (other than `"description"`) are refused; a key repeated
   * in one object is refused.
   */
  static fromJson(json: string): ScriptInterfaceResult {
    const problems: string[] = [];
    try {
      const root = parseStrictJson(json);
      const result = read(root, problems);
      if (problems.length === 0 && result !== undefined) return ScriptInterfaceDescription.create(result.name, result.members, result.events);
    } catch (error) {
      if (!(error instanceof StrictJsonFailure)) throw error;
      problems.push('the text is not JSON: ' + error.message);
    }
    return { description: undefined, diagnostics: problems.map(invalid) };
  }
}

function checkParameters(parameters: readonly ScriptInterfaceParameter[], owner: string, problems: string[]): void {
  if (parameters.length > ScriptInterfaceDescription.maxParameters) {
    problems.push(`${owner} has ${parameters.length} parameters; at most ${ScriptInterfaceDescription.maxParameters} are allowed (CharacterScript.md §17)`);
  }
  const names = new Set<string>();
  let optionalSeen = false;
  for (const p of parameters) {
    checkName(p.name, `parameter '${p.name}' of ${owner}`, problems, false);
    if (names.has(caseKey(p.name))) problems.push(`${owner} declares parameter '${p.name}' twice`);
    names.add(caseKey(p.name));
    if (p.defaultValue !== undefined && p.defaultValue.type !== p.type) {
      problems.push(`the default of parameter '${p.name}' of ${owner} is not a ${scalarTypeName(p.type)}`);
    }
    if (optionalSeen && p.defaultValue === undefined) problems.push(`parameter '${p.name}' of ${owner} must have a default: it follows an optional parameter`);
    if (p.defaultValue !== undefined) optionalSeen = true;
  }
}

function checkName(name: string, what: string, problems: string[], isType: boolean): void {
  let identifier = name.length > 0 && name.length <= 255 && isAsciiLetter(name.charCodeAt(0));
  for (let i = 1; identifier && i < name.length; i++) {
    const c = name.charCodeAt(i);
    identifier = isAsciiLetter(c) || (c >= 0x30 && c <= 0x39) || c === 0x5f;
  }
  if (!identifier) {
    problems.push(`the name of the ${what} is not an identifier`);
    return;
  }
  if (isType && (Keywords.lookup(name) !== undefined || ASCII.equalsIgnoringCase(name, 'Character') || ASCII.equalsIgnoringCase(name, 'Resource'))) {
    problems.push(`'${name}' cannot name an interface`);
  }
}

function read(root: StrictJson, problems: string[]):
  { name: string; members: ScriptInterfaceMember[]; events: ScriptInterfaceEvent[] } | undefined {
  if (root.kind !== 'object') {
    problems.push('the description is not an object');
    return undefined;
  }
  keys(root, 'description', ['interface', 'members', 'events', 'description'], problems);
  const name = text(root, 'interface', 'the description', problems, true);
  const members: ScriptInterfaceMember[] = [];
  for (const m of array(root, 'members', 'the description', problems)) {
    if (m.kind !== 'object') {
      problems.push('a member is not an object');
      continue;
    }
    const memberName = text(m, 'name', 'a member', problems, true) ?? '';
    const owner = `member '${memberName}'`;
    keys(m, owner, ['name', 'kind', 'optional', 'parameters', 'returns', 'type', 'access', 'description'], problems);
    const kindText = text(m, 'kind', owner, problems, true);
    const kind: ScriptInterfaceMemberKind | undefined =
      kindText === 'sub' ? 'sub' : kindText === 'function' ? 'function' : kindText === 'property' ? 'property' : undefined;
    if (kind === undefined) {
      if (kindText !== undefined) problems.push(`${owner} has kind '${kindText}'; expected sub, function or property`);
      continue;
    }
    const optional = flag(m, 'optional', owner, problems);
    const parameters = readParameters(m, owner, problems, true);
    let type: ScriptScalarType | undefined;
    let writable = false;
    if (kind === 'function') type = typeOf(m, 'returns', owner, problems, true);
    else if (jsonMember(m, 'returns') !== undefined) problems.push(`${owner} is not a function and cannot have 'returns'`);
    if (kind === 'property') {
      type = typeOf(m, 'type', owner, problems, true);
      const access = text(m, 'access', owner, problems, false) ?? 'read';
      if (access !== 'read' && access !== 'readwrite') problems.push(`${owner} has access '${access}'; expected read or readwrite`);
      writable = access === 'readwrite';
      if (jsonMember(m, 'parameters') !== undefined) problems.push(`property '${memberName}' cannot have parameters`);
    } else {
      if (jsonMember(m, 'type') !== undefined) problems.push(`${owner} is not a property and cannot have 'type'`);
      if (jsonMember(m, 'access') !== undefined) problems.push(`${owner} is not a property and cannot have 'access'`);
    }
    members.push({ name: memberName, kind, parameters, type, isWritable: writable, isOptional: optional });
  }
  const events: ScriptInterfaceEvent[] = [];
  for (const e of array(root, 'events', 'the description', problems)) {
    if (e.kind !== 'object') {
      problems.push('an event is not an object');
      continue;
    }
    const eventName = text(e, 'name', 'an event', problems, true) ?? '';
    keys(e, `event '${eventName}'`, ['name', 'parameters', 'description'], problems);
    events.push({ name: eventName, parameters: readParameters(e, `event '${eventName}'`, problems, false) });
  }
  if (name === undefined) return undefined;
  return { name, members, events };
}

function readParameters(owner: StrictJson, what: string, problems: string[], allowDefaults: boolean): ScriptInterfaceParameter[] {
  const result: ScriptInterfaceParameter[] = [];
  for (const p of array(owner, 'parameters', what, problems)) {
    if (p.kind !== 'object') {
      problems.push(`a parameter of ${what} is not an object`);
      continue;
    }
    const name = text(p, 'name', `a parameter of ${what}`, problems, true) ?? '';
    const label = `parameter '${name}' of ${what}`;
    keys(p, label, ['name', 'type', 'default', 'byRef', 'passing', 'description'], problems);
    const byRef = jsonMember(p, 'byRef');
    if (byRef?.kind === 'bool' && byRef.value) problems.push(`${label} is ByRef; host members and events take values only (CharacterScript.md §7.4)`);
    const passing = jsonMember(p, 'passing');
    if (passing !== undefined) {
      const byVal = passing.kind === 'string' && ASCII.equalsIgnoringCase(passing.value, 'ByVal');
      if (!byVal) problems.push(`${label} is not passed ByVal; host members and events take values only (CharacterScript.md §7.4)`);
    }
    const type = typeOf(p, 'type', label, problems, true);
    let defaultValue: ScriptValue | undefined;
    const d = jsonMember(p, 'default');
    if (d !== undefined) {
      if (!allowDefaults) problems.push(`${label} cannot have a default`);
      else if (type !== undefined) defaultValue = readDefault(d, type, label, problems);
    }
    if (type !== undefined) result.push(defaultValue === undefined ? { name, type } : { name, type, defaultValue });
  }
  return result;
}

function readDefault(value: StrictJson, type: ScriptScalarType, label: string, problems: string[]): ScriptValue | undefined {
  if (type === ScriptScalarType.string && value.kind === 'string') return ScriptValue.string(value.value);
  if (type === ScriptScalarType.boolean && value.kind === 'bool') return ScriptValue.boolean(value.value);
  if (isNumericType(type) && value.kind === 'number') {
    let source: ScriptValue | undefined;
    const i = int32(value.raw);
    if (i !== undefined) source = ScriptValue.long(i);
    else source = ScriptValue.double(Number(value.raw));
    if (source !== undefined) {
      try {
        return ScriptConversions.toNumeric(source, type);
      } catch {
        // reported below
      }
    }
  }
  problems.push(`the default of ${label} is not a valid ${scalarTypeName(type)} value`);
  return undefined;
}

/** `JsonElement.TryGetInt32`: an integer spelling (no fraction or exponent) in the Int32 range. */
function int32(raw: string): number | undefined {
  if (!/^-?[0-9]+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= -2147483648 && n <= 2147483647 ? (n === 0 ? 0 : n) : undefined;
}

function keys(element: StrictJson, what: string, allowed: readonly string[], problems: string[]): void {
  if (element.kind !== 'object') return;
  for (const { key } of element.members) if (!allowed.includes(key)) problems.push(`${what} has the unknown member '${key}'`);
}

function text(element: StrictJson, key: string, what: string, problems: string[], required: boolean): string | undefined {
  const value = jsonMember(element, key);
  if (value === undefined) {
    if (required) problems.push(`${what} has no '${key}'`);
    return undefined;
  }
  if (value.kind !== 'string') {
    problems.push(`'${key}' of ${what} is not a string`);
    return undefined;
  }
  return value.value;
}

function flag(element: StrictJson, key: string, what: string, problems: string[]): boolean {
  const value = jsonMember(element, key);
  if (value === undefined) return false;
  if (value.kind === 'bool') return value.value;
  problems.push(`'${key}' of ${what} is not a boolean`);
  return false;
}

function array(element: StrictJson, key: string, what: string, problems: string[]): readonly StrictJson[] {
  const value = jsonMember(element, key);
  if (value === undefined) return [];
  if (value.kind !== 'array') {
    problems.push(`'${key}' of ${what} is not a list`);
    return [];
  }
  return value.items;
}

function typeOf(element: StrictJson, key: string, what: string, problems: string[], required: boolean): ScriptScalarType | undefined {
  const name = text(element, key, what, problems, required);
  if (name === undefined) return undefined;
  const scalar = TypeFacts.scalarFromName(name);
  if (scalar !== undefined) return scalar.scalar;
  problems.push(`'${key}' of ${what} is '${name}'; host members use the scalar types Byte, Integer, Long, Single, Double, Boolean and String (CharacterScript.md §10.2)`);
  return undefined;
}
