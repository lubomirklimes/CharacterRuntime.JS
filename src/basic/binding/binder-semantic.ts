// Translated from CharacterRuntime.NET (MIT).
//
// `analyze(tree, environment)` (CharacterScript.md §16.7): binds the tree with the ordinary binder while it records every resolution
// (`Binder.references`), then builds the immutable semantic model from the binder's symbol tables. There is no second analyzer.

import type { ScriptDiagnostic } from '../syntax/script-diagnostic.js';
import type { SourceSpan } from '../syntax/source-text.js';
import { ASCII } from '../syntax/source-text.js';
import type { Binder } from './binder.js';
import { ArrayType, ErrorType, UncheckedType, VoidType, type BoundType, type RecordField } from './bound-types.js';
import { ObjectMember } from './members.js';
import type { ScriptInterfaceDescription } from './script-environment.js';
import { ScriptSemanticModel, type SemanticProcedureScope } from './semantic-model.js';
import {
  ScriptSemanticSymbol, SemanticCatalog, SemanticEventReference, type ScriptArrayBound, type ScriptParameterPassing,
  type ScriptSemanticParameter,
} from './semantic-symbols.js';
import {
  ConstantSymbol, EventSymbol, ProcedureSymbol, RecordSymbol, VariableSymbol, type LabelInfo, type ParameterPassing,
  type ScriptSymbol,
} from './symbols.js';

function typeName(type: BoundType): string | null {
  return type instanceof ErrorType || type instanceof UncheckedType || type instanceof VoidType ? null : type.name;
}

function fixedBounds(type: BoundType): readonly ScriptArrayBound[] | null {
  return type instanceof ArrayType && type.isFixed === true && type.bounds !== undefined
    ? type.bounds.map((b) => ({ lower: b.lower, upper: b.upper })) : null;
}

function passing(p: ParameterPassing): ScriptParameterPassing {
  return p === 'byVal' ? 'ByVal' : p === 'byRef' ? 'ByRef' : 'array';
}

function parameter(p: VariableSymbol): ScriptSemanticParameter {
  return { name: p.name, type: typeName(p.type) ?? '?', passing: passing(p.passing), optional: p.isOptional, defaultValue: p.defaultValue ?? null };
}

function moduleSymbol(symbol: ScriptSymbol): ScriptSemanticSymbol | undefined {
  const declaration: SourceSpan = symbol.span;
  if (symbol instanceof ProcedureSymbol) {
    return new ScriptSemanticSymbol(symbol.name, symbol.isFunction ? 'function' : 'sub', {
      type: symbol.isFunction ? typeName(symbol.returnType) : null, declaration, access: symbol.isPublic ? 'Public' : 'Private',
      isEntry: symbol.isEntry, handler: symbol.handledEvent?.toString() ?? null, parameters: symbol.parameters.map(parameter),
    });
  }
  if (symbol instanceof VariableSymbol) {
    return new ScriptSemanticSymbol(symbol.name, 'module-variable', {
      type: typeName(symbol.type), declaration, withEvents: symbol.isWithEvents, bounds: fixedBounds(symbol.type),
    });
  }
  if (symbol instanceof ConstantSymbol) {
    return new ScriptSemanticSymbol(symbol.name, 'constant', { type: typeName(symbol.type), declaration, value: symbol.value ?? null });
  }
  if (symbol instanceof RecordSymbol) return new ScriptSemanticSymbol(symbol.name, 'record', { declaration });
  if (symbol instanceof EventSymbol) {
    return new ScriptSemanticSymbol(symbol.name, 'event', {
      declaration,
      parameters: symbol.parameters.map((x) => ({ name: x.name, type: x.type.name, passing: 'ByVal' as const, optional: false, defaultValue: null })),
    });
  }
  return undefined;
}

function localSymbol(p: ProcedureSymbol, symbol: ScriptSymbol): ScriptSemanticSymbol | undefined {
  const declaration = symbol.span;
  if (symbol instanceof VariableSymbol) {
    if (symbol.kind === 'parameter') {
      return new ScriptSemanticSymbol(symbol.name, 'parameter', { type: typeName(symbol.type), container: p.name, declaration });
    }
    return new ScriptSemanticSymbol(symbol.name, symbol.kind === 'static' ? 'static' : 'local', {
      type: typeName(symbol.type), container: p.name, declaration, bounds: fixedBounds(symbol.type),
    });
  }
  if (symbol instanceof ConstantSymbol) {
    return new ScriptSemanticSymbol(symbol.name, 'constant', { type: typeName(symbol.type), container: p.name, declaration, value: symbol.value ?? null });
  }
  return undefined;
}

const byStart = (a: { start: number }, b: { start: number }): number => a.start - b.start;

/** Builds the model of a binder that has run with `references` recording (§16.7). @internal */
export function buildSemanticModel(binder: Binder, diagnostics: readonly ScriptDiagnostic[]): ScriptSemanticModel {
  const map = new Map<unknown, ScriptSemanticSymbol>();
  const all: ScriptSemanticSymbol[] = [];
  const moduleList: { start: number; symbol: ScriptSemanticSymbol }[] = [];
  const procedureScopes: SemanticProcedureScope[] = [];
  const members = new Map<string, readonly ScriptSemanticSymbol[]>();

  for (const symbol of binder.module.values()) {
    const s = moduleSymbol(symbol);
    if (s === undefined) continue;
    map.set(symbol, s);
    moduleList.push({ start: symbol.span.start, symbol: s });
    all.push(s);
  }
  moduleList.sort(byStart);
  const moduleSymbols = moduleList.map((m) => m.symbol);

  for (const record of binder.records) {
    const owner = binder.module.get(record.name);
    if (!(owner instanceof RecordSymbol) || owner.type !== record) continue;
    const fields: ScriptSemanticSymbol[] = [];
    for (const f of record.fields as readonly RecordField[]) {
      const s = new ScriptSemanticSymbol(f.name, 'field', {
        type: typeName(f.type), container: record.name, declaration: f.declaration.name.span, bounds: fixedBounds(f.type),
      });
      map.set(f, s);
      fields.push(s);
      all.push(s);
    }
    members.set(ASCII.upper(record.name), Object.freeze(fields));
  }

  for (const p of binder.procedures) {
    if (binder.module.get(p.name) !== p) continue;
    const locals: { start: number; symbol: ScriptSemanticSymbol }[] = [];
    for (const symbol of p.scope.values()) {
      const s = localSymbol(p, symbol);
      if (s === undefined) continue;
      map.set(symbol, s);
      locals.push({ start: symbol.span.start, symbol: s });
      all.push(s);
    }
    for (const label of p.labels.values() as IterableIterator<LabelInfo>) {
      const span = label.node.name.span;
      const s = new ScriptSemanticSymbol(label.name, 'label', { container: p.name, declaration: span });
      map.set(label, s);
      locals.push({ start: span.start, symbol: s });
      all.push(s);
    }
    locals.sort(byStart);
    const span = p.declaration.span;
    procedureScopes.push({ procedure: map.get(p)!, start: span.start, end: span.end, locals: Object.freeze(locals.map((l) => l.symbol)) });
  }

  members.set('CHARACTER', SemanticCatalog.characterMembers);
  members.set('RESOURCE', SemanticCatalog.resourceMembers);
  members.set('ERR', SemanticCatalog.errMembers);
  const interfaces: ScriptInterfaceDescription[] = [...(binder.env?.interfaces ?? [])];
  for (const t of binder.hostTypes.values()) if (t.interface !== undefined && !interfaces.includes(t.interface)) interfaces.push(t.interface);
  for (const i of interfaces) {
    const key = ASCII.upper(i.name);
    if (!members.has(key)) members.set(key, SemanticCatalog.interfaceMembers(i));
  }

  const byToken = new Map<number, ScriptSemanticSymbol>();
  for (const s of all) if (s.declaration !== null) byToken.set(s.declaration.start, s);
  for (const [offset, target] of binder.references ?? []) {
    let s: ScriptSemanticSymbol | undefined;
    if (target instanceof ScriptSemanticSymbol) s = target;
    else if (target instanceof ObjectMember) s = SemanticCatalog.memberSymbol(target, members);
    else if (target instanceof SemanticEventReference) {
      s = members.get(ASCII.upper(target.type))?.find((m) => m.kind === 'event' && ASCII.equalsIgnoringCase(m.name, target.event));
    } else s = map.get(target);
    if (s !== undefined) byToken.set(offset, s);
  }

  all.sort((a, b) => a.declaration!.start - b.declaration!.start);
  return new ScriptSemanticModel(binder.tree, diagnostics, all, moduleSymbols, procedureScopes, byToken, members);
}
