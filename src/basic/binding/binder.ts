// Translated from CharacterRuntime.NET (MIT).

import { ScriptDiagnostic, ScriptDiagnosticCodes as Codes, ScriptLimits } from '../syntax/script-diagnostic.js';
import {
  ArgumentNode, BinaryExpression, ConstStatement, DimStatement, EventDeclaration, FunctionProcedure, InvocationExpression,
  LiteralExpression, NameExpression, ParenthesizedExpression, ProcedureDeclaration, TypeDeclaration, UnaryExpression,
  type ArrayBound, type FieldDeclarator, type ParameterDeclaration, type ScriptExpression, type ScriptNode, type VariableDeclarator,
} from '../syntax/script-nodes.js';
import type { ScriptSyntaxTree } from '../syntax/script-syntax-tree.js';
import { ScriptTokenKind, type ScriptSyntaxElement, type ScriptToken } from '../syntax/script-token.js';
import { ASCII, CaseInsensitiveMap, caseKey, SourceSpan } from '../syntax/source-text.js';
import type { ScriptValue } from '../values/script-value.js';
import type { Context, Effects, ProcedureSummary } from './binder-context.js';
import type { BoundExpression, BoundMemberCall, BoundParallel, BoundStatement } from './bound-nodes.js';
import { BoundProgram } from './bound-nodes.js';
import {
  ArrayType, ErrorType, ObjectType, RecordField, RecordType, saturatingAdd, ScalarType, TypeFacts, type ArrayBounds, type BoundType,
} from './bound-types.js';
import { MemberCatalog } from './members.js';
import type { ScriptEnvironment, ScriptHostObjectDescription, ScriptInterfaceDescription } from './script-environment.js';
import {
  ConstantSymbol, EventKind, EventSymbol, ProcedureSymbol, RecordSymbol, VariableSymbol, type ScriptSymbol,
} from './symbols.js';
import type { ScriptFacts } from './script-facts.js';
import { SemanticCatalog } from './semantic-symbols.js';

/** Names of the language that scripts cannot declare (§11, §6.1): built-in functions, constants, `Err` and the built-in object types. */
const BUILTIN_NAMES = new Set([
  'Len', 'Left', 'Right', 'Mid', 'InStr', 'InStrRev', 'UCase', 'LCase', 'Trim', 'LTrim', 'RTrim', 'Space', 'Replace', 'Asc', 'Chr',
  'Str', 'Val', 'Hex', 'Oct', 'Abs', 'Sgn', 'Int', 'Fix', 'Round', 'Sqr', 'Sin', 'Cos', 'Tan', 'Atn', 'Log', 'Exp',
  'CByte', 'CInt', 'CLng', 'CSng', 'CDbl', 'CBool', 'CStr', 'Rnd', 'Randomize', 'LBound', 'UBound',
  'LoadCharacter', 'HostCharacter', 'HostObject', 'LoadResource', 'LoadResString', 'Pi', 'vbCrLf', 'vbLf', 'vbTab', 'Err',
  'Character', 'Resource',
].map(caseKey));

/** Built-ins with an effect on the facts or the environment resolution: a constant using them is never evaluated ahead of order. */
const OBJECT_BUILTINS = new Set(['LoadCharacter', 'HostCharacter', 'HostObject', 'LoadResource', 'LoadResString'].map(caseKey));

/**
 * Dependency chains (records containing records, constants using constants) up to this length are resolved recursively in source order
 * exactly as the reference implementations do; longer chains are resolved dependencies-first so that hostile scripts cannot exhaust
 * the native stack. Constants nested deeper than `MAX_CONSTANT_NESTING` while evaluating are a `constant-error`.
 */
const DEEP_CHAIN = 200;
const MAX_CONSTANT_NESTING = 400;

/** The key of an interned event kind. */
type EventKey = string;

/**
 * Binding and static validation (CharacterScript.md §5–§12, §16.3, §17): resolves every name, type, member and label, inserts every
 * conversion, evaluates constant expressions, checks the static rules and, with an environment, resolves characters, resources and host
 * interfaces. Produces a `BoundProgram` and the static and resolution diagnostics. Never executes script code. This file holds the
 * module-level declarations; statements, expressions, calls and analyses are in the other `binder-*.ts` parts (which extend this class
 * and are loaded by `character-script-validate.ts`).
 *
 * Members are public for the other parts of the binder only: the binder is internal.
 * @internal
 */
export class Binder {
  readonly limits: ScriptLimits;
  /**
   * The storage limits of the static checks are always the defaults (§17, §17.1): a host's lowered or raised storage limits apply at
   * `createInstance` (`limit-exceeded`) and at run time (error 7).
   */
  static readonly staticStorage = ScriptLimits.default;
  readonly diagnostics: ScriptDiagnostic[] = [];

  readonly module = new CaseInsensitiveMap<ScriptSymbol>();
  readonly moduleVariables: VariableSymbol[] = [];
  readonly staticVariables: VariableSymbol[] = [];
  readonly records: RecordType[] = [];
  readonly recordStates = new Map<RecordType, number>();
  /** Strongly connected components of the record containment graph (for `recursive-type`). */
  recordComponents: Map<RecordType, number> | undefined;
  readonly procedures: ProcedureSymbol[] = [];
  readonly events: EventSymbol[] = [];
  readonly constants: ConstantSymbol[] = [];
  readonly hostTypes = new CaseInsensitiveMap<ObjectType>();
  readonly eventKinds = new Map<VariableSymbol, Map<EventKey, EventKind>>();
  /** The event kinds in order of creation. */
  readonly eventKindOrder: EventKind[] = [];
  readonly handlers = new Map<EventKind, ProcedureSymbol>();
  readonly statementsById = new Map<number, BoundStatement>();
  uncheckedMembers = false;
  /**
   * True while binding a `Const` value, a declared array bound or an `Optional` default: the only places where a failing constant
   * expression is `constant-error`; elsewhere it is evaluated, and fails, at run time.
   */
  constantContext = false;
  constantNesting = 0;
  /** Fixed-size array types already reported as invalid (more than 8 dimensions): indexing them gives no follow-on. */
  readonly invalidArrays = new Set<ArrayType>();
  readonly observed = new Set<EventKind>();

  /** The statement being bound (for the statement id of diagnostics). */
  currentStatement: ScriptNode | undefined;
  /** The procedure being bound; undefined at module level. */
  proc: ProcedureSymbol | undefined;

  // statements
  contexts: Context[] = [];
  readonly procedureEffects = new Map<ProcedureSymbol, Effects>();
  readonly forChecks: { variable: VariableSymbol; context: Context }[] = [];
  readonly parallels: { block: BoundParallel; branches: Effects[] }[] = [];
  readonly waits: { kind: EventKind; at: ScriptNode }[] = [];
  readonly locals: VariableSymbol[] = [];
  procEffects: Effects | undefined;
  withSlots = 0;

  // analysis
  readonly requestChecks: { call: BoundMemberCall; statement: ScriptNode | undefined }[] = [];
  readonly setSources = new Map<VariableSymbol, BoundExpression[]>();
  readonly sourceUnknown = new Set<VariableSymbol>();
  readonly summaries = new Map<ProcedureSymbol, ProcedureSummary>();

  // facts (CharacterPack.md §12.2): lists in order of first appearance, each value once
  readonly loadCharacterIds = new Set<string>();
  readonly loadResourceIds = new Set<string>();
  readonly loadResStringIds = new Set<string>();
  readonly hostCharacterNames = new Set<string>();
  readonly hostObjects: ScriptHostObjectDescription[] = [];
  readonly hostObjectKeys = new Set<string>();

  /**
   * Resolutions recorded for the semantic model (§16.7): identifier token offset → the symbol, field, member, label or built-in it refers
   * to. Undefined when binding for validation or execution, so that the recording costs nothing there.
   */
  references: Map<number, unknown> | undefined;

  constructor(readonly tree: ScriptSyntaxTree, readonly env: ScriptEnvironment | undefined) {
    this.limits = tree.limits;
  }

  /** Records the resolution of an identifier for the semantic model (§16.7); nothing when not analyzing or unresolved. */
  note(token: ScriptToken, target: unknown): void {
    if (this.references !== undefined && target !== undefined && target !== null) this.references.set(token.offset, target);
  }

  /** Records a built-in name (§16.7 `builtins()`) the identifier denotes, if it denotes one. */
  noteBuiltin(token: ScriptToken, name: string): void {
    if (this.references === undefined) return;
    const builtin = SemanticCatalog.builtin(name);
    if (builtin !== undefined) this.references.set(token.offset, builtin);
  }

  facts(): ScriptFacts {
    return {
      versionMajor: this.tree.root.version?.major,
      versionMinor: this.tree.root.version?.minor,
      entries: this.procedures.filter((p) => p.isEntry).map((p) => ({
        name: p.name,
        parameters: p.parameters.map((x) => ({
          name: x.name,
          type: x.type instanceof ScalarType ? x.type.scalar : ScalarType.long.scalar,
          isByRef: x.passing === 'byRef',
          isOptional: x.isOptional,
          defaultValue: x.defaultValue,
        })),
      })),
      characterIds: [...this.loadCharacterIds],
      resourceIds: [...this.loadResourceIds],
      resStringIds: [...this.loadResStringIds],
      hostCharacters: [...this.hostCharacterNames],
      hostObjects: this.hostObjects.map((h) => ({ name: h.name, interface: h.interface })),
      events: this.events.map((e) => ({
        name: e.name,
        parameters: e.parameters.map((x) => ({ name: x.name, type: x.type.scalar, isByRef: false, isOptional: false, defaultValue: undefined })),
      })),
      observedEvents: this.eventKindOrder.filter((k) => this.observed.has(k)).map((k) => ({
        variable: k.source.name, event: k.event, hasHandler: this.handlers.has(k),
      })),
    };
  }

  run(): BoundProgram {
    this.declareModule();
    this.preEvaluateDeepConstants(this.constants, undefined);
    for (const r of this.recordOrder()) this.resolveRecord(r);
    this.resolveModuleVariables();
    for (const c of this.constants) this.evaluateConstant(c);
    for (const e of this.events) this.resolveEvent(e);
    for (const p of this.procedures) this.resolveSignature(p);
    for (const p of this.procedures) this.resolveHandler(p);
    for (const p of this.procedures) this.bindProcedure(p);
    this.analyze();
    this.checkStaticLimits();
    return new BoundProgram(
      this.tree, this.moduleVariables, this.staticVariables, this.procedures, this.records, this.events,
      this.eventKindOrder.filter((k) => this.observed.has(k)), this.handlers, this.moduleCellCount(),
      this.diagnostics.some((d) => d.isError) || this.tree.hasErrors, this.uncheckedMembers, this.statementsById);
  }

  // ───────────────────────────── diagnostics ─────────────────────────────

  report(code: string, at: ScriptSyntaxElement | SourceSpan, message: string, related: readonly SourceSpan[] = []): void {
    const span = at instanceof SourceSpan ? at : at.span;
    this.diagnostics.push(new ScriptDiagnostic(code, 'error', span, message, Binder.statementIdOf(this.currentStatement), related));
  }

  warn(code: string, at: ScriptSyntaxElement | SourceSpan, message: string): void {
    const span = at instanceof SourceSpan ? at : at.span;
    this.diagnostics.push(new ScriptDiagnostic(code, 'warning', span, message, Binder.statementIdOf(this.currentStatement)));
  }

  static statementIdOf(node: ScriptNode | undefined): number | undefined {
    for (let n = node; n !== undefined; n = n.parent) if (n.statementId >= 0) return n.statementId;
    return undefined;
  }

  // ───────────────────────────── names ─────────────────────────────

  static isBuiltinName(name: string): boolean {
    return BUILTIN_NAMES.has(caseKey(name));
  }

  /** Declares a module-level name (§5.1: unique per scope). */
  declareModuleName(name: ScriptToken, symbol: ScriptSymbol): boolean {
    if (Binder.isBuiltinName(name.text)) {
      this.report(Codes.duplicateDeclaration, name, `'${name.text}' is a built-in name and cannot be declared (CharacterScript.md §4.3).`);
      return false;
    }
    const existing = this.module.get(name.text);
    if (existing !== undefined) {
      this.report(Codes.duplicateDeclaration, name, `'${name.text}' is already declared in this module (CharacterScript.md §5.1).`, [existing.span]);
      return false;
    }
    this.module.set(name.text, symbol);
    return true;
  }

  /** Declares a procedure-level name: unique in the procedure and not repeating a module-level name (§5.1 `shadowed-name`). */
  declareLocalName(p: ProcedureSymbol, name: ScriptToken, symbol: ScriptSymbol): boolean {
    if (Binder.isBuiltinName(name.text)) {
      this.report(Codes.duplicateDeclaration, name, `'${name.text}' is a built-in name and cannot be declared (CharacterScript.md §4.3).`);
      return false;
    }
    const outer = this.module.get(name.text);
    if (outer !== undefined) {
      this.report(Codes.shadowedName, name, `'${name.text}' repeats a module-level name; choose another name (CharacterScript.md §5.1).`, [outer.span]);
      return false;
    }
    const existing = p.scope.get(name.text);
    if (existing !== undefined) {
      this.report(Codes.duplicateDeclaration, name, `'${name.text}' is already declared in this procedure (CharacterScript.md §5.1).`, [existing.span]);
      return false;
    }
    p.scope.set(name.text, symbol);
    return true;
  }

  lookup(name: string): ScriptSymbol | undefined {
    if (this.proc !== undefined) {
      const local = this.proc.scope.get(name);
      if (local !== undefined) return local;
    }
    return this.module.get(name);
  }

  // ───────────────────────────── module declarations ─────────────────────────────

  private declareModule(): void {
    for (const member of this.tree.root.members) {
      this.currentStatement = member;
      if (member instanceof TypeDeclaration) {
        const record = new RecordType(member.name.text, member, this.records.length);
        if (this.records.length === this.limits.maxRecordTypes) {
          this.report(Codes.limitExceeded, member.name, `At most ${this.limits.maxRecordTypes} record types are allowed (CharacterScript.md §17).`);
        }
        this.records.push(record);
        this.declareModuleName(member.name, new RecordSymbol(member.name.text, member.name.span, record));
      } else if (member instanceof ProcedureDeclaration) {
        const procedure = new ProcedureSymbol(member.name.text, member.name.span, member);
        if (this.procedures.length === this.limits.maxProcedures) {
          this.report(Codes.limitExceeded, member.name, `At most ${this.limits.maxProcedures} procedures are allowed (CharacterScript.md §17).`);
        }
        this.procedures.push(procedure);
        this.declareModuleName(member.name, procedure);
      } else if (member instanceof EventDeclaration) {
        const ev = new EventSymbol(member.name.text, member.name.span, member);
        this.events.push(ev);
        this.declareModuleName(member.name, ev);
      } else if (member instanceof ConstStatement) {
        for (const d of member.constants) {
          const constant = new ConstantSymbol(d.name.text, d.name.span, d, undefined);
          this.constants.push(constant);
          this.declareModuleName(d.name, constant);
        }
      } else if (member instanceof DimStatement) {
        for (const v of member.variables) {
          const variable = new VariableSymbol(v.name.text, v.name.span, 'module', ErrorType.instance, undefined, v);
          variable.isWithEvents = member.withEvents;
          if (this.moduleVariables.length === this.limits.maxModuleVariables) {
            this.report(Codes.limitExceeded, v.name, `At most ${this.limits.maxModuleVariables} module variables are allowed (CharacterScript.md §17).`);
          }
          variable.slot = this.moduleVariables.length;
          this.moduleVariables.push(variable);
          this.declareModuleName(v.name, variable);
        }
      }
    }
    this.currentStatement = undefined;
  }

  private resolveModuleVariables(): void {
    for (const v of this.moduleVariables) {
      const d = v.declaration as VariableDeclarator;
      this.currentStatement = d.parent;
      v.type = this.declaredType(d.name, d.typeName, d.bounds);
      if (v.isWithEvents) this.checkWithEventsType(v, d);
    }
    this.currentStatement = undefined;
  }

  /** `Dim WithEvents x As T`: T is `Character` or a host interface type with events (§5.1, §9.5). */
  private checkWithEventsType(v: VariableSymbol, d: VariableDeclarator): void {
    if (v.type.isLenient) return;
    if (v.type instanceof ObjectType && v.type.kind === 'character') return;
    if (v.type instanceof ObjectType && v.type.kind === 'host') {
      const i = v.type.interface;
      if (i !== undefined && i.events.length === 0) {
        this.report(Codes.typeMismatch, d.typeName ?? d.name, `WithEvents needs an interface with events; '${v.type.name}' has none (CharacterScript.md §9.5).`);
      }
      return;
    }
    this.report(Codes.typeMismatch, d.typeName ?? d.name,
      'WithEvents variables have the type Character or a host interface type with events (CharacterScript.md §5.1, §9.5).');
  }

  // ───────────────────────────── types ─────────────────────────────

  /** The type named by `As T` (§6.1); `missing-type` when there is no `As` clause (§5.1). */
  resolveType(name: ScriptToken, typeName: ScriptToken | undefined): BoundType {
    if (typeName === undefined) {
      this.report(Codes.missingType, name, `'${name.text}' needs an explicit type: add 'As Type' (CharacterScript.md §5.1).`);
      return ErrorType.instance;
    }
    if (typeName.isKeyword) {
      const scalar = TypeFacts.scalarFromKeyword(typeName.kind);
      if (scalar !== undefined) return scalar;
      this.report(Codes.unknownType, typeName, `'${typeName.text}' is not a type (CharacterScript.md §6.1).`);
      return ErrorType.instance;
    }
    const text = typeName.text;
    if (ASCII.equalsIgnoringCase(text, 'Character')) { this.noteBuiltin(typeName, 'Character'); return ObjectType.character; }
    if (ASCII.equalsIgnoringCase(text, 'Resource')) { this.noteBuiltin(typeName, 'Resource'); return ObjectType.resource; }
    const symbol = this.module.get(text);
    if (symbol !== undefined) {
      if (symbol instanceof RecordSymbol) {
        this.note(typeName, symbol);
        this.resolveRecord(symbol.type);
        return symbol.type;
      }
      this.report(Codes.unknownType, typeName, `'${text}' is not a type (CharacterScript.md §6.1).`, [symbol.span]);
      return ErrorType.instance;
    }
    if (Binder.isBuiltinName(text) || this.proc?.scope.get(text) !== undefined) {
      this.report(Codes.unknownType, typeName, `'${text}' is not a type (CharacterScript.md §6.1).`);
      return ErrorType.instance;
    }
    return this.hostType(typeName);
  }

  /**
   * Any other name is a host interface type (§10.2): when the environment lists interface descriptions (even none) one must describe it,
   * else `unknown-type`; when it lists none the type is unchecked (`unchecked-member`).
   */
  private hostType(typeName: ScriptToken): BoundType {
    const known = this.hostTypes.get(typeName.text);
    if (known !== undefined) return known;
    let description: ScriptInterfaceDescription | undefined;
    const interfaces = this.env?.interfaces;
    if (interfaces !== undefined) {
      description = interfaces.find((i) => ASCII.equalsIgnoringCase(i.name, typeName.text));
      if (description === undefined) {
        this.report(Codes.unknownType, typeName,
          `'${typeName.text}' is neither a type of the language, a record type nor an interface the environment describes (CharacterScript.md §6.1, §10.2).`);
        return ErrorType.instance;
      }
    }
    const type = ObjectType.host(typeName.text, description);
    this.hostTypes.set(typeName.text, type);
    return type;
  }

  /** The type of a declared variable or field: the element type, or a fixed-size array with constant bounds, or a dynamic array (§5.2). */
  declaredType(name: ScriptToken, typeName: ScriptToken | undefined, bounds: readonly ArrayBound[] | undefined): BoundType {
    const element = this.resolveType(name, typeName);
    if (bounds === undefined) return element;
    if (bounds.length === 0) return new ArrayType(element, false, undefined);
    return this.fixedArray(element, bounds, name).type;
  }

  /**
   * A fixed-size array type; `oversize` when it exceeds the per-array element limit (reported at the declared name). An invalid array
   * (bounds, more than 8 dimensions, size) has no bounds, so uses of it give no follow-ons.
   */
  fixedArray(element: BoundType, bounds: readonly ArrayBound[], name: ScriptToken): { type: ArrayType; oversize: boolean } {
    if (bounds.length > 8) {
      this.report(Codes.limitExceeded, name, 'An array has at most 8 dimensions (CharacterScript.md §5.2, §17).');
      const invalid = new ArrayType(element, true, undefined);
      this.invalidArrays.add(invalid);
      return { type: invalid, oversize: false };
    }
    const values: ArrayBounds[] = [];
    let valid = true;
    const savedContext = this.constantContext;
    this.constantContext = true;
    for (const b of bounds) {
      let lower = 0;
      if (b.lower !== undefined) {
        const l = this.constantLong(b.lower);
        if (l === undefined) valid = false;
        else lower = l;
      }
      const u = this.constantLong(b.upper);
      if (u === undefined) valid = false;
      const upper = u ?? 0;
      if (valid && upper < lower) {
        this.report(Codes.constantError, b, `The upper bound ${upper} is below the lower bound ${lower} (CharacterScript.md §5.2).`);
        valid = false;
      }
      values.push({ lower, upper });
    }
    this.constantContext = savedContext;
    if (!valid) return { type: new ArrayType(element, true, undefined), oversize: false };
    const type = new ArrayType(element, true, values);
    if (type.elementCount > Binder.staticStorage.maxArrayElements) {
      this.report(Codes.limitExceeded, name,
        `The array has ${type.elementCount} elements; one array may have at most ${Binder.staticStorage.maxArrayElements} (CharacterScript.md §17).`);
      return { type: new ArrayType(element, true, undefined), oversize: true };
    }
    return { type, oversize: false };
  }

  /** A constant expression converted to Long (§5.2 bounds); undefined when it is not valid (reported). */
  private constantLong(expression: ScriptExpression): number | undefined {
    const bound = this.bindValue(expression);
    if (bound.type.isLenient) return undefined;
    if (!bound.type.isNumeric) {
      this.report(Codes.typeMismatch, expression, `An array bound is a number, not ${bound.type.name} (CharacterScript.md §5.2).`);
      return undefined;
    }
    const converted = this.convert(bound, ScalarType.long, expression);
    const value = this.requireConstant(converted, expression);
    return value === undefined ? undefined : (value.longValue ?? 0);
  }

  /** The value of a constant expression (§5.1), or undefined after `constant-required` (or an earlier error). */
  requireConstant(bound: BoundExpression, at: ScriptNode): ScriptValue | undefined {
    if (bound.constant !== undefined) return bound.constant;
    if (!bound.type.isLenient) {
      this.report(Codes.constantRequired, at,
        'A constant expression is required here: literals, constants, operators, Pi and Chr$, Len, Abs, CByte, CInt, CLng, CSng, CDbl (CharacterScript.md §5.1).');
    }
    return undefined;
  }

  // ───────────────────────────── records ─────────────────────────────

  /** The record types a record declaration contains directly (field types that name records of the module). */
  private recordTargets(declaration: TypeDeclaration): RecordType[] {
    const result: RecordType[] = [];
    for (const f of declaration.fields) {
      const t = f.typeName;
      if (t === undefined || t.isKeyword) continue;
      const symbol = this.module.get(t.text);
      if (symbol instanceof RecordSymbol) result.push(symbol.type);
    }
    return result;
  }

  /** The records in the order they are resolved: source order, or dependencies first for deep nesting. */
  private recordOrder(): readonly RecordType[] {
    const graph = dependencyGraph(this.records, (r) => this.recordTargets(r.declaration));
    this.recordComponents = graph.component;
    return graph.maxDepth > DEEP_CHAIN ? graph.order : this.records;
  }

  /** Resolves the fields of a record (§5.3): types, duplicates, recursion (`recursive-type`) and cells (§17.1). */
  resolveRecord(record: RecordType): void {
    if ((this.recordStates.get(record) ?? 0) !== 0) return;
    this.recordStates.set(record, 1);
    const saved = this.currentStatement;
    const savedProc = this.proc;
    this.currentStatement = record.declaration;
    this.proc = undefined;
    const names = new CaseInsensitiveMap<FieldDeclarator>();
    let oversize = false;
    for (const f of record.declaration.fields) {
      const first = names.get(f.name.text);
      if (first !== undefined) {
        this.report(Codes.duplicateDeclaration, f.name, `The record already has a field '${f.name.text}' (CharacterScript.md §5.3).`, [first.name.span]);
        continue;
      }
      names.set(f.name.text, f);
      if (record.fields.length === this.limits.maxRecordFields) {
        this.report(Codes.limitExceeded, f.name, `A record has at most ${this.limits.maxRecordFields} fields (CharacterScript.md §17).`);
      }
      const element = this.fieldElementType(record, f);
      let type: BoundType;
      if (f.bounds !== undefined && !(element instanceof ErrorType)) {
        const fixed = this.fixedArray(element, f.bounds, f.name);
        type = fixed.type;
        oversize = oversize || fixed.oversize;
      } else {
        type = element;
      }
      record.add(new RecordField(f.name.text, record.fields.length, type, f));
    }
    let cells = 0;
    for (const f of record.fields) cells = saturatingAdd(cells, f.type.cells);
    record.cellCount = cells;
    // §16.3: a record over the cell limit is reported at the type name (and each oversize field, above)
    if (cells > Binder.staticStorage.maxStorageCells || oversize) {
      this.report(Codes.limitExceeded, record.declaration.name,
        `A value of this record occupies ${cells} storage cells; at most ${Binder.staticStorage.maxStorageCells} are allowed (CharacterScript.md §17.1).`);
    }
    this.recordStates.set(record, 2);
    this.currentStatement = saved;
    this.proc = savedProc;
  }

  private fieldElementType(record: RecordType, f: FieldDeclarator): BoundType {
    const typeName = f.typeName;
    if (typeName !== undefined && !typeName.isKeyword) {
      const inner = this.module.get(typeName.text);
      if (inner instanceof RecordSymbol) {
        this.note(typeName, inner);
        // §16.3: every field on a cycle (its record type leads back to the field's record) is reported at the field
        if (this.reaches(inner.type, record)) {
          this.report(Codes.recursiveType, f.name,
            `The record '${record.name}' contains itself through the field '${f.name.text}' of type '${inner.name}' (CharacterScript.md §5.3).`);
          return ErrorType.instance;
        }
        this.resolveRecord(inner.type);
        return inner.type;
      }
    }
    return this.resolveType(f.name, f.typeName);
  }

  /**
   * True when the record `from` contains `target` through its fields (directly, nested, or as the element type of a fixed-size array
   * field), judged on the declarations. `from` is a field type of `target`, so this holds exactly when both are one record or lie in
   * one strongly connected component of the containment graph.
   */
  private reaches(from: RecordType, target: RecordType): boolean {
    if (from === target) return true;
    const components = this.recordComponents ?? dependencyGraph(this.records, (r) => this.recordTargets(r.declaration)).component;
    this.recordComponents = components;
    return components.get(from) === components.get(target);
  }

  // ───────────────────────────── constants ─────────────────────────────

  /**
   * Evaluates a `Const` (§5.1): a scalar type, a constant expression converted as for assignment; a cycle or a run-time error during
   * evaluation is `constant-error`.
   */
  evaluateConstant(c: ConstantSymbol): void {
    if (c.state === 2) return;
    if (c.state === 1) {
      this.report(Codes.constantError, c.declaration.name, `The constant '${c.name}' depends on itself (CharacterScript.md §5.1).`);
      return;
    }
    if (this.constantNesting >= MAX_CONSTANT_NESTING) {
      this.report(Codes.constantError, c.declaration.name,
        `The constant '${c.name}' depends on more than ${MAX_CONSTANT_NESTING} nested constants (CharacterScript.md §5.1, §17).`);
      return;
    }
    c.state = 1;
    this.constantNesting++;
    const saved = this.currentStatement;
    const savedProc = this.proc;
    this.currentStatement = c.declaration.parent;
    this.proc = c.procedure;
    let type = this.resolveType(c.declaration.name, c.declaration.typeName);
    if (!type.isLenient && !(type instanceof ScalarType)) {
      this.report(Codes.typeMismatch, c.declaration.typeName!, 'A constant has a scalar type (CharacterScript.md §5.1).');
      type = ErrorType.instance;
    }
    c.type = type;
    const savedContext = this.constantContext;
    this.constantContext = true;
    const value = this.bindValue(c.declaration.value);
    if (!type.isLenient) {
      const converted = this.convertAssignment(value, type, c.declaration.value, "the constant's value");
      c.value = this.requireConstant(converted, c.declaration.value);
    }
    this.constantContext = savedContext;
    this.currentStatement = saved;
    this.proc = savedProc;
    this.constantNesting--;
    c.state = 2;
  }

  /**
   * When constants form a dependency chain deeper than `DEEP_CHAIN`, evaluates the ones whose values are pure constant expressions
   * dependencies-first, so that the recursive evaluation stays shallow. Shorter chains are left to the normal order (identical results).
   */
  preEvaluateDeepConstants(constants: readonly ConstantSymbol[], procedure: ProcedureSymbol | undefined): void {
    if (constants.length <= DEEP_CHAIN) return;
    const savedProc = this.proc;
    this.proc = procedure;
    const own = new Set(constants);
    const dependencies = new Map<ConstantSymbol, ConstantSymbol[]>();
    const pure = new Map<ConstantSymbol, boolean>();
    for (const c of constants) {
      const names: string[] = [];
      const isPure = pureConstantExpression(c.declaration.value, names);
      const deps: ConstantSymbol[] = [];
      let resolvable = isPure;
      for (const n of names) {
        const symbol = this.lookup(n);
        if (symbol instanceof ConstantSymbol) {
          if (own.has(symbol)) deps.push(symbol);
        } else if (symbol instanceof ProcedureSymbol || (symbol === undefined && OBJECT_BUILTINS.has(caseKey(n)))) {
          resolvable = false;
        }
      }
      dependencies.set(c, deps);
      pure.set(c, resolvable);
    }
    const graph = dependencyGraph(constants, (c) => dependencies.get(c) ?? []);
    if (graph.maxDepth <= DEEP_CHAIN) {
      this.proc = savedProc;
      return;
    }
    const ready = new Set<ConstantSymbol>();
    for (const c of graph.order) {
      const deps = dependencies.get(c) ?? [];
      const cyclic = graph.cyclic.has(c);
      if (!pure.get(c) || cyclic || !deps.every((d) => ready.has(d))) continue;
      ready.add(c);
    }
    this.proc = savedProc;
    for (const c of graph.order) if (ready.has(c)) this.evaluateConstant(c);
  }

  // ───────────────────────────── events ─────────────────────────────

  /** `Event Name(ByVal p As T, …)` (§9.5): scalar parameters, unique names, at most 16. */
  private resolveEvent(e: EventSymbol): void {
    this.currentStatement = e.declaration;
    const names = new Set<string>();
    for (const p of e.declaration.parameters) {
      const key = caseKey(p.name.text);
      if (names.has(key)) this.report(Codes.duplicateDeclaration, p.name, `The event already has a parameter '${p.name.text}'.`);
      names.add(key);
      if (names.size === this.limits.maxParameters + 1) {
        this.report(Codes.limitExceeded, p.name, `At most ${this.limits.maxParameters} parameters are allowed (CharacterScript.md §17).`);
      }
      const type = this.resolveType(p.name, p.typeName);
      if (type instanceof ScalarType) {
        e.parameters.push({ name: p.name.text, type });
      } else {
        if (!type.isLenient) this.report(Codes.typeMismatch, p.typeName ?? p.name, 'Event parameters are scalars (CharacterScript.md §5.1, §9.5).');
        e.parameters.push({ name: p.name.text, type: ScalarType.long });
      }
    }
    this.currentStatement = undefined;
  }

  // ───────────────────────────── procedures ─────────────────────────────

  /** Parameters, return type, entry status (§3.2, §7.3, §7.4). */
  private resolveSignature(p: ProcedureSymbol): void {
    const d = p.declaration;
    this.currentStatement = d;
    this.proc = p;
    if (d.parameters.length > this.limits.maxParameters) {
      this.report(Codes.limitExceeded, d.tokens()[0], `A procedure has at most ${this.limits.maxParameters} parameters (CharacterScript.md §17).`);
    }
    for (const pd of d.parameters) {
      const element = this.resolveType(pd.name, pd.typeName);
      const variable = new VariableSymbol(pd.name.text, pd.name.span, 'parameter', element, p, pd);
      variable.parameterIndex = p.parameters.length;
      variable.isOptional = pd.isOptional;
      variable.passing = pd.isArray ? 'array' : pd.isByVal ? 'byVal' : 'byRef';
      if (pd.isArray) {
        variable.type = new ArrayType(element, undefined, undefined);
        if (pd.isByVal) this.report(Codes.arrayByVal, pd.passing!, 'Array parameters are always passed by reference: remove ByVal (CharacterScript.md §5.2).');
      } else if (element instanceof RecordType && pd.isByVal) {
        this.report(Codes.recordByVal, pd.passing!, 'Records are passed by reference only: remove ByVal (CharacterScript.md §5.3).');
      }
      if (pd.isOptional) this.resolveDefault(variable, pd);
      this.declareLocalName(p, pd.name, variable);
      p.parameters.push(variable);
      variable.slot = p.frameSlots.length;
      p.frameSlots.push(variable);
    }
    if (d instanceof FunctionProcedure) {
      p.returnType = this.resolveType(d.name, d.returnType);   // the same rule as variable types
      const result = new VariableSymbol(d.name.text, d.name.span, 'functionResult', p.returnType, p, d);
      result.slot = p.frameSlots.length;
      p.result = result;
      p.frameSlots.push(result);
    }
    if (d.isPublic) {
      if (d instanceof FunctionProcedure) {
        this.report(Codes.invalidEntry, d.access!,
          'Entry points return no value: a Public Function is not allowed; make it Private, or a Public Sub that raises an event (CharacterScript.md §3.2).');
      } else {
        const bad = p.parameters.find((x) => !(x.type instanceof ScalarType) && !x.type.isLenient);
        if (bad !== undefined) {
          this.report(Codes.invalidEntry, (bad.declaration as ParameterDeclaration).name, 'Entry point parameters have scalar types (CharacterScript.md §3.2).');
        } else {
          p.isEntry = true;
        }
      }
    }
    this.currentStatement = undefined;
    this.proc = undefined;
  }

  /**
   * The default of an `Optional` parameter: a constant expression converted as for assignment; `Nothing` for object parameters; arrays
   * and records cannot be optional (§7.3).
   */
  private resolveDefault(variable: VariableSymbol, pd: ParameterDeclaration): void {
    const defaultSyntax = pd.defaultValue;
    if (defaultSyntax === undefined) return;
    if (variable.type instanceof ArrayType || variable.type instanceof RecordType) {
      this.report(Codes.typeMismatch, pd.name, 'Array and record parameters cannot be Optional (CharacterScript.md §7.3).');
      return;
    }
    if (variable.type instanceof ObjectType) {
      if (!(defaultSyntax instanceof LiteralExpression && defaultSyntax.token.kind === ScriptTokenKind.nothing)) {
        this.report(Codes.typeMismatch, defaultSyntax, 'The default of an optional object parameter is Nothing (CharacterScript.md §7.3).');
      }
      return;
    }
    const savedContext = this.constantContext;
    this.constantContext = true;
    const bound = this.bindValue(defaultSyntax);
    if (!variable.type.isLenient) {
      variable.defaultValue = this.requireConstant(this.convertAssignment(bound, variable.type, defaultSyntax, 'the default value'), defaultSyntax);
    }
    this.constantContext = savedContext;
  }

  /**
   * Event handlers (§9.5): `Private Sub var_Event(ByVal …)` where `var` is a module `WithEvents` variable (the longest matching name).
   * Other procedures with an underscore are ordinary procedures.
   */
  private resolveHandler(p: ProcedureSymbol): void {
    const d = p.declaration;
    const procName = p.name;
    let source: VariableSymbol | undefined;
    for (const v of this.moduleVariables) {
      const prefix = v.name + '_';
      if (!v.isWithEvents || procName.length <= prefix.length) continue;
      if (!ASCII.equalsIgnoringCase(procName.substring(0, prefix.length), prefix)) continue;
      if (source === undefined || v.name.length > source.name.length) source = v;
    }
    if (source === undefined || !(source.type instanceof ObjectType)) return;
    const type = source.type;
    this.currentStatement = d;
    source.referenced = true;
    let eventName = procName.substring(source.name.length + 1);
    let parameterTypes: readonly ScalarType[];
    const known = MemberCatalog.events(type);
    if (known !== undefined) {
      const match = known.find((e) => ASCII.equalsIgnoringCase(e.name, eventName));
      if (match === undefined) {
        this.report(Codes.unknownMember, d.name, `'${type.name}' has no event '${eventName}' (CharacterScript.md §8.3, §10.2).`);
        this.currentStatement = undefined;
        return;
      }
      eventName = match.name;
      parameterTypes = match.parameters;
    } else {
      this.uncheckedMembers = true;
      this.warn(Codes.uncheckedMember, d.name, `The interface '${type.name}' is not described: the event '${eventName}' is not checked (CharacterScript.md §10.2).`);
      parameterTypes = p.parameters.map((x) => (x.type instanceof ScalarType ? x.type : ScalarType.long));
    }
    const kind = this.intern(source, eventName, parameterTypes);
    p.handledEvent = kind;
    this.observed.add(kind);
    if (!this.handlers.has(kind)) this.handlers.set(kind, p);
    else this.report(Codes.duplicateDeclaration, d.name, `The event ${kind} already has a handler.`);
    let problem: string | undefined;
    if (d instanceof FunctionProcedure) problem = 'a handler is a Sub';
    else if (d.isPublic) problem = 'a handler is Private (it is never an entry point)';
    else if (p.parameters.length !== parameterTypes.length) problem = `the event has ${parameterTypes.length} parameter(s)`;
    else {
      for (let i = 0; i < parameterTypes.length && problem === undefined; i++) {
        const pd = p.parameters[i].declaration as ParameterDeclaration;
        if (!pd.isByVal || pd.isOptional || pd.isArray) problem = `parameter ${i + 1} must be declared ByVal`;
        else if (!p.parameters[i].type.isLenient && !TypeFacts.sameType(p.parameters[i].type, parameterTypes[i])) {
          problem = `parameter ${i + 1} has the type ${parameterTypes[i].name}`;
        }
      }
    }
    if (problem !== undefined) {
      const signature = parameterTypes.map((t, i) => `ByVal Arg${i + 1} As ${t.name}`).join(', ');
      this.report(Codes.handlerSignature, d.name,
        `The handler of ${kind} does not match the event: ${problem}. Write Private Sub ${source.name}_${eventName}(${signature}) (CharacterScript.md §9.5).`);
    }
    this.currentStatement = undefined;
  }

  intern(source: VariableSymbol, eventName: string, parameterTypes: readonly ScalarType[]): EventKind {
    let kinds = this.eventKinds.get(source);
    if (kinds === undefined) {
      kinds = new Map();
      this.eventKinds.set(source, kinds);
    }
    const key = ASCII.upper(eventName);
    const existing = kinds.get(key);
    if (existing !== undefined) return existing;
    const kind = new EventKind(source, eventName, parameterTypes);
    kinds.set(key, kind);
    this.eventKindOrder.push(kind);
    return kind;
  }

  // ───────────────────────────── storage (§17.1) ─────────────────────────────

  private moduleCellCount(): number {
    let total = 0;
    for (const v of this.moduleVariables) total = saturatingAdd(total, v.type.cells);
    for (const v of this.staticVariables) total = saturatingAdd(total, v.type.cells);
    return total;
  }

  /** The static limits of §17 that are not checked where the declarations are bound, and the module storage limit of §17.1. */
  private checkStaticLimits(): void {
    this.currentStatement = undefined;
    if (this.tree.statements.length > this.limits.maxStatements) {
      this.report(Codes.limitExceeded, this.tree.statements[this.limits.maxStatements],
        `A script has at most ${this.limits.maxStatements} statements (CharacterScript.md §17).`);
    }
    let total = 0;
    for (const v of [...this.moduleVariables, ...this.staticVariables]) {
      total = saturatingAdd(total, v.type.cells);
      if (total > Binder.staticStorage.maxStorageCells) {
        this.report(Codes.limitExceeded, v.span,
          `Module variables and Static locals need more than ${Binder.staticStorage.maxStorageCells} storage cells (CharacterScript.md §17.1).`);
        break;
      }
    }
  }
}

/**
 * True when a constant's value is built only from literals, names, operators, parentheses and calls of names (so that evaluating it
 * earlier than its turn cannot change anything but the evaluation order); collects the names it uses. Iterative.
 */
function pureConstantExpression(expression: ScriptExpression, names: string[]): boolean {
  const stack: ScriptNode[] = [expression];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n instanceof LiteralExpression) continue;
    if (n instanceof NameExpression) { names.push(n.identifier); continue; }
    if (n instanceof ParenthesizedExpression) { stack.push(n.expression); continue; }
    if (n instanceof UnaryExpression) { stack.push(n.operand); continue; }
    if (n instanceof BinaryExpression) { stack.push(n.left, n.right); continue; }
    if (n instanceof InvocationExpression && n.target instanceof NameExpression) {
      names.push(n.target.identifier);
      for (const a of n.arguments) {
        if (a.name !== undefined) return false;
        stack.push(a.value);
      }
      continue;
    }
    if (n instanceof ArgumentNode) { stack.push(n.value); continue; }
    return false;
  }
  return true;
}

/**
 * The strongly connected components of a dependency graph (Tarjan, iterative), the nodes in an order in which every node follows
 * the nodes it depends on (except within a cycle), the nodes on cycles, and the longest dependency chain (counted in components).
 */
function dependencyGraph<T>(nodes: readonly T[], edges: (node: T) => readonly T[]):
  { order: T[]; component: Map<T, number>; cyclic: Set<T>; maxDepth: number } {
  const index = new Map<T, number>();
  const low = new Map<T, number>();
  const onStack = new Set<T>();
  const stack: T[] = [];
  const component = new Map<T, number>();
  const cyclic = new Set<T>();
  const order: T[] = [];
  const depthOfComponent: number[] = [];
  let counter = 0;
  let maxDepth = 0;
  for (const start of nodes) {
    if (index.has(start)) continue;
    const work: { node: T; targets: readonly T[]; next: number }[] = [];
    const push = (node: T): void => {
      index.set(node, counter);
      low.set(node, counter);
      counter++;
      stack.push(node);
      onStack.add(node);
      work.push({ node, targets: edges(node), next: 0 });
    };
    push(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      if (frame.next < frame.targets.length) {
        const target = frame.targets[frame.next++];
        if (!index.has(target)) push(target);
        else if (onStack.has(target)) low.set(frame.node, Math.min(low.get(frame.node)!, index.get(target)!));
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.node)!));
      }
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const id = depthOfComponent.length;
      const members: T[] = [];
      for (;;) {
        const n = stack.pop()!;
        onStack.delete(n);
        component.set(n, id);
        members.push(n);
        if (n === frame.node) break;
      }
      let depth = 0;
      let selfLoop = false;
      for (const m of members) {
        for (const t of edges(m)) {
          const c = component.get(t)!;
          if (c === id) selfLoop = true;
          else depth = Math.max(depth, depthOfComponent[c]);
        }
      }
      depthOfComponent.push(depth + 1);
      maxDepth = Math.max(maxDepth, depth + 1);
      if (members.length > 1 || selfLoop) for (const m of members) cyclic.add(m);
      for (let i = members.length - 1; i >= 0; i--) order.push(members[i]);
    }
  }
  return { order, component, cyclic, maxDepth };
}

