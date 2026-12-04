// Translated from CharacterRuntime.NET (MIT).

import { ScriptDiagnostic, ScriptDiagnosticCodes as C, type ScriptLimits } from './script-diagnostic.js';
import {
  ArgumentNode, ArrayBound, AssignmentStatement, BinaryExpression, BranchClause, CallStatement, CaseClause, CaseElseClause, CaseIsItem,
  CaseRangeItem, CaseValueItem, ConstantDeclarator, ConstStatement, DimStatement, DoBlock, DoEventsStatement, ElseClause, ElseIfClause,
  EndStatement, EraseStatement, EventDeclaration, ExitStatement, FieldDeclarator, ForBlock, FunctionProcedure, IfBlock, InvalidStatement,
  InvocationExpression, LabelNode, LiteralExpression, LoopCondition, MemberAccessExpression, NameExpression, OnErrorStatement,
  OptionExplicitStatement, ParallelBlock, ParameterDeclaration, ParenthesizedExpression, RaiseEventStatement, ReDimItem, ReDimStatement,
  ResumeStatement, ScriptRoot, SelectBlock, SetStatement, SingleLineIfStatement, SleepStatement, StaticStatement, SubProcedure,
  TypeDeclaration, UnaryExpression, UnloadStatement, VariableDeclarator, VersionDirective, WaitForStatement, WhileBlock, WithBlock,
  type ScriptExpression, type ScriptNode, type ScriptStatement,
} from './script-nodes.js';
import { Keywords, ScriptTokenKind as K, type ScriptSyntaxElement, type ScriptToken, type ScriptTokenKind } from './script-token.js';
import { ASCII, type SourceSpan, type SourceText } from './source-text.js';

/** The highest language version this implementation supports (§3.1). */
export const SUPPORTED_MAJOR = 1;
export const SUPPORTED_MINOR = 0;

type Block = 'procedure' | 'type' | 'if' | 'select' | 'for' | 'do' | 'while' | 'with' | 'parallel';

/** Thrown after a parse error has been reported; caught where the parser recovers. */
class SyntaxFailure {}

type Elements = ScriptSyntaxElement[];

const BLOCK_END_SECONDS = new Set<ScriptTokenKind>([K.if, K.select, K.with, K.parallel]);
const COMPARISONS = new Set<ScriptTokenKind>([K.equals, K.notEquals, K.less, K.greater, K.lessOrEqual, K.greaterOrEqual]);

// The left-associative binary levels of §15.4 are parsed by precedence climbing over these tables rather than one function per level,
// which keeps the native frames per parenthesis level small (the trees are the same as with one function per level).
const LOGICAL_LEVELS: readonly (readonly ScriptTokenKind[])[] = [[K.imp], [K.eqv], [K.xor], [K.or], [K.and]];
const ARITHMETIC_LEVELS: readonly (readonly ScriptTokenKind[])[] = [[K.ampersand], [K.plus, K.minus], [K.mod], [K.backslash], [K.asterisk, K.slash]];

function level(kind: ScriptTokenKind, levels: readonly (readonly ScriptTokenKind[])[]): number {
  for (let i = 0; i < levels.length; i++) if (levels[i].includes(kind)) return i;
  return -1;
}

function isLineEnd(kind: ScriptTokenKind): boolean {
  return kind === K.newLine || kind === K.endOfFile;
}

/** `String.Trim()` for the message text (white space at both ends). */
function trimmed(s: string): string {
  return s.trim();
}

/**
 * The recursive-descent parser of CharacterScript.md §15 with the resolved ambiguities of §15.5. It never executes code. Errors are
 * reported once and the parser recovers at the next logical line (an `InvalidStatement` keeps the tokens of the line); a block whose
 * header cannot be read keeps its body inside an `InvalidStatement`, so later lines still pair with their block ends. Block nesting,
 * `Parallel` nesting and expression size are limited (§17), which also bounds the native recursion depth: hostile nesting gives the
 * normative diagnostics, never a stack overflow.
 */
export class Parser {
  private pos = 0;
  // open blocks of the current procedure (innermost last), for block ends and nesting limits
  private open: Block[] = [];
  private parallelDepth = 0;
  // expression limits: the first token of the current top-level expression and the recursion depth inside it
  private expressionStart: ScriptToken | undefined;
  private expressionRecursion = 0;
  private singleLineIf = false;

  private constructor(
    private readonly source: SourceText,
    private readonly tokens: readonly ScriptToken[],
    private readonly limits: ScriptLimits,
    private readonly diagnostics: ScriptDiagnostic[],
  ) {}

  /** Parses the tokens; `root` is undefined when the version is unsupported (the text is then not read further). */
  static parse(source: SourceText, tokens: readonly ScriptToken[], limits: ScriptLimits, diagnostics: ScriptDiagnostic[]):
    { root: ScriptRoot | undefined; consumedEnd: number } {
    return new Parser(source, tokens, limits, diagnostics).parseScript();
  }

  // ───────────────────────────── token helpers ─────────────────────────────

  private get current(): ScriptToken {
    return this.tokens[this.pos];
  }

  private peekToken(ahead: number): ScriptToken {
    return this.tokens[Math.min(this.pos + ahead, this.tokens.length - 1)];
  }

  private take(): ScriptToken {
    const t = this.tokens[this.pos];
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }

  private is(kind: ScriptTokenKind): boolean {
    return this.current.kind === kind;
  }

  private get atStatementEnd(): boolean {
    return isLineEnd(this.current.kind) || this.is(K.colon) || (this.singleLineIf && this.is(K.else));
  }

  private expect(e: Elements, kind: ScriptTokenKind, what: string): ScriptToken {
    if (!this.is(kind)) throw this.unexpected(what);
    const t = this.take();
    e.push(t);
    return t;
  }

  private report(code: string, at: ScriptToken | SourceSpan, message: string): void {
    const span = 'kind' in at ? at.span : at;
    this.diagnostics.push(new ScriptDiagnostic(code, 'error', span, message));
  }

  private fail(code: string, at: ScriptToken, message: string): SyntaxFailure {
    this.report(code, at, message);
    return new SyntaxFailure();
  }

  /** The diagnostic for an unexpected token: `not-supported` for the reserved words without meaning (naming the alternative), `unexpected-token` otherwise. */
  private unexpected(expected: string): SyntaxFailure {
    const t = this.current;
    const alternative = t.isKeyword ? Keywords.unsupported(t.kind) : undefined;
    if (alternative !== undefined) return this.fail(C.notSupported, t, alternative);
    const found = t.kind === K.newLine ? 'the end of the line' : t.kind === K.endOfFile ? 'the end of the script' : `'${t.text}'`;
    return this.fail(C.unexpectedToken, t, `${expected} expected, but ${found} was found.`);
  }

  /** An identifier in a declaring position: keywords are `reserved-word` (§4.3). */
  private expectName(e: Elements, what: string): ScriptToken {
    if (this.current.isKeyword) {
      throw this.fail(C.reservedWord, this.current, `'${this.current.text}' is a reserved word and cannot be used as a name (CharacterScript.md §4.3).`);
    }
    return this.expect(e, K.identifier, what);
  }

  /** Adds the remaining tokens of the logical line (not its line end) to `e`. */
  private skipRestOfLine(e: Elements): void {
    while (!isLineEnd(this.current.kind)) e.push(this.take());
  }

  private endLine(e: Elements): void {
    if (!isLineEnd(this.current.kind)) throw this.unexpected('The end of the line');
    if (this.is(K.newLine)) e.push(this.take());
  }

  /** Recovery: the tokens from `start` to the end of the logical line become an invalid statement. */
  private recover(start: number): InvalidStatement {
    this.pos = start;
    const e: Elements = [];
    this.skipRestOfLine(e);
    if (this.is(K.newLine)) e.push(this.take());
    return new InvalidStatement(e);
  }

  /** Runs `action`; a `SyntaxFailure` is returned as false, any other exception propagates. */
  private static attempt(action: () => void): boolean {
    try {
      action();
      return true;
    } catch (error) {
      if (error instanceof SyntaxFailure) return false;
      throw error;
    }
  }

  // ───────────────────────────── module ─────────────────────────────

  private parseScript(): { root: ScriptRoot | undefined; consumedEnd: number } {
    const e: Elements = [];
    const members: ScriptNode[] = [];
    let version: VersionDirective | undefined;
    if (this.is(K.version)) {
      const start = this.pos;
      let parsed: { directive: VersionDirective; number: ScriptToken } | undefined;
      if (!Parser.attempt(() => { parsed = this.parseVersion(); })) {
        const bad = this.recover(start);
        e.push(bad);
        members.push(bad);
      } else if (parsed !== undefined) {
        const v = parsed.directive;
        version = v;
        e.push(v);
        // §3.1: a major other than 1 (there is no version 0), or major 1 with a higher minor
        if (v.major !== SUPPORTED_MAJOR || v.minor > SUPPORTED_MINOR) {
          this.report(C.unsupportedVersion, parsed.number,
            `Version ${v.major}.${v.minor} is not supported; this implementation supports CharacterScript ${SUPPORTED_MAJOR}.${SUPPORTED_MINOR} (CharacterScript.md §3.1).`);
          return { root: undefined, consumedEnd: v.span.end };
        }
      }
    } else {
      this.report(C.missingVersion, this.current, "The first line must be 'Version 1.0' (CharacterScript.md §3.1).");
    }
    while (!this.is(K.endOfFile)) this.parseModuleLine(e, members);
    e.push(this.take());
    return { root: new ScriptRoot(e, version, members), consumedEnd: this.source.length };
  }

  private parseVersion(): { directive: VersionDirective; number: ScriptToken } {
    const e: Elements = [this.take()];
    const number = this.current;
    const parts = number.kind === K.floatLiteral ? Parser.versionNumber(number.text) : undefined;
    if (parts === undefined) throw this.unexpected("A version number 'major.minor' (for example 1.0)");
    e.push(this.take());
    this.endLine(e);
    return { directive: new VersionDirective(e, parts[0], parts[1]), number };
  }

  /** §3.1: `digits "." digits`, no exponent; major and minor are decimal integers (leading zeros allowed). */
  private static versionNumber(text: string): [number, number] | undefined {
    const dot = text.indexOf('.');
    if (dot <= 0 || dot === text.length - 1) return undefined;
    const a = text.substring(0, dot);
    const b = text.substring(dot + 1);
    if (!/^[0-9]+$/.test(a) || !/^[0-9]+$/.test(b)) return undefined;
    const number = (digits: string): number => {
      const d = digits.replace(/^0+/, '');
      if (d.length === 0) return 0;
      if (d.length > 9) return 2147483647;
      return Number(d);
    };
    return [number(a), number(b)];
  }

  private parseModuleLine(e: Elements, members: ScriptNode[]): void {
    const start = this.pos;
    let node: ScriptNode | undefined;
    const ok = Parser.attempt(() => {
      switch (this.current.kind) {
        case K.option: node = this.parseOption(); return;
        case K.const: node = this.parseConst(true); return;
        case K.dim: node = this.parseDim(true); return;
        case K.event: node = this.parseEvent(); return;
        case K.type: node = this.parseType(undefined); return;
        case K.sub:
        case K.function: node = this.parseProcedure(undefined); return;
        case K.private:
          switch (this.peekToken(1).kind) {
            case K.type: node = this.parseType(this.take()); return;
            case K.sub:
            case K.function: node = this.parseProcedure(this.take()); return;
            case K.identifier: throw this.fail(C.notSupported, this.current, 'Module variables are declared with Dim (CharacterScript.md §5.1).');
            default: throw this.unexpectedAfter();
          }
        case K.public:
          switch (this.peekToken(1).kind) {
            case K.sub:
            case K.function: node = this.parseProcedure(this.take()); return;
            case K.type: node = this.publicType(); return;
            case K.identifier:
              throw this.fail(C.notSupported, this.current,
                'Module variables are declared with Dim; hosts reach scripts through entry points and events (CharacterScript.md §5.1).');
            default: throw this.unexpectedAfter();
          }
        default: {
          if (this.closerLine() !== undefined) throw this.fail(C.blockMismatch, this.current, `'${this.lineText()}' has no matching block start.`);
          const alternative = this.current.isKeyword ? Keywords.unsupported(this.current.kind) : undefined;
          if (alternative !== undefined) throw this.fail(C.notSupported, this.current, alternative);
          switch (this.current.kind) {
            case K.identifier: case K.dot: case K.stringFunctionName: case K.call: case K.let: case K.set: case K.if: case K.for: case K.do:
            case K.while: case K.select: case K.with: case K.parallel: case K.reDim: case K.erase: case K.exit: case K.on: case K.resume:
            case K.raiseEvent: case K.sleep: case K.wait: case K.unload: case K.doEvents: case K.end: case K.static:
              throw this.fail(C.unexpectedToken, this.current,
                'Executable statements and Static declarations must be inside a procedure (CharacterScript.md §3.1).');
            default:
              throw this.unexpected('A declaration or a procedure');
          }
        }
      }
    });
    if (ok && node !== undefined) {
      e.push(node);
      members.push(node);
    } else {
      const bad = this.recover(start);
      e.push(bad);
      members.push(bad);
    }
  }

  private unexpectedAfter(): SyntaxFailure {
    this.take();
    return this.unexpected('Sub, Function or Type');
  }

  /**
   * `Public Type`: reported once as `not-supported` at `Public`, then parsed as a type declaration so that its fields and `End Type`
   * give no follow-on diagnostics.
   */
  private publicType(): TypeDeclaration {
    this.report(C.notSupported, this.current,
      'Records cannot be Public: they do not cross the host boundary; write Private Type or Type (CharacterScript.md §5.3).');
    return this.parseType(this.take());
  }

  private lineText(): string {
    let i = this.pos;
    const parts: string[] = [];
    while (i < this.tokens.length && !isLineEnd(this.tokens[i].kind) && parts.length < 2) {
      parts.push(this.tokens[i].text);
      i++;
    }
    return parts.join(' ');
  }

  private parseOption(): OptionExplicitStatement {
    const e: Elements = [this.take()];
    if (this.is(K.identifier) && ASCII.equalsIgnoringCase(this.current.text, 'Explicit')) {
      this.current.tokenClass = 'keyword';
      e.push(this.take());
    } else if (this.is(K.identifier) && ['BASE', 'COMPARE', 'PRIVATE'].includes(ASCII.upper(this.current.text))) {
      throw this.fail(C.notSupported, this.current, `Option ${this.current.text} is not available: there is one language definition (CharacterScript.md §2).`);
    } else {
      throw this.unexpected("'Explicit'");
    }
    this.endLine(e);
    return new OptionExplicitStatement(e);
  }

  private parseEvent(): EventDeclaration {
    const e: Elements = [this.take()];
    const name = this.expectName(e, 'An event name');
    const parameters = this.is(K.openParen) ? this.parseParameterList(e, true) : [];
    this.endLine(e);
    return new EventDeclaration(e, name, parameters);
  }

  private parseType(access: ScriptToken | undefined): TypeDeclaration {
    const e: Elements = [];
    if (access !== undefined) e.push(access);
    const isPrivate = access?.kind === K.private;
    e.push(this.take());
    const name = this.expectName(e, 'A record type name');
    this.endLine(e);
    const fields: FieldDeclarator[] = [];
    this.open.push('type');
    try {
      for (;;) {
        if (this.is(K.end) && this.peekToken(1).kind === K.type) break;
        if (this.is(K.endOfFile) || this.closerLine() !== undefined) {
          this.report(C.blockMismatch, this.current, "'End Type' expected (CharacterScript.md §5.3).");
          return new TypeDeclaration(e, isPrivate, name, fields);
        }
        const start = this.pos;
        const ok = Parser.attempt(() => {
          const fe: Elements = [];
          const fieldName = this.expectName(fe, 'A field name');
          let bounds: ArrayBound[] | undefined;
          if (this.is(K.openParen)) {
            if (this.peekToken(1).kind === K.closeParen) {
              throw this.fail(C.notSupported, this.current,
                'Dynamic array fields are not available in version 1; give the field constant bounds (CharacterScript.md §5.3, §19).');
            }
            fe.push(this.take());
            bounds = this.parseDimList(fe);
            this.expect(fe, K.closeParen, "')'");
          }
          const type = this.parseAsType(fe, true);
          const field = new FieldDeclarator(fe, fieldName, bounds, type);
          e.push(field);
          fields.push(field);
          this.endLine(e);
        });
        if (!ok) e.push(this.recover(start));
      }
    } finally {
      this.open.pop();
    }
    e.push(this.take());
    e.push(this.take());
    this.header(e, () => {});
    return new TypeDeclaration(e, isPrivate, name, fields);
  }

  private parseProcedure(access: ScriptToken | undefined): ScriptNode {
    const e: Elements = [];
    if (access !== undefined) e.push(access);
    const keyword = this.take();
    e.push(keyword);
    const isFunction = keyword.kind === K.function;
    let name: ScriptToken | undefined;
    let returnType: ScriptToken | undefined;
    let parameters: ParameterDeclaration[] = [];
    const headerCount = e.length;
    const headerStart = this.pos;
    const ok = Parser.attempt(() => {
      name = this.expectName(e, isFunction ? 'A function name' : 'A procedure name');
      if (this.is(K.openParen)) parameters = this.parseParameterList(e, false);
      if (isFunction) {
        returnType = this.parseAsType(e, true);
        if (this.is(K.openParen)) throw this.fail(C.notSupported, this.current, 'A Function cannot return an array (CharacterScript.md §5.2).');
      }
      this.endLine(e);
    });
    if (!ok) {
      // keep every token of the header line (tokens of a half-read parameter would otherwise be lost for round-tripping)
      e.length = headerCount;
      this.pos = headerStart;
      this.skipRestOfLine(e);
      if (this.is(K.newLine)) e.push(this.take());
    }
    this.open = ['procedure'];
    this.parallelDepth = 0;
    const body = this.parseBody(e);
    this.open = [];
    if (this.is(K.end) && (this.peekToken(1).kind === K.sub || this.peekToken(1).kind === K.function)) {
      if ((this.peekToken(1).kind === K.function) !== isFunction) {
        this.report(C.blockMismatch, this.current, isFunction ? "'End Function' expected." : "'End Sub' expected.");
      }
      e.push(this.take());
      e.push(this.take());
      if (!isLineEnd(this.current.kind)) {
        this.report(C.unexpectedToken, this.current, 'The end of the line expected.');
        this.skipRestOfLine(e);
      }
      if (this.is(K.newLine)) e.push(this.take());
    } else {
      this.report(C.blockMismatch, this.current, isFunction ? "'End Function' expected (CharacterScript.md §7.3)." : "'End Sub' expected (CharacterScript.md §7.3).");
    }
    if (!ok || name === undefined) return new InvalidStatement(e);
    return isFunction ? new FunctionProcedure(e, access, name, parameters, returnType, body) : new SubProcedure(e, access, name, parameters, body);
  }

  private parseParameterList(e: Elements, isEvent: boolean): ParameterDeclaration[] {
    e.push(this.take());
    const result: ParameterDeclaration[] = [];
    let optionalSeen = false;
    if (!this.is(K.closeParen)) {
      for (;;) {
        const p = this.parseParameter(isEvent);
        if (optionalSeen && !p.isOptional) {
          this.report(C.unexpectedToken, p.span, 'Optional parameters must follow the required ones (CharacterScript.md §7.3).');
          throw new SyntaxFailure();
        }
        if (p.isOptional) optionalSeen = true;
        result.push(p);
        e.push(p);
        if (!this.is(K.comma)) break;
        e.push(this.take());
      }
    }
    this.expect(e, K.closeParen, "')'");
    return result;
  }

  private parseParameter(isEvent: boolean): ParameterDeclaration {
    const e: Elements = [];
    let optional = false;
    let passing: ScriptToken | undefined;
    if (this.is(K.paramArray)) throw this.fail(C.notSupported, this.current, Keywords.unsupported(K.paramArray)!);
    if (this.is(K.optional)) {
      if (isEvent) throw this.fail(C.notSupported, this.current, 'Event parameters cannot be Optional (CharacterScript.md §9.5).');
      optional = true;
      e.push(this.take());
    }
    if (this.is(K.byVal) || this.is(K.byRef)) {
      if (isEvent && this.is(K.byRef)) throw this.fail(C.notSupported, this.current, 'Event parameters are ByVal (CharacterScript.md §5.1, §9.5).');
      passing = this.take();
      e.push(passing);
    } else if (isEvent) {
      throw this.fail(C.notSupported, this.current, 'Event parameters are passed by value: write ByVal (CharacterScript.md §5.1, §9.5).');
    }
    const name = this.expectName(e, 'A parameter name');
    let isArray = false;
    if (this.is(K.openParen)) {
      if (isEvent) throw this.fail(C.notSupported, this.current, 'Event parameters are scalars (CharacterScript.md §9.5).');
      e.push(this.take());
      this.expect(e, K.closeParen, "')' (an array parameter is written Name() As Type)");
      isArray = true;
    }
    const type = this.parseAsType(e, true);
    let defaultValue: ScriptExpression | undefined;
    if (this.is(K.equals)) {
      if (!optional) throw this.fail(C.unexpectedToken, this.current, 'Only Optional parameters have a default value (CharacterScript.md §7.3).');
      e.push(this.take());
      defaultValue = this.parseTopExpression();
      e.push(defaultValue);
    } else if (optional) {
      throw this.fail(C.unexpectedToken, this.current, "An Optional parameter needs a default value: '= constant' (CharacterScript.md §7.3).");
    }
    return new ParameterDeclaration(e, optional, passing, name, isArray, type, defaultValue);
  }

  /** `As type-name`; with `allowMissing` a missing `As` is left to the binder (`missing-type`). */
  private parseAsType(e: Elements, allowMissing: boolean): ScriptToken | undefined {
    if (!this.is(K.as)) {
      if (allowMissing) return undefined;
      throw this.unexpected("'As'");
    }
    e.push(this.take());
    if (this.is(K.new)) throw this.fail(C.notSupported, this.current, Keywords.unsupported(K.new)!);
    switch (this.current.kind) {
      case K.byte: case K.integer: case K.long: case K.single: case K.double: case K.boolean: case K.string: case K.identifier: {
        const type = this.take();
        e.push(type);
        type.tokenClass = 'typeName';
        if (type.kind === K.string && this.is(K.asterisk)) {
          throw this.fail(C.notSupported, this.current, 'Fixed-length strings are not available (CharacterScript.md §2).');
        }
        return type;
      }
      default: {
        const alternative = this.current.isKeyword ? Keywords.unsupported(this.current.kind) : undefined;
        if (alternative !== undefined) throw this.fail(C.notSupported, this.current, alternative);
        throw this.unexpected('A type name');
      }
    }
  }

  private parseDimList(e: Elements): ArrayBound[] {
    const bounds: ArrayBound[] = [];
    for (;;) {
      const be: Elements = [];
      const first = this.parseTopExpression();
      be.push(first);
      let bound: ArrayBound;
      if (this.is(K.to)) {
        be.push(this.take());
        const upper = this.parseTopExpression();
        be.push(upper);
        bound = new ArrayBound(be, first, upper);
      } else {
        bound = new ArrayBound(be, undefined, first);
      }
      bounds.push(bound);
      e.push(bound);
      if (!this.is(K.comma)) break;
      e.push(this.take());
    }
    return bounds;
  }

  private parseVariable(): VariableDeclarator {
    const e: Elements = [];
    const name = this.expectName(e, 'A variable name');
    let bounds: ArrayBound[] | undefined;
    if (this.is(K.openParen)) {
      e.push(this.take());
      bounds = this.is(K.closeParen) ? [] : this.parseDimList(e);
      this.expect(e, K.closeParen, "')'");
    }
    const type = this.parseAsType(e, true);
    return new VariableDeclarator(e, name, bounds, type);
  }

  private parseDim(moduleLevel: boolean): DimStatement {
    const e: Elements = [this.take()];
    let withEvents = false;
    if (this.is(K.withEvents)) {
      if (!moduleLevel) throw this.fail(C.unexpectedToken, this.current, 'Dim WithEvents is allowed only at module level (CharacterScript.md §5.1).');
      withEvents = true;
      e.push(this.take());
    }
    const variables = this.parseVariableList(e);
    if (moduleLevel) this.endLine(e);
    return new DimStatement(e, withEvents, variables);
  }

  private parseVariableList(e: Elements): VariableDeclarator[] {
    const variables: VariableDeclarator[] = [];
    for (;;) {
      const v = this.parseVariable();
      variables.push(v);
      e.push(v);
      if (!this.is(K.comma)) break;
      e.push(this.take());
    }
    return variables;
  }

  private parseConst(moduleLevel: boolean): ConstStatement {
    const e: Elements = [this.take()];
    const items: ConstantDeclarator[] = [];
    for (;;) {
      const ce: Elements = [];
      const name = this.expectName(ce, 'A constant name');
      const type = this.parseAsType(ce, true);
      this.expect(ce, K.equals, "'='");
      const value = this.parseTopExpression();
      ce.push(value);
      const item = new ConstantDeclarator(ce, name, type, value);
      items.push(item);
      e.push(item);
      if (!this.is(K.comma)) break;
      e.push(this.take());
    }
    if (moduleLevel) this.endLine(e);
    return new ConstStatement(e, items);
  }

  // ───────────────────────────── bodies and blocks ─────────────────────────────

  /** Classifies a line that ends or continues a block: returns the block kind it belongs to, or undefined. */
  private closerLine(): Block | undefined {
    const t = this.current;
    const n = this.peekToken(1);
    switch (t.kind) {
      case K.end:
        switch (n.kind) {
          case K.if: return 'if';
          case K.select: return 'select';
          case K.with: return 'with';
          case K.parallel: return 'parallel';
          case K.sub: case K.function: return 'procedure';
          case K.type: return 'type';
          default: return undefined;
        }
      case K.elseIf: case K.else: return 'if';
      case K.case: return 'select';
      case K.next: return 'for';
      case K.loop: return 'do';
      case K.wend: return 'while';
      case K.branch: return 'parallel';
      case K.sub: case K.function: return 'procedure';
      case K.private: case K.public: return n.kind === K.sub || n.kind === K.function || n.kind === K.type ? 'procedure' : undefined;
      case K.type: case K.event: return 'procedure';
      default: return undefined;
    }
  }

  /** Parses body lines until a line that ends or continues an open block (or the end of the script). */
  private parseBody(e: Elements): ScriptNode[] {
    const items: ScriptNode[] = [];
    while (!this.is(K.endOfFile)) {
      const closer = this.closerLine();
      if (closer !== undefined) {
        if (this.open.includes(closer)) return items;
        // a block end that does not match the innermost open block closes that block (see close)
        const last = this.open[this.open.length - 1];
        if (this.isBlockEndLine() && last !== undefined && last !== 'procedure' && last !== 'type') return items;
        this.report(C.blockMismatch, this.current, `'${this.lineText()}' has no matching block start.`);
        const bad = this.recover(this.pos);
        e.push(bad);
        items.push(bad);
        continue;
      }
      this.parseBodyLine(e, items);
    }
    return items;
  }

  private parseBodyLine(e: Elements, items: ScriptNode[]): void {
    const start = this.pos;
    const elementCount = e.length;
    const itemCount = items.length;
    const ok = Parser.attempt(() => {
      if (this.is(K.identifier) && this.peekToken(1).kind === K.colon) {
        const le: Elements = [];
        const name = this.take();
        name.tokenClass = 'label';
        le.push(name);
        le.push(this.take());
        const label = new LabelNode(le, name);
        e.push(label);
        items.push(label);
        if (isLineEnd(this.current.kind)) {
          if (this.is(K.newLine)) e.push(this.take());
          return;
        }
        this.report(C.labelNotAlone, name,
          'A label must stand alone on its line; write the statement on the next line, or use Call to call a procedure (CharacterScript.md §4.2).');
      }
      const block = this.blockStart();
      if (block !== undefined) {
        const node = this.parseBlock(block);
        e.push(node);
        items.push(node);
        return;
      }
      this.parseStatementList(e, items);
      this.endLine(e);
    });
    if (!ok) {
      e.length = elementCount;
      items.length = itemCount;
      const bad = this.recover(start);
      e.push(bad);
      items.push(bad);
    }
  }

  /** The block a line starts, or undefined. An `If` line is a block when `Then` is its last token (§15.5 rule 6). */
  private blockStart(): Block | undefined {
    switch (this.current.kind) {
      case K.if: return this.lastTokenOfLine().kind === K.then ? 'if' : undefined;
      case K.select: return 'select';
      case K.for: return 'for';
      case K.do: return 'do';
      case K.while: return 'while';
      case K.with: return 'with';
      case K.parallel: return 'parallel';
      default: return undefined;
    }
  }

  private lastTokenOfLine(): ScriptToken {
    let i = this.pos;
    while (i + 1 < this.tokens.length && !isLineEnd(this.tokens[i + 1].kind)) i++;
    return this.tokens[i];
  }

  private parseBlock(block: Block): ScriptNode {
    const headerToken = this.current;
    const nesting = this.open.filter((b) => b !== 'procedure').length + 1;
    if (nesting > this.limits.maxBlockNesting) {
      return this.skipBlock(headerToken, `Blocks may be nested at most ${this.limits.maxBlockNesting} deep (CharacterScript.md §17).`);
    }
    if (block === 'parallel' && this.parallelDepth + 1 > this.limits.maxParallelNesting) {
      return this.skipBlock(headerToken, `Parallel blocks may be nested at most ${this.limits.maxParallelNesting} deep (CharacterScript.md §9.4).`);
    }
    this.open.push(block);
    if (block === 'parallel') this.parallelDepth++;
    try {
      switch (block) {
        case 'if': return this.parseIfBlock();
        case 'select': return this.parseSelect();
        case 'for': return this.parseFor();
        case 'do': return this.parseDo();
        case 'while': return this.parseWhile();
        case 'with': return this.parseWith();
        default: return this.parseParallel();
      }
    } finally {
      this.open.pop();
      if (block === 'parallel') this.parallelDepth--;
    }
  }

  /**
   * Reports `nesting-too-deep` and keeps the whole block (up to its matching end) as one invalid statement without parsing it, so that
   * hostile nesting cannot exhaust the parser's stack.
   */
  private skipBlock(headerToken: ScriptToken, message: string): InvalidStatement {
    this.report(C.nestingTooDeep, headerToken, message);
    const e: Elements = [];
    let depth = 0;
    while (!this.is(K.endOfFile)) {
      if (this.blockStart() !== undefined) depth++;
      else if ((this.is(K.end) && BLOCK_END_SECONDS.has(this.peekToken(1).kind)) || this.is(K.next) || this.is(K.loop) || this.is(K.wend)) depth--;
      else {
        const c = this.closerLine();
        if (c === 'procedure' || c === 'type') break;
      }
      this.skipRestOfLine(e);
      if (this.is(K.newLine)) e.push(this.take());
      if (depth <= 0) break;
    }
    return new InvalidStatement(e);
  }

  /** Parses a block header part; on error the rest of the line is kept and the block becomes invalid. */
  private header(e: Elements, action: (e: Elements) => void): boolean {
    const count = e.length;
    const start = this.pos;
    const ok = Parser.attempt(() => {
      action(e);
      this.endLine(e);
    });
    if (ok) return true;
    e.length = count;
    this.pos = start;
    this.skipRestOfLine(e);
    if (this.is(K.newLine)) e.push(this.take());
    return false;
  }

  /** Consumes the end of a block (`first` [`second`]); reports `block-mismatch` when another line stands there. */
  private close(e: Elements, first: ScriptTokenKind, second: ScriptTokenKind | undefined, text: string): boolean {
    if (this.is(first) && (second === undefined || this.peekToken(1).kind === second)) {
      e.push(this.take());
      if (second !== undefined) e.push(this.take());
      return true;
    }
    this.report(C.blockMismatch, this.current, `'${text}' expected.`);
    if (this.isBlockEndLine()) {
      // the wrong block end closes the innermost block (which becomes invalid)
      this.skipRestOfLine(e);
      if (this.is(K.newLine)) e.push(this.take());
    }
    return false;
  }

  /** True on a line that ends a block statement: `End If|Select|With|Parallel`, `Next`, `Loop`, `Wend`. */
  private isBlockEndLine(): boolean {
    return this.is(K.next) || this.is(K.loop) || this.is(K.wend) || (this.is(K.end) && BLOCK_END_SECONDS.has(this.peekToken(1).kind));
  }

  private parseIfBlock(): ScriptNode {
    const e: Elements = [];
    let condition: ScriptExpression | undefined;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      condition = this.parseTopExpression();
      h.push(condition);
      this.expect(h, K.then, "'Then'");
    });
    const body = this.parseBody(e);
    const elseIfs: ElseIfClause[] = [];
    let elseClause: ElseClause | undefined;
    while (this.is(K.elseIf) && elseClause === undefined) {
      const ce: Elements = [];
      let c: ScriptExpression | undefined;
      const cok = this.header(ce, (h) => {
        h.push(this.take());
        c = this.parseTopExpression();
        h.push(c);
        this.expect(h, K.then, "'Then'");
      });
      const cbody = this.parseBody(ce);
      if (cok && c !== undefined) {
        const clause = new ElseIfClause(ce, c, cbody);
        elseIfs.push(clause);
        e.push(clause);
      } else {
        ok = false;
        e.push(new InvalidStatement(ce));
      }
    }
    if (this.is(K.else)) {
      const ce: Elements = [];
      const cok = this.header(ce, (h) => { h.push(this.take()); });
      const cbody = this.parseBody(ce);
      if (cok) {
        elseClause = new ElseClause(ce, cbody);
        e.push(elseClause);
      } else {
        ok = false;
        e.push(new InvalidStatement(ce));
      }
      if (this.is(K.elseIf) || this.is(K.else)) {
        this.report(C.blockMismatch, this.current, "'End If' expected: Else must be the last clause.");
        ok = false;
      }
    }
    if (this.close(e, K.end, K.if, 'End If')) ok = this.header(e, () => {}) && ok;
    if (!ok || condition === undefined) return new InvalidStatement(e);
    return new IfBlock(e, condition, body, elseIfs, elseClause);
  }

  private parseSelect(): ScriptNode {
    const e: Elements = [];
    let selector: ScriptExpression | undefined;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      this.expect(h, K.case, "'Case'");
      selector = this.parseTopExpression();
      h.push(selector);
    });
    const cases: CaseClause[] = [];
    let elseClause: CaseElseClause | undefined;
    if (!this.is(K.case) && !(this.is(K.end) && this.peekToken(1).kind === K.select) && !this.is(K.endOfFile)) {
      this.report(C.unexpectedToken, this.current,
        "'Case' expected: nothing may stand between Select Case and the first Case (CharacterScript.md §15.3).");
      ok = false;
      const junk: Elements = [];
      const items: ScriptNode[] = [];
      while (!this.is(K.case) && !this.is(K.endOfFile) && !this.closesOpenBlock()) this.parseBodyLine(junk, items);
      e.push(new InvalidStatement(junk));
    }
    while (this.is(K.case)) {
      const ce: Elements = [];
      const isElse = this.peekToken(1).kind === K.else;
      const caseItems: ScriptNode[] = [];
      const cok = this.header(ce, (h) => {
        h.push(this.take());
        if (isElse) {
          h.push(this.take());
          return;
        }
        for (;;) {
          const item = this.parseCaseItem();
          caseItems.push(item);
          h.push(item);
          if (!this.is(K.comma)) break;
          h.push(this.take());
        }
      });
      const body = this.parseBody(ce);
      if (!cok) {
        ok = false;
        e.push(new InvalidStatement(ce));
      } else if (elseClause !== undefined) {
        ok = false;
        const first = ce[0]?.firstToken;
        if (first !== undefined) this.report(C.blockMismatch, first, "'End Select' expected: Case Else must be the last clause.");
        e.push(new InvalidStatement(ce));
      } else if (isElse) {
        elseClause = new CaseElseClause(ce, body);
        e.push(elseClause);
      } else {
        const clause = new CaseClause(ce, caseItems, body);
        cases.push(clause);
        e.push(clause);
      }
    }
    if (this.close(e, K.end, K.select, 'End Select')) ok = this.header(e, () => {}) && ok;
    if (!ok || selector === undefined) return new InvalidStatement(e);
    return new SelectBlock(e, selector, cases, elseClause);
  }

  /** True when the current line ends or continues one of the open blocks. */
  private closesOpenBlock(): boolean {
    const closer = this.closerLine();
    return closer !== undefined && this.open.includes(closer);
  }

  private parseCaseItem(): ScriptNode {
    const e: Elements = [];
    if (this.is(K.is)) {
      e.push(this.take());
      if (!COMPARISONS.has(this.current.kind)) throw this.unexpected('A comparison operator (= <> < > <= >=)');
      const op = this.take();
      e.push(op);
      const value = this.parseTopExpression();
      e.push(value);
      return new CaseIsItem(e, op, value);
    }
    const first = this.parseTopExpression();
    e.push(first);
    if (!this.is(K.to)) return new CaseValueItem(e, first);
    e.push(this.take());
    const upper = this.parseTopExpression();
    e.push(upper);
    return new CaseRangeItem(e, first, upper);
  }

  private parseFor(): ScriptNode {
    const e: Elements = [];
    let variable: ScriptToken | undefined;
    let start: ScriptExpression | undefined;
    let end: ScriptExpression | undefined;
    let step: ScriptExpression | undefined;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      if (this.is(K.each)) throw this.fail(C.notSupported, this.current, Keywords.unsupported(K.each)!);
      variable = this.expectName(h, 'A loop variable');
      this.expect(h, K.equals, "'='");
      start = this.parseTopExpression();
      h.push(start);
      this.expect(h, K.to, "'To'");
      end = this.parseTopExpression();
      h.push(end);
      if (this.is(K.step)) {
        h.push(this.take());
        step = this.parseTopExpression();
        h.push(step);
      }
    });
    const body = this.parseBody(e);
    let next: ScriptToken | undefined;
    if (this.close(e, K.next, undefined, 'Next')) {
      ok = this.header(e, (h) => {
        if (this.is(K.identifier)) {
          const n = this.take();
          next = n;
          h.push(n);
          if (variable !== undefined && !ASCII.equalsIgnoringCase(n.text, variable.text)) {
            throw this.fail(C.blockMismatch, n, `'Next ${variable.text}' expected: Next names the variable of the innermost For.`);
          }
        }
      }) && ok;
    }
    if (!ok || variable === undefined || start === undefined || end === undefined) return new InvalidStatement(e);
    return new ForBlock(e, variable, start, end, step, body, next);
  }

  private parseLoopCondition(): LoopCondition | undefined {
    if (!this.is(K.while) && !this.is(K.until)) return undefined;
    const e: Elements = [];
    const keyword = this.take();
    e.push(keyword);
    const condition = this.parseTopExpression();
    e.push(condition);
    return new LoopCondition(e, keyword.kind === K.until, condition);
  }

  private parseDo(): ScriptNode {
    const e: Elements = [];
    let doCondition: LoopCondition | undefined;
    let loopCondition: LoopCondition | undefined;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      doCondition = this.parseLoopCondition();
      if (doCondition !== undefined) h.push(doCondition);
    });
    const body = this.parseBody(e);
    if (this.close(e, K.loop, undefined, 'Loop')) {
      ok = this.header(e, (h) => {
        if ((this.is(K.while) || this.is(K.until)) && doCondition !== undefined) {
          throw this.fail(C.unexpectedToken, this.current, 'A Do loop has a condition at one end at most (CharacterScript.md §7.2).');
        }
        loopCondition = this.parseLoopCondition();
        if (loopCondition !== undefined) h.push(loopCondition);
      }) && ok;
    }
    return ok ? new DoBlock(e, doCondition, body, loopCondition) : new InvalidStatement(e);
  }

  private parseWhile(): ScriptNode {
    const e: Elements = [];
    let condition: ScriptExpression | undefined;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      condition = this.parseTopExpression();
      h.push(condition);
    });
    const body = this.parseBody(e);
    if (this.close(e, K.wend, undefined, 'Wend')) ok = this.header(e, () => {}) && ok;
    if (!ok || condition === undefined) return new InvalidStatement(e);
    return new WhileBlock(e, condition, body);
  }

  private parseWith(): ScriptNode {
    const e: Elements = [];
    let expression: ScriptExpression | undefined;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      expression = this.parseTopExpression();
      h.push(expression);
    });
    const body = this.parseBody(e);
    if (this.close(e, K.end, K.with, 'End With')) ok = this.header(e, () => {}) && ok;
    if (!ok || expression === undefined) return new InvalidStatement(e);
    return new WithBlock(e, expression, body);
  }

  private parseParallel(): ScriptNode {
    const e: Elements = [];
    let any = false;
    let ok = this.header(e, (h) => {
      h.push(this.take());
      if (this.is(K.any)) {
        any = true;
        h.push(this.take());
      }
    });
    const branches: BranchClause[] = [];
    if (!this.is(K.branch) && !this.is(K.endOfFile)) {
      this.report(C.unexpectedToken, this.current,
        "'Branch' expected: nothing may stand between Parallel and the first Branch (CharacterScript.md §9.4).");
      ok = false;
      const junk: Elements = [];
      const items: ScriptNode[] = [];
      while (!this.is(K.branch) && !this.is(K.endOfFile) && !this.closesOpenBlock()) this.parseBodyLine(junk, items);
      e.push(new InvalidStatement(junk));
    }
    while (this.is(K.branch)) {
      const ce: Elements = [];
      const cok = this.header(ce, (h) => { h.push(this.take()); });
      const body = this.parseBody(ce);
      if (cok) {
        const branch = new BranchClause(ce, body);
        branches.push(branch);
        e.push(branch);
      } else {
        ok = false;
        e.push(new InvalidStatement(ce));
      }
    }
    if (this.is(K.end) && this.peekToken(1).kind === K.parallel && branches.length < 2 && ok) {
      this.report(C.unexpectedToken, this.current, 'A Parallel block needs at least two Branch sections (CharacterScript.md §9.4).');
      ok = false;
    }
    if (this.close(e, K.end, K.parallel, 'End Parallel')) ok = this.header(e, () => {}) && ok;
    return ok ? new ParallelBlock(e, any, branches) : new InvalidStatement(e);
  }

  // ───────────────────────────── statements ─────────────────────────────

  /**
   * `statement-list`: simple statements separated by `:`, possibly ending in a single-line `If`. A trailing `:` (for example before a
   * `Rem` comment) is allowed.
   */
  private parseStatementList(e: Elements, items: ScriptNode[]): void {
    for (;;) {
      const statement: ScriptStatement = this.is(K.if) ? this.parseSingleLineIf() : this.parseSimpleStatement();
      e.push(statement);
      items.push(statement);
      if (statement instanceof SingleLineIfStatement) return;
      if (!this.is(K.colon)) return;
      e.push(this.take());
      if (isLineEnd(this.current.kind)) return;
    }
  }

  private parseSingleLineIf(): SingleLineIfStatement {
    if (this.singleLineIf) {
      throw this.fail(C.nestedSingleLineIf, this.current, 'A single-line If cannot contain another If; use a block If (CharacterScript.md §15.5).');
    }
    const e: Elements = [this.take()];
    const condition = this.parseTopExpression();
    e.push(condition);
    this.expect(e, K.then, "'Then'");
    this.singleLineIf = true;
    try {
      const thenStatements = this.parseInlineList(e);
      let elseStatements: ScriptStatement[] | undefined;
      if (this.is(K.else)) {
        e.push(this.take());
        elseStatements = this.parseInlineList(e);
      }
      if (!isLineEnd(this.current.kind)) throw this.unexpected('The end of the line');
      return new SingleLineIfStatement(e, condition, thenStatements, elseStatements);
    } finally {
      this.singleLineIf = false;
    }
  }

  private parseInlineList(e: Elements): ScriptStatement[] {
    const list: ScriptStatement[] = [];
    for (;;) {
      if (this.is(K.if)) {
        throw this.fail(C.nestedSingleLineIf, this.current, 'A single-line If cannot contain another If; use a block If (CharacterScript.md §15.5).');
      }
      const s = this.parseSimpleStatement();
      list.push(s);
      e.push(s);
      if (!this.is(K.colon)) return list;
      e.push(this.take());
      if (isLineEnd(this.current.kind)) return list;
    }
  }

  private parseSimpleStatement(): ScriptStatement {
    const t = this.current;
    switch (t.kind) {
      case K.dim: return this.parseDim(false);
      case K.static: {
        const e: Elements = [this.take()];
        const v = this.parseVariableList(e);
        return new StaticStatement(e, v);
      }
      case K.const: return this.parseConst(false);
      case K.reDim: return this.parseReDim();
      case K.erase: {
        const e: Elements = [this.take()];
        const targets: ScriptExpression[] = [];
        for (;;) {
          const d = this.parseTopDesignator();
          targets.push(d);
          e.push(d);
          if (!this.is(K.comma)) break;
          e.push(this.take());
        }
        return new EraseStatement(e, targets);
      }
      case K.let: {
        const e: Elements = [this.take()];
        const target = this.parseTopDesignator();
        e.push(target);
        this.expect(e, K.equals, "'='");
        const value = this.parseTopExpression();
        e.push(value);
        return new AssignmentStatement(e, true, target, value);
      }
      case K.set: {
        const e: Elements = [this.take()];
        const target = this.parseTopDesignator();
        e.push(target);
        this.expect(e, K.equals, "'='");
        if (this.is(K.new)) throw this.fail(C.notSupported, this.current, Keywords.unsupported(K.new)!);
        const value = this.parseTopExpression();
        e.push(value);
        return new SetStatement(e, target, value);
      }
      case K.call: return this.parseCallKeyword();
      case K.exit: {
        const e: Elements = [this.take()];
        const k = this.current.kind;
        if (k !== K.do && k !== K.for && k !== K.sub && k !== K.function) throw this.unexpected('Do, For, Sub or Function');
        const target = this.take();
        e.push(target);
        return new ExitStatement(e, target);
      }
      case K.on: return this.parseOnError();
      case K.resume: {
        const e: Elements = [this.take()];
        if (this.is(K.next)) {
          e.push(this.take());
          return new ResumeStatement(e, undefined);
        }
        if (this.is(K.identifier)) {
          const label = this.take();
          label.tokenClass = 'label';
          e.push(label);
          return new ResumeStatement(e, label);
        }
        if (this.atStatementEnd || (this.is(K.integerLiteral) && this.current.text === '0')) {
          throw this.fail(C.notSupported, t,
            'Resume without Next or a label (retrying the failed statement) is deferred; use Resume Next or Resume label (CharacterScript.md §12.2).');
        }
        throw this.unexpected('Next or a label');
      }
      case K.raiseEvent: {
        const e: Elements = [this.take()];
        const name = this.expect(e, K.identifier, 'An event name');
        let args: ArgumentNode[] = [];
        if (this.is(K.openParen)) {
          e.push(this.take());
          args = this.is(K.closeParen) ? [] : this.parseArgumentList(e, false);
          this.expect(e, K.closeParen, "')'");
        }
        return new RaiseEventStatement(e, name, args);
      }
      case K.sleep: {
        const e: Elements = [this.take()];
        const duration = this.parseTopExpression();
        e.push(duration);
        return new SleepStatement(e, duration);
      }
      case K.wait: return this.parseWaitFor();
      case K.unload: {
        const e: Elements = [this.take()];
        const target = this.parseTopExpression();
        e.push(target);
        return new UnloadStatement(e, target);
      }
      case K.doEvents: return new DoEventsStatement([this.take()]);
      case K.end: {
        const n = this.peekToken(1).kind;
        if (n === K.if || n === K.select || n === K.sub || n === K.function || n === K.with || n === K.type || n === K.parallel) {
          throw this.fail(C.blockMismatch, t, `'End ${this.peekToken(1).text}' must stand on its own line after the block it ends.`);
        }
        return new EndStatement([this.take()]);
      }
      case K.identifier: case K.dot: case K.stringFunctionName: case K.string: return this.parseCallOrAssignment();
      case K.if: case K.select: case K.for: case K.do: case K.while: case K.with: case K.parallel:
        throw this.fail(C.unexpectedToken, t, 'A block statement must start its own line (CharacterScript.md §15.3).');
      default:
        if (this.closerLine() !== undefined) throw this.fail(C.blockMismatch, t, `'${t.text}' must stand on its own line.`);
        throw this.unexpected('A statement');
    }
  }

  private parseReDim(): ReDimStatement {
    const e: Elements = [this.take()];
    let preserve = false;
    if (this.is(K.preserve)) {
      preserve = true;
      e.push(this.take());
    }
    const items: ReDimItem[] = [];
    for (;;) {
      const ie: Elements = [];
      this.beginExpression();
      let target: ScriptExpression = this.is(K.dot) ? this.member([], undefined) : this.name([]);
      while (this.is(K.dot)) target = this.member([target], target);
      ie.push(target);
      this.expect(ie, K.openParen, "'(' and the new bounds");
      const bounds = this.parseDimList(ie);
      this.expect(ie, K.closeParen, "')'");
      const type = this.parseAsType(ie, true);
      const item = new ReDimItem(ie, target, bounds, type);
      items.push(item);
      e.push(item);
      if (!this.is(K.comma)) break;
      e.push(this.take());
    }
    return new ReDimStatement(e, preserve, items);
  }

  private parseOnError(): OnErrorStatement {
    const e: Elements = [this.take()];
    this.expect(e, K.error, "'Error'");
    if (this.is(K.goTo)) {
      e.push(this.take());
      const v = this.current.value;
      if (this.is(K.integerLiteral) && v !== undefined && v.exactInteger === 0 && /^[0-9]+$/.test(this.current.text)) {
        e.push(this.take());
        return new OnErrorStatement(e, 'Disable', undefined);
      }
      if (this.is(K.identifier)) {
        const label = this.take();
        label.tokenClass = 'label';
        e.push(label);
        return new OnErrorStatement(e, 'GoTo', label);
      }
      throw this.unexpected('A label or 0');
    }
    if (this.is(K.resume)) {
      e.push(this.take());
      this.expect(e, K.next, "'Next'");
      return new OnErrorStatement(e, 'ResumeNext', undefined);
    }
    throw this.unexpected('GoTo or Resume Next');
  }

  private parseWaitFor(): WaitForStatement {
    const e: Elements = [this.take()];
    this.expect(e, K.for, "'For' (Wait at the start of a statement is Wait For; the character method is written Owl.Wait)");
    const source = this.expect(e, K.identifier, 'A WithEvents variable');
    this.expect(e, K.dot, "'.'");
    if (this.current.kind !== K.identifier && !this.current.isKeyword) throw this.unexpected('An event name');
    const eventName = this.take();
    eventName.tokenClass = 'member';
    e.push(eventName);
    const captures: ScriptToken[] = [];
    if (this.is(K.openParen)) {
      e.push(this.take());
      for (;;) {
        captures.push(this.expectName(e, 'A variable that receives an event argument'));
        if (!this.is(K.comma)) break;
        e.push(this.take());
      }
      this.expect(e, K.closeParen, "')'");
    }
    return new WaitForStatement(e, source, eventName, captures);
  }

  private parseCallKeyword(): CallStatement {
    const e: Elements = [this.take()];
    this.beginExpression();
    const designator = this.parseDesignator();
    if (!this.atStatementEnd) {
      throw this.unexpected('The end of the statement (with Call, the arguments are written in parentheses: Call Name(a, b))');
    }
    if (designator instanceof InvocationExpression) {
      const callee = designator.target;
      e.push(callee);
      e.push(...designator.elements.slice(1));
      return new CallStatement(e, true, callee, designator.arguments);
    }
    e.push(designator);
    return new CallStatement(e, true, designator, []);
  }

  /**
   * §15.5 rules 1, 2 and 4: an assignment when the designator is followed by `=`; otherwise a call whose callee is the designator
   * without its final parenthesized group, and whose arguments are the rest of the statement.
   */
  private parseCallOrAssignment(): ScriptStatement {
    const start = this.pos;
    this.beginExpression();
    const designator = this.parseDesignator();
    if (this.is(K.equals)) {
      const e: Elements = [designator, this.take()];
      const value = this.parseTopExpression();
      e.push(value);
      return new AssignmentStatement(e, false, designator, value);
    }
    if (this.atStatementEnd) {
      if (!(designator instanceof InvocationExpression)) return new CallStatement([designator], false, designator, []);
      const callee = designator.target;
      const args = designator.arguments;
      if (args.length === 0) return new CallStatement([callee, ...designator.elements.slice(1)], false, callee, []);
      if (args.length > 1 || args[0].name !== undefined) {
        const calleeText = trimmed(callee.toFullString());
        throw this.fail(C.callParentheses, designator.elements[1].firstToken!,
          `A call statement does not put its arguments in parentheses: write '${calleeText} a, b' or 'Call ${calleeText}(a, b)' (CharacterScript.md §7.3).`);
      }
      // Name (x): one parenthesized argument (a temporary, §7.4)
      const openToken = designator.elements[1] as ScriptToken;
      const closeToken = designator.elements[designator.elements.length - 1] as ScriptToken;
      const inner = args[0].value;
      const paren = this.track(new ParenthesizedExpression([openToken, inner, closeToken], inner), [inner]);
      const arg = new ArgumentNode([paren], undefined, paren);
      return new CallStatement([callee, arg], false, callee, [arg]);
    }
    // more tokens follow: strip a final parenthesized group and read the arguments from its '('
    let calleeNode: ScriptExpression = designator;
    if (designator instanceof InvocationExpression) {
      calleeNode = designator.target;
      const openToken = designator.elements[1] as ScriptToken;
      const index = this.tokens.indexOf(openToken, start);
      if (index >= 0) this.pos = index;
    }
    const ce: Elements = [calleeNode];
    const args = this.parseArgumentList(ce, false);
    if (!this.atStatementEnd) throw this.unexpected("',' or the end of the statement");
    return new CallStatement(ce, false, calleeNode, args);
  }

  /**
   * `arg-list`: positional arguments first, then named ones (§7.3). In a call statement (`nested` false) every argument is a top-level
   * expression for the expression limits.
   */
  private parseArgumentList(e: Elements, nested: boolean): ArgumentNode[] {
    const args: ArgumentNode[] = [];
    let namedSeen = false;
    for (;;) {
      const ae: Elements = [];
      let name: ScriptToken | undefined;
      if (this.is(K.identifier) && this.peekToken(1).kind === K.colonEquals) {
        name = this.take();
        ae.push(name);
        ae.push(this.take());
        namedSeen = true;
      } else if (namedSeen) {
        throw this.fail(C.unexpectedToken, this.current, 'Positional arguments must come before named arguments (CharacterScript.md §7.3).');
      }
      const value = nested ? this.parseExpression() : this.parseTopExpression();
      ae.push(value);
      const arg = new ArgumentNode(ae, name, value);
      args.push(arg);
      e.push(arg);
      if (!this.is(K.comma)) break;
      e.push(this.take());
    }
    return args;
  }

  // ───────────────────────────── expressions ─────────────────────────────

  private beginExpression(): void {
    this.expressionStart = this.current;
    this.expressionRecursion = 0;
  }

  private parseTopExpression(): ScriptExpression {
    this.beginExpression();
    return this.parseExpression();
  }

  private parseTopDesignator(): ScriptExpression {
    this.beginExpression();
    return this.parseDesignator();
  }

  /**
   * Records the size of a new expression node and enforces the limits of §17 (depth and nodes per top-level expression): `children` are
   * its direct sub-expressions.
   */
  private track<T extends ScriptExpression>(node: T, children: readonly (ScriptExpression | undefined)[] = []): T {
    let depth = 0;
    let count = 1;
    for (const c of children) {
      if (c === undefined) continue;
      depth = Math.max(depth, c.treeDepth);
      count += c.treeNodes;
    }
    node.treeDepth = depth + 1;
    node.treeNodes = count;
    if (node.treeDepth > this.limits.maxExpressionDepth || node.treeNodes > this.limits.maxExpressionNodes) throw this.tooComplex();
    return node;
  }

  private tooComplex(): SyntaxFailure {
    return this.fail(C.expressionTooComplex, this.expressionStart ?? this.current,
      `An expression may have at most depth ${this.limits.maxExpressionDepth} and ${this.limits.maxExpressionNodes} nodes (CharacterScript.md §17).`);
  }

  /** Bounds the recursion of nested parentheses, unary operators and argument lists by the expression depth limit. */
  private enter(): void {
    this.expressionRecursion++;
    if (this.expressionRecursion > this.limits.maxExpressionDepth) throw this.tooComplex();
  }

  private leave(): void {
    this.expressionRecursion--;
  }

  private parseExpression(): ScriptExpression {
    return this.parseLogical(0);
  }

  /** `Imp` … `And` at or above level `minimum` of the logical levels; the operands are `Not` expressions. */
  private parseLogical(minimum: number): ScriptExpression {
    let left = this.parseNot();
    for (;;) {
      const l = level(this.current.kind, LOGICAL_LEVELS);
      if (l < 0 || l < minimum) return left;
      const op = this.take();
      const right = l + 1 < LOGICAL_LEVELS.length ? this.parseLogical(l + 1) : this.parseNot();
      left = this.track(new BinaryExpression([left, op, right], left, op, right), [left, right]);
    }
  }

  /** `&` … `*` `/` at or above level `minimum` of the arithmetic levels; the operands are negations. */
  private parseArithmetic(minimum: number): ScriptExpression {
    let left = this.parseNegation();
    for (;;) {
      const l = level(this.current.kind, ARITHMETIC_LEVELS);
      if (l < 0 || l < minimum) return left;
      const op = this.take();
      const right = l + 1 < ARITHMETIC_LEVELS.length ? this.parseArithmetic(l + 1) : this.parseNegation();
      left = this.track(new BinaryExpression([left, op, right], left, op, right), [left, right]);
    }
  }

  private parseNot(): ScriptExpression {
    if (!this.is(K.not)) return this.parseComparison();
    this.enter();
    const op = this.take();
    const operand = this.parseNot();
    this.leave();
    return this.track(new UnaryExpression([op, operand], op, operand), [operand]);
  }

  private parseComparison(): ScriptExpression {
    if (this.is(K.like)) throw this.fail(C.notSupported, this.current, Keywords.unsupported(K.like)!);
    let left = this.parseArithmetic(0);
    while (COMPARISONS.has(this.current.kind) || this.is(K.is) || this.is(K.like)) {
      if (this.is(K.like)) throw this.fail(C.notSupported, this.current, Keywords.unsupported(K.like)!);
      const op = this.take();
      const right = this.parseArithmetic(0);
      left = this.track(new BinaryExpression([left, op, right], left, op, right), [left, right]);
    }
    return left;
  }

  private parseNegation(): ScriptExpression {
    if (!this.is(K.minus)) return this.parsePower();
    this.enter();
    const op = this.take();
    const operand = this.parseNegation();
    this.leave();
    return this.track(new UnaryExpression([op, operand], op, operand), [operand]);
  }

  private parsePower(): ScriptExpression {
    let left = this.parsePrimary();
    while (this.is(K.caret)) {
      const op = this.take();
      const right = this.parsePowerOperand();
      left = this.track(new BinaryExpression([left, op, right], left, op, right), [left, right]);
    }
    return left;
  }

  private parsePowerOperand(): ScriptExpression {
    if (!this.is(K.minus)) return this.parsePrimary();
    this.enter();
    const op = this.take();
    const operand = this.parsePowerOperand();
    this.leave();
    return this.track(new UnaryExpression([op, operand], op, operand), [operand]);
  }

  private parsePrimary(): ScriptExpression {
    const t = this.current;
    switch (t.kind) {
      case K.integerLiteral:
      case K.floatLiteral:
        if (t.value === undefined) throw new SyntaxFailure();   // invalid-number already reported by the lexer
        return this.track(new LiteralExpression([this.take()], t));
      case K.stringLiteral: case K.true: case K.false: case K.nothing:
        return this.track(new LiteralExpression([this.take()], t));
      case K.openParen: {
        this.enter();
        const openToken = this.take();
        const inner = this.parseExpression();
        const e: Elements = [openToken, inner];
        this.expect(e, K.closeParen, "')'");
        this.leave();
        return this.track(new ParenthesizedExpression(e, inner), [inner]);
      }
      case K.identifier: case K.stringFunctionName: case K.string: case K.dot:
        return this.parseDesignator();
      default:
        throw this.unexpected('An expression');
    }
  }

  private name(e: Elements): NameExpression {
    const t = this.current;
    if (t.kind !== K.identifier && t.kind !== K.stringFunctionName && t.kind !== K.string) {
      const alternative = t.isKeyword ? Keywords.unsupported(t.kind) : undefined;
      if (alternative !== undefined) throw this.fail(C.notSupported, t, alternative);
      throw this.unexpected('A name');
    }
    if (t.kind === K.string && this.peekToken(1).kind !== K.openParen) throw this.unexpected('A name');
    e.push(this.take());
    return this.track(new NameExpression(e, t));
  }

  private member(e: Elements, target: ScriptExpression | undefined): MemberAccessExpression {
    e.push(this.take());
    const m = this.current;
    if (m.kind !== K.identifier && !m.isKeyword) throw this.unexpected('A member name');
    m.tokenClass = 'member';
    e.push(this.take());
    return this.track(new MemberAccessExpression(e, target, m), [target]);
  }

  /**
   * `designator` of §15.4: a name, string-function name or (inside `With`) `.member`, followed by member accesses and parenthesized
   * argument groups. `Rnd` with arguments is `not-supported` (§11.5).
   */
  private parseDesignator(): ScriptExpression {
    let node: ScriptExpression = this.is(K.dot) ? this.member([], undefined) : this.name([]);
    for (;;) {
      if (this.is(K.dot)) node = this.member([node], node);
      else if (this.is(K.openParen)) {
        this.enter();
        const e: Elements = [node, this.take()];
        const args = this.is(K.closeParen) ? [] : this.parseArgumentList(e, true);
        this.expect(e, K.closeParen, "')'");
        this.leave();
        if (node instanceof NameExpression && node.name.kind === K.identifier && ASCII.equalsIgnoringCase(node.name.text, 'Rnd') && args.length > 0) {
          throw this.fail(C.notSupported, node.name, 'Rnd(n) is deferred; use Randomize seed to restart a sequence (CharacterScript.md §11.5).');
        }
        const children: (ScriptExpression | undefined)[] = [node];
        for (const a of args) children.push(a.value);
        node = this.track(new InvocationExpression(e, node, args), children);
      } else {
        return node;
      }
    }
  }
}
