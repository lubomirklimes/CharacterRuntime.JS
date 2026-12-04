// Translated from CharacterRuntime.NET (MIT).
//
// The semantic model of a parsed tree (CharacterScript.md §16.7): the symbols the binder declares and the resolutions it makes, computed
// by the same binder as `validate` without running anything (`analyzeScript`, binder-semantic.ts), and the queries of §16.7.

import {
  CallStatement, InvocationExpression, MemberAccessExpression, NameExpression, RaiseEventStatement, type ScriptExpression,
} from '../syntax/script-nodes.js';
import type { ScriptDiagnostic } from '../syntax/script-diagnostic.js';
import type { ScriptSyntaxTree } from '../syntax/script-syntax-tree.js';
import { ScriptToken, ScriptTokenKind as K, type ScriptSyntaxElement } from '../syntax/script-token.js';
import { ASCII } from '../syntax/source-text.js';
import { SemanticCatalog, type ScriptSemanticSymbol } from './semantic-symbols.js';

/** Signature help at a position (§16.7 `signatureAt`): the called symbol and the 0-based index of the argument. */
export interface ScriptSignatureHelp {
  readonly callee: ScriptSemanticSymbol;
  readonly argument: number;
}

/** A procedure's scope in the model: its symbol, the span of its declaration and its own symbols in text order. @internal */
export interface SemanticProcedureScope {
  readonly procedure: ScriptSemanticSymbol;
  readonly start: number;
  readonly end: number;
  readonly locals: readonly ScriptSemanticSymbol[];
}

/**
 * The semantic model of a parsed tree (CharacterScript.md §16.7, `CharacterScript.analyze`): the symbols the binder declares and the
 * resolutions it makes, computed without running anything. Immutable and tied to its `tree` (one source snapshot): it can be queried any
 * number of times; a changed text needs a new tree and a new model. A tree with parse errors gives an incomplete model (`isComplete`
 * false) with only the declarations and resolutions of the lines that parsed.
 *
 * Positions are 0-based UTF-16 offsets into the tree's text (§4.1); `offsetOf(line, column)` converts a 1-based line and column.
 */
export class ScriptSemanticModel {
  /** `builtins()`: the built-in names (§11, §12.2, §6.1), the same for every script, in the order of §16.7. */
  static readonly builtins: readonly ScriptSemanticSymbol[] = SemanticCatalog.builtins;

  /** The diagnostics of validation with the environment the model was analyzed with (the same as `CharacterScript.validate`). */
  readonly diagnostics: readonly ScriptDiagnostic[];
  /** `symbols()`: the declared symbols in the order of their declared names in the text. */
  readonly symbols: readonly ScriptSemanticSymbol[];
  private readonly moduleSymbols: readonly ScriptSemanticSymbol[];
  private readonly procedures: readonly SemanticProcedureScope[];
  private readonly byToken: ReadonlyMap<number, ScriptSemanticSymbol>;
  private readonly memberLists: ReadonlyMap<string, readonly ScriptSemanticSymbol[]>;
  private identifierList: readonly ScriptToken[] | undefined;
  private lineStarts: readonly number[] | undefined;

  /** @internal */
  constructor(
    readonly tree: ScriptSyntaxTree,
    diagnostics: readonly ScriptDiagnostic[],
    symbols: readonly ScriptSemanticSymbol[],
    moduleSymbols: readonly ScriptSemanticSymbol[],
    procedures: readonly SemanticProcedureScope[],
    byToken: ReadonlyMap<number, ScriptSemanticSymbol>,
    members: ReadonlyMap<string, readonly ScriptSemanticSymbol[]>,
  ) {
    this.diagnostics = Object.freeze([...diagnostics]);
    this.symbols = Object.freeze([...symbols]);
    this.moduleSymbols = Object.freeze([...moduleSymbols]);
    this.procedures = procedures;
    this.byToken = byToken;
    this.memberLists = members;
  }

  /** The tree has no parse errors (§16.7 "Completeness"). */
  get isComplete(): boolean {
    return !this.tree.hasErrors;
  }

  /** The 0-based UTF-16 offset of a 1-based line and column (LF and CR LF end lines), clamped to the text. */
  offsetOf(line: number, column: number): number {
    const text = this.tree.text;
    let starts = this.lineStarts;
    if (starts === undefined) {
      const list = [0];
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0x0a) list.push(i + 1);
      starts = this.lineStarts = list;
    }
    const start = line < 1 ? 0 : line - 1 < starts.length ? starts[line - 1]! : text.length;
    return Math.min(Math.max(start + column - 1, 0), text.length);
  }

  /** `scopeAt(p)`: the procedure whose declaration (from its first token to the end of its `End` line) contains the offset; else null. */
  scopeAt(offset: number): ScriptSemanticSymbol | null {
    return this.procedureAt(offset)?.procedure ?? null;
  }

  private procedureAt(offset: number): SemanticProcedureScope | undefined {
    for (const p of this.procedures) if (p.start <= offset && offset <= p.end) return p;
    return undefined;
  }

  /**
   * `visibleAt(p)`: the declared symbols a name at the offset can denote — in a procedure its parameters, locals, `Static` locals,
   * constants and labels, then the module's procedures, variables, constants, records and events (no block scope, §5.1); each group in
   * the order of `symbols`. Built-in names are `ScriptSemanticModel.builtins`; fields and object members are `members(type)`.
   */
  visibleAt(offset: number): readonly ScriptSemanticSymbol[] {
    const p = this.procedureAt(offset);
    return p === undefined ? this.moduleSymbols : Object.freeze([...p.locals, ...this.moduleSymbols]);
  }

  /**
   * `symbolAt(p)`: the symbol the identifier at the offset declares or refers to (the identifier whose span contains the offset, else the
   * one that ends at it), or null when there is none or it is not resolved.
   */
  symbolAt(offset: number): ScriptSemanticSymbol | null {
    const token = this.identifierAt(offset);
    return token === undefined ? null : (this.byToken.get(token.offset) ?? null);
  }

  private get identifiers(): readonly ScriptToken[] {
    let list = this.identifierList;
    if (list === undefined) {
      list = this.tree.root.tokens().filter((t) => t.kind === K.identifier || t.kind === K.stringFunctionName || this.byToken.has(t.offset));
      this.identifierList = list;
    }
    return list;
  }

  private identifierAt(offset: number): ScriptToken | undefined {
    const ids = this.identifiers;
    let lo = 0, hi = ids.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ids[mid]!.offset <= offset) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (found < 0) return undefined;
    const t = ids[found]!;
    return offset <= t.end ? t : undefined;
  }

  /**
   * `members(type)`: the members of a type name (a record's fields; `Character`, `Resource`, a described interface, `Err`), or null when
   * the type is unknown or undescribed (not an empty list). Names are compared ignoring case.
   */
  members(type: string): readonly ScriptSemanticSymbol[] | null {
    if (typeof type !== 'string') throw new TypeError('The type is a name.');
    return this.memberLists.get(ASCII.upper(type)) ?? null;
  }

  /**
   * `signatureAt(p)`: inside the argument list of a call of a procedure, a built-in, a member or a `RaiseEvent`, the callee and the index
   * of the argument at the offset (the number of separating commas of that list before it; the innermost call wins); else null.
   */
  signatureAt(offset: number): ScriptSignatureHelp | null {
    let best: ScriptSignatureHelp | null = null;
    let bestStart = -1;
    for (const node of this.tree.root.descendantsAndSelf()) {
      let callee: ScriptToken | undefined;
      let elements: readonly ScriptSyntaxElement[];
      let listStart: number;
      let listEnd: number;
      if (node instanceof InvocationExpression || node instanceof RaiseEventStatement) {
        callee = node instanceof RaiseEventStatement ? node.name : calleeToken(node.target);
        const open = firstToken(node.elements, K.openParen);
        if (open === undefined) continue;
        const close = lastToken(node.elements, K.closeParen);
        listStart = open.offset + 1;
        listEnd = close?.offset ?? Number.MAX_SAFE_INTEGER;
        elements = node.elements;
      } else if (node instanceof CallStatement && (node.arguments.length > 0 || !node.hasCall)) {
        callee = calleeToken(node.callee);
        const calleeEnd = node.callee.span.end;
        const open = node.hasCall ? firstToken(node.elements, K.openParen) : undefined;
        listStart = open !== undefined ? open.offset + 1 : calleeEnd + 1;
        if (node.hasCall) {
          listEnd = lastToken(node.elements, K.closeParen)?.offset ?? Number.MAX_SAFE_INTEGER;
        } else {
          let last: ScriptToken | undefined;
          for (const t of node.tokens()) if (t.kind !== K.newLine && t.kind !== K.endOfFile && t.kind !== K.colon) last = t;
          listEnd = last === undefined ? calleeEnd : last.end;
        }
        elements = node.elements;
      } else {
        continue;
      }
      if (offset < listStart || offset > listEnd || callee === undefined) continue;
      const symbol = this.byToken.get(callee.offset);
      if (symbol === undefined || symbol.parameters === null) continue;
      if (listStart <= bestStart) continue;
      let index = 0;
      for (const e of elements) if (e instanceof ScriptToken && e.kind === K.comma && e.offset < offset && e.offset >= listStart) index++;
      best = Object.freeze({ callee: symbol, argument: index });
      bestStart = listStart;
    }
    return best;
  }

  toString(): string {
    return `semantic model (${this.symbols.length} symbols, ${this.isComplete ? 'complete' : 'incomplete'})`;
  }
}

function calleeToken(callee: ScriptExpression | undefined): ScriptToken | undefined {
  if (callee instanceof NameExpression) return callee.name;
  if (callee instanceof MemberAccessExpression) return callee.member;
  return undefined;
}

function firstToken(elements: readonly ScriptSyntaxElement[], kind: number): ScriptToken | undefined {
  for (const e of elements) if (e instanceof ScriptToken && e.kind === kind) return e;
  return undefined;
}

function lastToken(elements: readonly ScriptSyntaxElement[], kind: number): ScriptToken | undefined {
  for (let i = elements.length - 1; i >= 0; i--) {
    const e = elements[i];
    if (e instanceof ScriptToken && e.kind === kind) return e;
  }
  return undefined;
}
