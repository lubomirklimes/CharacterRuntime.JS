// Translated from CharacterRuntime.NET (MIT).

import type { ScriptValue } from '../values/script-value.js';
import { ASCII, type SourceSpan, type SourceText } from './source-text.js';

/** Canonical spellings of the reserved words (CharacterScript.md §4.3), in token-kind order. */
const KEYWORD_SPELLINGS = [
  'And', 'Any', 'As', 'Boolean', 'Branch', 'Byte', 'ByRef', 'ByVal', 'Call', 'Case', 'Const', 'Declare', 'Dim', 'Do', 'DoEvents',
  'Double', 'Each', 'Else', 'ElseIf', 'End', 'Eqv', 'Erase', 'Error', 'Event', 'Exit', 'False', 'For', 'Function', 'Global', 'GoSub',
  'GoTo', 'If', 'Imp', 'In', 'Integer', 'Is', 'Let', 'Like', 'Local', 'Long', 'Loop', 'Me', 'Mod', 'New', 'Next', 'Not', 'Nothing',
  'Object', 'On', 'Option', 'Optional', 'Or', 'Parallel', 'ParamArray', 'Preserve', 'Private', 'Property', 'Public', 'RaiseEvent',
  'ReDim', 'Rem', 'Resume', 'Select', 'Set', 'Shared', 'Single', 'Sleep', 'Static', 'Step', 'Stop', 'String', 'Sub', 'Then', 'To',
  'True', 'Type', 'Unload', 'Until', 'Variant', 'Version', 'Wait', 'Wend', 'While', 'With', 'WithEvents', 'Xor',
] as const;

/** Token kinds (CharacterScript.md §4.2, §15.1). Keywords (§4.3) have one kind each; `Keywords.spelling` gives the canonical spelling. */
export const ScriptTokenKind = {
  endOfFile: 0, newLine: 1, identifier: 2, stringFunctionName: 3, integerLiteral: 4, floatLiteral: 5, stringLiteral: 6,
  plus: 7, minus: 8, asterisk: 9, slash: 10, backslash: 11, caret: 12, ampersand: 13, equals: 14, notEquals: 15, less: 16,
  greater: 17, lessOrEqual: 18, greaterOrEqual: 19, openParen: 20, closeParen: 21, comma: 22, dot: 23, colonEquals: 24, colon: 25,
  // keywords (§4.3), in the order of KEYWORD_SPELLINGS
  and: 26, any: 27, as: 28, boolean: 29, branch: 30, byte: 31, byRef: 32, byVal: 33, call: 34, case: 35, const: 36, declare: 37,
  dim: 38, do: 39, doEvents: 40, double: 41, each: 42, else: 43, elseIf: 44, end: 45, eqv: 46, erase: 47, error: 48, event: 49,
  exit: 50, false: 51, for: 52, function: 53, global: 54, goSub: 55, goTo: 56, if: 57, imp: 58, in: 59, integer: 60, is: 61, let: 62,
  like: 63, local: 64, long: 65, loop: 66, me: 67, mod: 68, new: 69, next: 70, not: 71, nothing: 72, object: 73, on: 74, option: 75,
  optional: 76, or: 77, parallel: 78, paramArray: 79, preserve: 80, private: 81, property: 82, public: 83, raiseEvent: 84, reDim: 85,
  rem: 86, resume: 87, select: 88, set: 89, shared: 90, single: 91, sleep: 92, static: 93, step: 94, stop: 95, string: 96, sub: 97,
  then: 98, to: 99, true: 100, type: 101, unload: 102, until: 103, variant: 104, version: 105, wait: 106, wend: 107, while: 108,
  with: 109, withEvents: 110, xor: 111,
} as const;
export type ScriptTokenKind = (typeof ScriptTokenKind)[keyof typeof ScriptTokenKind];

const FIRST_KEYWORD = ScriptTokenKind.and;
const KIND_NAMES: string[] = [];
for (const [name, value] of Object.entries(ScriptTokenKind)) KIND_NAMES[value] = name;

/** True for keywords (§4.3). */
export function isKeywordKind(kind: ScriptTokenKind): boolean {
  return kind >= FIRST_KEYWORD;
}

/** The name of a token kind (`identifier`, `endOfFile`, `elseIf`, …), for messages and debugging. */
export function tokenKindName(kind: ScriptTokenKind): string {
  return KIND_NAMES[kind] ?? String(kind);
}

/**
 * Highlighting classes of tokens (CharacterScript.md §16.2). The lexer assigns the lexical class; the parser refines identifiers that
 * are member names, labels or type names.
 */
export type ScriptTokenClass =
  | 'none' | 'keyword' | 'typeName' | 'identifier' | 'member' | 'label' | 'integerLiteral' | 'floatLiteral' | 'stringLiteral'
  | 'operator' | 'punctuation';

/**
 * Trivia kinds: everything between tokens that is not a token (CharacterScript.md §16.1). `whitespace`: spaces and tabs; `endOfLine`:
 * the line end of a physical line that does not end a logical line (a blank or comment-only line); `lineContinuation`: `_` and the
 * following line end (the whitespace before `_` is separate trivia); `comment`: a `'` comment; `remComment`: a `Rem` comment;
 * `skipped`: characters the lexer refused (always with a parse diagnostic).
 */
export type ScriptTriviaKind = 'whitespace' | 'endOfLine' | 'lineContinuation' | 'comment' | 'remComment' | 'skipped';

/** One piece of trivia with its text and UTF-16 offset. */
export interface ScriptTrivia {
  readonly kind: ScriptTriviaKind;
  readonly text: string;
  readonly offset: number;
}

/** An element of the concrete syntax tree: a token or a node. */
export abstract class ScriptSyntaxElement {
  /** The span of the element's tokens without the leading trivia of the first one. */
  abstract get span(): SourceSpan;
  /** The span including the leading trivia of the first token. */
  abstract get fullSpan(): SourceSpan;
  /** Appends the exact source text of the element (trivia included) to `out`. */
  abstract writeTo(out: string[]): void;
  /** The first token of the element, if any. */
  abstract get firstToken(): ScriptToken | undefined;
  /** The last token of the element, if any. */
  abstract get lastToken(): ScriptToken | undefined;

  /** The exact source text of the element (trivia included). */
  toFullString(): string {
    const out: string[] = [];
    this.writeTo(out);
    return out.join('');
  }
}

/**
 * A token of the concrete tree (CharacterScript.md §16.1): kind, exact text, UTF-16 offset and leading trivia (every piece of trivia
 * between two tokens belongs to the second; the end-of-file token holds the final trivia). Literal tokens carry their value: `value` is
 * the typed value of numeric literals (Integer, Long or Double, §4.2) and `stringValue` the content of strings.
 */
export class ScriptToken extends ScriptSyntaxElement {
  /** The exact source text (for a string literal including the quotes). */
  readonly text: string;
  /** The length in UTF-16 code units. */
  readonly length: number;
  /** The highlighting class (§16.2). */
  tokenClass: ScriptTokenClass;
  /** The literal value of an integer or floating literal (§4.2); undefined for other tokens and for invalid numbers. */
  value: ScriptValue | undefined;
  /** The content of a string literal (doubled quotes reduced); undefined for other tokens. */
  stringValue: string | undefined;

  /** @internal */
  constructor(
    /** @internal */ readonly source: SourceText,
    readonly kind: ScriptTokenKind,
    /** The UTF-16 offset of the first code unit. */
    readonly offset: number,
    end: number,
    readonly leadingTrivia: readonly ScriptTrivia[],
    tokenClass: ScriptTokenClass,
  ) {
    super();
    this.length = end - offset;
    this.text = source.slice(offset, end);
    this.tokenClass = tokenClass;
  }

  get isKeyword(): boolean {
    return isKeywordKind(this.kind);
  }

  /** The identifier text as written, or the keyword's canonical spelling. */
  get canonicalText(): string {
    return Keywords.spelling(this.kind) ?? this.text;
  }

  get end(): number {
    return this.offset + this.length;
  }

  override get span(): SourceSpan {
    return this.source.span(this.offset, this.offset + this.length);
  }

  override get fullSpan(): SourceSpan {
    return this.source.span(this.leadingTrivia.length > 0 ? this.leadingTrivia[0].offset : this.offset, this.offset + this.length);
  }

  override writeTo(out: string[]): void {
    for (const t of this.leadingTrivia) out.push(t.text);
    out.push(this.text);
  }

  override get firstToken(): ScriptToken {
    return this;
  }

  override get lastToken(): ScriptToken {
    return this;
  }

  override toString(): string {
    return `${tokenKindName(this.kind)} '${this.text}'`;
  }
}

const WORDS = new Map<string, ScriptTokenKind>();
KEYWORD_SPELLINGS.forEach((s, i) => WORDS.set(ASCII.lower(s), (FIRST_KEYWORD + i) as ScriptTokenKind));

const STRING_FUNCTION_NAMES = ['Left', 'Right', 'Mid', 'UCase', 'LCase', 'Trim', 'LTrim', 'RTrim', 'Space', 'String', 'Chr', 'Str', 'Hex', 'Oct'];
const STRING_FUNCTIONS = new Set(STRING_FUNCTION_NAMES.map((n) => ASCII.lower(n)));

const UNSUPPORTED = new Map<ScriptTokenKind, string>([
  [ScriptTokenKind.declare, 'Declare is not available: scripts cannot call native code; use a host object (CharacterScript.md §10.2).'],
  [ScriptTokenKind.each, 'For Each is not available; use For with LBound and UBound.'],
  [ScriptTokenKind.goSub, 'GoSub is not available; call a Sub procedure.'],
  [ScriptTokenKind.like, 'Like is not available in version 1; use InStr or compare strings.'],
  [ScriptTokenKind.local, 'This declaration form is not available; use Dim (module or procedure) or Static.'],
  [ScriptTokenKind.shared, 'This declaration form is not available; use Dim (module or procedure) or Static.'],
  [ScriptTokenKind.global, 'This declaration form is not available; use Dim (module or procedure) or Static.'],
  [ScriptTokenKind.me, 'Me is not available: a script is one module, not a class.'],
  [ScriptTokenKind.new, 'New is not available: there are no classes; obtain objects with LoadCharacter, HostCharacter, HostObject or LoadResource.'],
  [ScriptTokenKind.object, 'Object is not available; declare the specific type (Character, Resource or a host interface).'],
  [ScriptTokenKind.paramArray, 'ParamArray is not available; pass an array parameter.'],
  [ScriptTokenKind.property, 'Property procedures are not available; use Sub and Function.'],
  [ScriptTokenKind.stop, 'Stop is not available; use a debugger breakpoint.'],
  [ScriptTokenKind.variant, 'Variant is not available; declare a specific type.'],
  [ScriptTokenKind.in, 'For Each … In is not available; use For with LBound and UBound.'],
  [ScriptTokenKind.goTo, 'GoTo is available only in On Error GoTo.'],
]);

/** Reserved words (CharacterScript.md §4.3), the string-function names (§4.2, §11) and their canonical spellings. */
export const Keywords = {
  /** The canonical spellings of the reserved words in token-kind order. */
  spellings: KEYWORD_SPELLINGS as readonly string[],

  /** The keyword kind of a word (ASCII case ignored), or undefined when it is not reserved. */
  lookup(word: string): ScriptTokenKind | undefined {
    return WORDS.get(ASCII.lower(word));
  },

  /** The canonical spelling of a keyword kind (§4.3), or undefined when `kind` is not a keyword. */
  spelling(kind: ScriptTokenKind): string | undefined {
    return kind >= FIRST_KEYWORD ? KEYWORD_SPELLINGS[kind - FIRST_KEYWORD] : undefined;
  },

  /** The names of §11 marked "$ form" in canonical spelling (without `$`). */
  stringFunctionNames: STRING_FUNCTION_NAMES as readonly string[],

  isStringFunction(name: string): boolean {
    return STRING_FUNCTIONS.has(ASCII.lower(name));
  },

  /** Reserved words without a meaning in version 1 (§4.3), with the alternative a `not-supported` diagnostic names. */
  unsupported(kind: ScriptTokenKind): string | undefined {
    return UNSUPPORTED.get(kind);
  },
} as const;

