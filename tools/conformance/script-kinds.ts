// The fixture kinds of the CharacterScript suite (Conformance.md §13): `script-parse`, `script-validate` and `script-semantic` through
// the public CharacterScript operations (CS §10.1, §16.7), `script-eval` through the headless `ScriptEvalRunner`, and the common input members (source,
// limits, environment). `script-run` is in script-run-session.ts. The runner adds no behavior: it decodes the input, calls the
// implementation and writes down its results in the canonical form.
import {
  CharacterScript, ScriptInterfaceDescription, ScriptLimits, ScriptLimitsOutOfRange, ScriptStatementBudget, ScriptEvalRunner,
  ScriptSemanticModel, isWellFormedText, type ScriptSemanticSymbol, type ScriptDiagnostic, type ScriptEnvironment, type ScriptLimitValues, type ScriptNamedArgument, type ScriptValue,
} from '../../src/basic/index.js';
import { ConformanceError, parse, serialize, type Value } from './canonical.js';
import { fromTyped, toTyped } from './typed-values.js';

export type Obj = { [key: string]: Value };

const encoder = new TextEncoder();

export function isObj(v: Value | undefined): v is Obj {
  return v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v);
}

export function text(o: Obj, key: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new ConformanceError('fixture', `Input member '${key}' (text) is missing.`);
  return v;
}

export function textOrNull(o: Obj, key: string): string | null {
  const v = o[key];
  return typeof v === 'string' ? v : null;
}

export function int(o: Obj, key: string, fallback?: number): number {
  const v = o[key];
  if (typeof v === 'number') return v;
  if (fallback !== undefined && (v === undefined || v === null)) return fallback;
  throw new ConformanceError('fixture', `Input member '${key}' (integer) is missing.`);
}

export function list(o: Obj, key: string): Value[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new ConformanceError('fixture', `Input member '${key}' (list) is missing.`);
  return v;
}

export function listOrEmpty(o: Obj, key: string): Value[] {
  const v = o[key];
  return Array.isArray(v) ? v : [];
}

export function base64(value: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) throw new ConformanceError('fixture', 'Not standard base64.');
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Refuses input members the kind does not define (a fixture error, CF §12.2). */
export function members(input: Obj, kind: string, ...allowed: string[]): void {
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw new ConformanceError('fixture', `'${key}' is not an input member of ${kind}.`);
}

/** The script bytes (CF §13.1): `source` encoded as UTF-8 without a byte-order mark, or the exact bytes of `sourceBase64`. */
export function source(input: Obj): Uint8Array {
  const hasText = 'source' in input, hasBytes = 'sourceBase64' in input;
  if (hasText === hasBytes) throw new ConformanceError('fixture', "A script fixture has exactly one of 'source' and 'sourceBase64'.");
  if (hasText) {
    const s = text(input, 'source');
    if (!isWellFormedText(s)) throw new ConformanceError('fixture', "'source' is not a sequence of Unicode scalar values.");
    return encoder.encode(s);
  }
  try {
    return base64(text(input, 'sourceBase64'));
  } catch (e) {
    if (e instanceof ConformanceError) throw new ConformanceError('fixture', "'sourceBase64' is not standard base64.");
    throw e;
  }
}

const LIMIT_NAMES: Readonly<Record<string, keyof ScriptLimitValues | null>> = {
  scriptSize: 'maxScriptBytes', blockNesting: 'maxBlockNesting', parallelNesting: 'maxParallelNesting', expressionDepth: 'maxExpressionDepth',
  expressionNodes: 'maxExpressionNodes', statements: 'maxStatements', procedures: 'maxProcedures', moduleVariables: 'maxModuleVariables',
  recordTypes: 'maxRecordTypes', recordFields: 'maxRecordFields', parameters: 'maxParameters', arrayElements: 'maxArrayElements',
  storageCells: 'maxStorageCells', stringData: 'maxStringData', callDepth: 'maxCallDepth', statementsPerTime: 'maxStatementsPerTime',
  statementsPerAdvance: null, requestsPerExecution: 'maxRequestsPerExecution', characters: 'maxCharactersPerInstance',
  queuedEvents: 'maxQueuedEvents',
};

/** The host limits of CF §13.1 (each member an integer from 1 to twice the CS §17 default); null for the defaults. */
export function limits(input: Obj): ScriptLimits | null {
  const value = input['limits'];
  if (value === undefined || value === null) return null;
  if (!isObj(value)) throw new ConformanceError('fixture', "'limits' is an object.");
  const changes: Partial<Record<keyof ScriptLimitValues, number>> = {};
  for (const [name, n] of Object.entries(value)) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 2147483647) throw new ConformanceError('fixture', `Limit '${name}' is not a positive integer.`);
    if (!(name in LIMIT_NAMES)) throw new ConformanceError('fixture', `Unknown limit '${name}' (CF §13.1).`);
    const target = LIMIT_NAMES[name];
    if (target === null) {
      if (n > 2 * ScriptStatementBudget.defaultLimit) throw new ConformanceError('fixture', 'A limit is outside 1 … twice its default: statementsPerAdvance');
      continue;
    }
    changes[target!] = n;
  }
  const result = new ScriptLimits(changes);
  try {
    result.validate();
  } catch (e) {
    if (e instanceof ScriptLimitsOutOfRange) throw new ConformanceError('fixture', 'A limit is outside 1 … twice its default: ' + e.limit);
    throw e;
  }
  return result;
}

/** The script host's per-advance budget of CF §13.1 `statementsPerAdvance` (not an instance limit), or the default. */
export function advanceBudget(input: Obj): number {
  const l = input['limits'];
  return isObj(l) && typeof l['statementsPerAdvance'] === 'number' ? l['statementsPerAdvance'] : ScriptStatementBudget.defaultLimit;
}

/** The canonical diagnostic list (CF §13.1): sorted by line, column, code and then severity (ordinal); `script-parse` omits the severity. */
export function diagnostics(list: readonly ScriptDiagnostic[], withSeverity: boolean): Value[] {
  const ordinal = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return list
    .map((d, index) => ({ line: d.span.startLine, column: d.span.startColumn, code: d.code, severity: d.isError ? 'error' : 'warning', index }))
    .sort((x, y) => x.line - y.line || x.column - y.column || ordinal(x.code, y.code) || ordinal(x.severity, y.severity) || x.index - y.index)
    .map((d): Value => (withSeverity ? { code: d.code, severity: d.severity, line: d.line, column: d.column } : { code: d.code, line: d.line, column: d.column }));
}

/** Parse and validate (CS §10.1): the parse diagnostics alone when parsing reports an error, otherwise every diagnostic. */
export function check(input: Obj, environment: ScriptEnvironment | undefined): readonly ScriptDiagnostic[] {
  const parsed = CharacterScript.parse(source(input), limits(input) ?? undefined);
  const tree = parsed.tree;
  return tree !== undefined && !tree.hasErrors ? CharacterScript.validate(tree, environment) : parsed.diagnostics;
}

/** An interface description of a fixture (CS §10.2), through the public JSON reader. */
export function interfaceDescription(value: Value | undefined): ScriptInterfaceDescription {
  if (!isObj(value)) throw new ConformanceError('fixture', 'An interface description is an object.');
  const result = ScriptInterfaceDescription.fromJson(serialize(value));
  if (!result.description) throw new ConformanceError('fixture', 'Invalid interface description: ' + result.diagnostics.map((d) => d.message).join('; '));
  return result.description;
}

function names(o: Obj, key: string): string[] {
  return list(o, key).map((n) => {
    if (typeof n !== 'string') throw new ConformanceError('fixture', `'${key}' lists names.`);
    return n;
  });
}

/** The validation environment of CF §13.3; an absent member is not checked. */
function environment(value: Value | undefined): ScriptEnvironment | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isObj(value)) throw new ConformanceError('fixture', "'environment' is an object.");
  for (const key of Object.keys(value))
    if (!['characters', 'resources', 'interfaces', 'hostCharacters', 'hostObjects'].includes(key))
      throw new ConformanceError('fixture', `Unknown environment member '${key}' (CF §13.3).`);
  const items = <T>(key: string, item: (o: Obj) => T): T[] | undefined => {
    if (!(key in value)) return undefined;
    return list(value, key).map((x) => {
      if (!isObj(x)) throw new ConformanceError('fixture', `An item of '${key}' is not an object.`);
      return item(x);
    });
  };
  const env: {
    -readonly [K in keyof ScriptEnvironment]: ScriptEnvironment[K];
  } = {};
  const characters = items('characters', (c) => ({ id: text(c, 'id'), animations: names(c, 'animations'), states: names(c, 'states') }));
  if (characters) env.characters = characters;
  const resources = items('resources', (r) => {
    const duration = r['durationMs'];
    if (duration !== undefined && duration !== null && (typeof duration !== 'number' || !Number.isInteger(duration)))
      throw new ConformanceError('fixture', "'durationMs' is an integer.");
    const language = textOrNull(r, 'language');
    return {
      id: text(r, 'id'), type: text(r, 'type'), ...(language !== null ? { language } : {}),
      ...(typeof duration === 'number' ? { durationMs: duration } : {}),
    };
  });
  if (resources) env.resources = resources;
  const interfaces = items('interfaces', (i) => interfaceDescription(i));
  if (interfaces) env.interfaces = interfaces;
  if ('hostCharacters' in value) env.hostCharacters = names(value, 'hostCharacters');
  const hostObjects = items('hostObjects', (h) => ({ name: text(h, 'name'), interface: text(h, 'interface') }));
  if (hostObjects) env.hostObjects = hostObjects;
  return env;
}

// ---------------------------------------------------------------- script-parse (CF §13.2)
export function scriptParse(input: Obj): Value {
  members(input, 'script-parse', 'source', 'sourceBase64', 'limits');
  const parsed = CharacterScript.parse(source(input), limits(input) ?? undefined);
  if (parsed.success && parsed.tree) return { tree: parse(parsed.tree.toCanonicalJson()) };
  return { diagnostics: diagnostics(parsed.diagnostics, false) };
}

// ---------------------------------------------------------------- script-validate (CF §13.3)
export function scriptValidate(input: Obj): Value {
  members(input, 'script-validate', 'source', 'sourceBase64', 'limits', 'environment');
  const env = environment(input['environment']);
  return { diagnostics: diagnostics(check(input, env), true) };
}

/** Entry arguments (CF §13.4, §13.5): a list of typed values by position, or an object mapping parameter names to typed values. */
export function entryArguments(value: Value | undefined): { positional?: ScriptValue[]; named?: ScriptNamedArgument[] } {
  if (value === undefined || value === null) return {};
  if (Array.isArray(value)) return { positional: value.map(fromTyped) };
  if (isObj(value)) return { named: Object.keys(value).sort().map((name) => ({ name, value: fromTyped(value[name]) })) };
  throw new ConformanceError('fixture', "'arguments' is a list of typed values or an object of named typed values.");
}

/** The result when `createInstance` or `run` refuses (CF §13.4): the sorted refusal codes. */
export function refused(codes: readonly string[]): Value {
  return { refused: [...codes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) };
}

// ---------------------------------------------------------------- script-eval (CF §13.4)
export function scriptEval(input: Obj): Value {
  members(input, 'script-eval', 'source', 'sourceBase64', 'entry', 'arguments', 'seed', 'limits');
  // Validation first: a script with an error is {"diagnostics": …} as in §13.3; nothing is resolved against an environment.
  const found = check(input, undefined);
  if (found.some((d) => d.isError)) return { diagnostics: diagnostics(found, true) };
  const args = entryArguments(input['arguments']);
  const scriptLimits = limits(input);
  const result = ScriptEvalRunner.run(source(input), {
    entry: 'entry' in input ? text(input, 'entry') : 'Main',
    ...(args.positional ? { positional: args.positional } : {}),
    ...(args.named ? { named: args.named } : {}),
    seed: int(input, 'seed', 0),
    ...(scriptLimits ? { limits: scriptLimits } : {}),
    advanceBudget: advanceBudget(input),
  });
  if (result.diagnostics) return { diagnostics: diagnostics(result.diagnostics, true) };
  if (result.refused) return refused(result.refused);
  if (result.status === undefined) throw new ConformanceError('runner', 'The evaluation has no status.');
  return {
    status: result.status,
    raised: result.raised.map((r) => [r.event, r.arguments.map(toTyped)]),
    errors: result.errors.map((e) => ({ number: e.number, statement: statementOrNull(e.statement), handled: e.handled })),
    error: result.error ? { number: result.error.number, statement: statementOrNull(result.error.statement) } : null,
  };
}

/** A statement id, or null for an error without a statement (CF §13.4: a frame that could not be allocated, CS §12.2). */
function statementOrNull(statement: number | null | undefined): number | null {
  return statement === null || statement === undefined || statement < 0 ? null : statement;
}

// ---------------------------------------------------------------- script-semantic (CF §13.7)
export function scriptSemantic(input: Obj): Value {
  members(input, 'script-semantic', 'source', 'sourceBase64', 'limits', 'environment', 'builtins', 'queries');
  const env = environment(input['environment']);
  const parsed = CharacterScript.parse(source(input), limits(input) ?? undefined);
  if (!parsed.tree) return { diagnostics: diagnostics(parsed.diagnostics, false) };
  const model = CharacterScript.analyze(parsed.tree, env);
  const queries: Value[] = [];
  for (const q of listOrEmpty(input, 'queries')) {
    if (!isObj(q)) throw new ConformanceError('fixture', 'A semantic query is an object.');
    const op = text(q, 'op');
    const offset = () => model.offsetOf(int(q, 'line'), int(q, 'column'));
    switch (op) {
      case 'scope': queries.push({ procedure: model.scopeAt(offset())?.name ?? null }); break;
      case 'visible': queries.push(model.visibleAt(offset()).map((s): Value => ({ name: s.name, kind: s.kind }))); break;
      case 'symbol': {
        const s = model.symbolAt(offset());
        queries.push(s === null ? null : semanticSymbol(s));
        break;
      }
      case 'signature': {
        const h = model.signatureAt(offset());
        queries.push(h === null ? null : { callee: semanticSymbol(h.callee), argument: h.argument });
        break;
      }
      case 'members': {
        const list = model.members(text(q, 'type'));
        queries.push(list === null ? null : list.map(semanticSymbol));
        break;
      }
      default: throw new ConformanceError('fixture', 'Unknown semantic query: ' + op);
    }
  }
  const result: Obj = { complete: model.isComplete, symbols: model.symbols.map(semanticSymbol), queries };
  if (input['builtins'] === true) result['builtins'] = ScriptSemanticModel.builtins.map(semanticSymbol);
  return result;
}

/** A symbol of CF §13.7: always the same 15 members, null where they do not apply. */
function semanticSymbol(s: ScriptSemanticSymbol): Value {
  const d = s.declaration;
  return {
    name: s.name, kind: s.kind, type: s.type, container: s.container, line: d === null ? null : d.startLine,
    column: d === null ? null : d.startColumn, access: s.access, entry: s.isEntry, handler: s.handler,
    parameters: s.parameters === null ? null : s.parameters.map((p): Value => ({
      name: p.name, type: p.type, passing: p.passing, optional: p.optional, default: p.defaultValue === null ? null : toTyped(p.defaultValue),
    })),
    value: s.value === null ? null : toTyped(s.value), withEvents: s.withEvents,
    bounds: s.bounds === null ? null : s.bounds.map((b): Value => [b.lower, b.upper]), writable: s.writable, request: s.isRequest,
  };
}
