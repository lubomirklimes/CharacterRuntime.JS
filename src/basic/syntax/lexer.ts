// Translated from CharacterRuntime.NET (MIT).

import { ScriptValue } from '../values/script-value.js';
import { ScriptFormatting } from '../values/value-contracts.js';
import { ScriptDiagnostic, ScriptDiagnosticCodes as C, type ScriptLimits } from './script-diagnostic.js';
import { Keywords, ScriptToken, ScriptTokenKind as K, type ScriptTokenClass, type ScriptTokenKind, type ScriptTrivia, type ScriptTriviaKind } from './script-token.js';
import type { SourceText } from './source-text.js';

const LF = 0x0a, CR = 0x0d, SPACE = 0x20, TAB = 0x09, APOSTROPHE = 0x27, UNDERSCORE = 0x5f, DOT = 0x2e, AMPERSAND = 0x26, QUOTE = 0x22;
const DOLLAR = 0x24;

/** Line continuations allowed in one logical line (§4.1). */
const MAX_CONTINUATIONS = 24;
/** Identifier length (§4.2). */
const MAX_IDENTIFIER_LENGTH = 255;

const TYPE_KEYWORDS = new Set<ScriptTokenKind>([K.boolean, K.byte, K.double, K.integer, K.long, K.single, K.string]);

function isLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}
function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}
function isWordChar(c: number): boolean {
  return isLetter(c) || isDigit(c) || c === UNDERSCORE;
}
function isHex(c: number): boolean {
  return isDigit(c) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66);
}

/** UTF-8 length of a range of well-formed UTF-16 code units. */
function utf8Count(text: string, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    const u = text.charCodeAt(i);
    if (u < 0x80) n += 1;
    else if (u < 0x800) n += 2;
    else if (u >= 0xd800 && u < 0xdc00) n += 4;   // with its low surrogate (the text is well-formed)
    else if (u >= 0xdc00 && u < 0xe000) continue;
    else n += 3;
  }
  return n;
}

function hex4(v: number): string {
  return v.toString(16).toUpperCase().padStart(4, '0');
}

/**
 * The lexer (CharacterScript.md §4, §15.1). Produces every token with its leading trivia, so that the tokens reproduce the text exactly.
 * A `newLine` token ends each logical line that contains a token; blank lines, comment-only lines, comments, `Rem` comments, whitespace
 * and line continuations are trivia. Refused characters become `skipped` trivia with a diagnostic, so the parser never sees them. Works
 * on UTF-16 code units (the offsets of §4.1). Iterative throughout.
 */
export class Lexer {
  private readonly text: string;
  private readonly diagnostics: ScriptDiagnostic[] = [];
  private readonly tokens: ScriptToken[] = [];
  private trivia: ScriptTrivia[] = [];
  private position = 0;
  private lineHasTokens = false;
  private statementStart = true;
  private continuations = 0;

  private constructor(private readonly source: SourceText, private readonly limits: ScriptLimits) {
    this.text = source.text;
  }

  static tokenize(source: SourceText, limits: ScriptLimits, diagnostics: ScriptDiagnostic[]): ScriptToken[] {
    const lexer = new Lexer(source, limits);
    lexer.checkLineLengths();
    lexer.run();
    diagnostics.push(...lexer.diagnostics);
    return lexer.tokens;
  }

  private report(code: string, start: number, end: number, message: string): void {
    this.diagnostics.push(new ScriptDiagnostic(code, 'error', this.source.span(start, end), message));
  }

  private checkLineLengths(): void {
    const text = this.text;
    let lineStart = 0;
    for (let i = 0; i <= text.length; i++) {
      if (i < text.length && text.charCodeAt(i) !== LF) continue;
      const end = i > lineStart && text.charCodeAt(i - 1) === CR && i < text.length ? i - 1 : i;
      const bytes = utf8Count(text, lineStart, end);
      if (bytes > this.limits.maxLineBytes) {
        this.report(C.lineTooLong, lineStart, end,
          `A physical line has ${bytes} bytes; at most ${this.limits.maxLineBytes} are allowed (CharacterScript.md §4.1).`);
      }
      lineStart = i + 1;
    }
  }

  /** The code unit `ahead` positions further, or 0 past the end. */
  private peek(ahead = 0): number {
    const i = this.position + ahead;
    return i < this.text.length ? this.text.charCodeAt(i) : 0;
  }

  private atLineEnd(index: number): boolean {
    const text = this.text;
    return index >= text.length || text.charCodeAt(index) === LF
      || (text.charCodeAt(index) === CR && index + 1 < text.length && text.charCodeAt(index + 1) === LF);
  }

  private lineEndLength(index: number): number {
    return index >= this.text.length ? 0 : this.text.charCodeAt(index) === LF ? 1 : 2;
  }

  private addTrivia(kind: ScriptTriviaKind, start: number): void {
    this.trivia.push({ kind, text: this.source.slice(start, this.position), offset: start });
  }

  private emit(kind: ScriptTokenKind, start: number, tokenClass: ScriptTokenClass): ScriptToken {
    const token = new ScriptToken(this.source, kind, start, this.position, this.trivia, tokenClass);
    this.trivia = [];
    this.tokens.push(token);
    if (kind !== K.newLine && kind !== K.endOfFile) this.lineHasTokens = true;
    this.statementStart = kind === K.colon || kind === K.newLine || kind === K.then || kind === K.else;
    return token;
  }

  private run(): void {
    const text = this.text;
    while (this.position < text.length) {
      const c = text.charCodeAt(this.position);
      const start = this.position;
      if (c === SPACE || c === TAB) {
        while (this.peek() === SPACE || this.peek() === TAB) this.position++;
        this.addTrivia('whitespace', start);
      } else if (c === LF || (c === CR && this.peek(1) === LF)) {
        this.position += c === LF ? 1 : 2;
        if (this.lineHasTokens) {
          this.emit(K.newLine, start, 'none');
          this.lineHasTokens = false;
        } else {
          this.addTrivia('endOfLine', start);
          this.statementStart = true;
        }
        this.continuations = 0;
      } else if (c === APOSTROPHE) {
        this.skipToLineEnd();
        this.addTrivia('comment', start);
      } else if (c === UNDERSCORE && this.position > 0
        && (text.charCodeAt(this.position - 1) === SPACE || text.charCodeAt(this.position - 1) === TAB) && this.atLineEnd(this.position + 1)) {
        this.position += 1 + this.lineEndLength(this.position + 1);
        this.addTrivia('lineContinuation', start);
        this.continuations++;
        if (this.continuations === MAX_CONTINUATIONS + 1) {
          const ls = this.lineStartOf(start);
          this.report(C.lineTooLong, ls, ls, `A logical line may have at most ${MAX_CONTINUATIONS} line continuations (CharacterScript.md §4.1).`);
        }
      } else if (isLetter(c)) this.lexWord(start);
      else if (isDigit(c) || (c === DOT && isDigit(this.peek(1)))) this.lexNumber(start);
      else if (c === AMPERSAND && [0x48, 0x68, 0x4f, 0x6f].includes(this.peek(1))) this.lexRadix(start);
      else if (c === QUOTE) this.lexString(start);
      else if (!this.lexOperator(start)) {
        const next = this.peek(1);
        const pair = c >= 0xd800 && c < 0xdc00 && next >= 0xdc00 && next < 0xe000;
        this.position += pair ? 2 : 1;
        this.addTrivia('skipped', start);
        let message: string;
        if (c > 127 || c < 0x20 || c === 0x7f) {
          const scalar = pair ? 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00) : c;
          message = `The character U+${hex4(scalar)} is not allowed outside strings and comments; only ASCII is (CharacterScript.md §4.1).`;
        } else {
          message = `The character '${this.source.slice(start, this.position)}' cannot start a token (CharacterScript.md §4.2).`;
        }
        this.report(C.invalidCharacter, start, this.position, message);
      }
    }
    if (this.lineHasTokens) this.emit(K.newLine, this.position, 'none');
    this.emit(K.endOfFile, this.position, 'none');
  }

  /** Skips a comment to the end of its line; a CR not followed by LF is `invalid-character` there too (§4.1). */
  private skipToLineEnd(): void {
    while (!this.atLineEnd(this.position)) {
      this.reportLoneCarriageReturn(this.position);
      this.position++;
    }
  }

  private reportLoneCarriageReturn(index: number): void {
    if (this.text.charCodeAt(index) === CR) {
      this.report(C.invalidCharacter, index, index + 1, 'A CR that is not followed by LF is not a line end (CharacterScript.md §4.1).');
    }
  }

  /** The offset of the start of the physical line containing `index` (`line-too-long` is reported at column 1, §16.3). */
  private lineStartOf(index: number): number {
    let i = index;
    while (i > 0 && this.text.charCodeAt(i - 1) !== LF) i--;
    return i;
  }

  private lexWord(start: number): void {
    while (isWordChar(this.peek())) this.position++;
    const word = this.source.slice(start, this.position);
    if (this.peek() === DOLLAR && Keywords.isStringFunction(word)) {
      this.position++;
      this.emit(K.stringFunctionName, start, 'identifier');
      return;
    }
    const keyword = Keywords.lookup(word);
    if (keyword === K.rem && this.statementStart && (this.peek() === SPACE || this.peek() === TAB || this.atLineEnd(this.position))) {
      this.skipToLineEnd();
      this.addTrivia('remComment', start);
      return;
    }
    if (keyword !== undefined) {
      this.emit(keyword, start, TYPE_KEYWORDS.has(keyword) ? 'typeName' : 'keyword');
      return;
    }
    const length = this.position - start;
    if (length > MAX_IDENTIFIER_LENGTH) {
      this.report(C.unexpectedToken, start, this.position,
        `An identifier has ${length} characters; at most ${MAX_IDENTIFIER_LENGTH} are allowed (CharacterScript.md §4.2).`);
    }
    this.emit(K.identifier, start, 'identifier');
    this.checkSuffix();
  }

  /**
   * A type-suffix character directly after an identifier or a number (§4.2). `%`, `!`, `#`, `@` and `$` always are; `&` and `^` only
   * when the next character cannot begin an operand (otherwise they are the operators, as in `2^3` and `a&b`).
   */
  private checkSuffix(): void {
    const c = this.peek();
    let suffix = c === 0x25 || c === 0x21 || c === 0x23 || c === 0x40 || c === DOLLAR;
    if (c === AMPERSAND || c === 0x5e) {
      const next = this.peek(1);
      suffix = !(isLetter(next) || isDigit(next) || next === DOT || next === QUOTE || next === 0x28 || next === 0x2d || next === AMPERSAND);
    }
    if (!suffix) return;
    const start = this.position;
    this.position++;
    this.addTrivia('skipped', start);
    this.report(C.typeSuffix, start, this.position, c === DOLLAR
      ? "'$' may follow only the string-function names of CharacterScript.md §11 (Left$, Mid$, …); declare the type with As."
      : `Type suffixes such as '${this.source.slice(start, this.position)}' are not part of CharacterScript; declare the type with As (CharacterScript.md §4.2).`);
  }

  private lexNumber(start: number): void {
    let floating = false;
    while (isDigit(this.peek())) this.position++;
    if (this.peek() === DOT) {
      floating = true;
      this.position++;
      while (isDigit(this.peek())) this.position++;
    }
    if ((this.peek() === 0x45 || this.peek() === 0x65)
      && (isDigit(this.peek(1)) || ((this.peek(1) === 0x2b || this.peek(1) === 0x2d) && isDigit(this.peek(2))))) {
      floating = true;
      this.position += 2;
      while (isDigit(this.peek())) this.position++;
    }
    let malformed = false;
    if (isWordChar(this.peek()) || this.peek() === DOT) {
      malformed = true;
      while (isWordChar(this.peek()) || this.peek() === DOT) this.position++;
    }
    const literal = this.source.slice(start, this.position);
    const token = this.emit(floating ? K.floatLiteral : K.integerLiteral, start, floating ? 'floatLiteral' : 'integerLiteral');
    if (malformed) {
      this.report(C.invalidNumber, start, this.position, `'${literal}' is not a number (CharacterScript.md §4.2).`);
      return;
    }
    if (floating) {
      const v = Lexer.double(ScriptFormatting.parseFloatLiteral(literal));
      if (v !== undefined) token.value = v;
      else this.report(C.invalidNumber, start, this.position, `The literal ${literal} is too large for a Double (CharacterScript.md §4.2).`);
    } else {
      let i = 0;
      while (i < literal.length - 1 && literal.charCodeAt(i) === 0x30) i++;
      const digits = literal.length - i;
      if (digits <= 10 && Number(literal.substring(i)) <= 2147483647) {
        const n = Number(literal.substring(i));
        token.value = n <= 32767 ? ScriptValue.integer(n) : ScriptValue.long(n);
      } else {
        const v = Lexer.double(ScriptFormatting.parseFloatLiteral(literal + '.'));
        if (v !== undefined) token.value = v;
        else this.report(C.invalidNumber, start, this.position, `The literal ${literal} is too large for a Double (CharacterScript.md §4.2).`);
      }
    }
    this.checkSuffix();
  }

  private static double(value: number | undefined | null): ScriptValue | undefined {
    return value === undefined || value === null ? undefined : ScriptValue.double(value);
  }

  private lexRadix(start: number): void {
    const hex = this.peek(1) === 0x48 || this.peek(1) === 0x68;
    this.position += 2;
    const digitsStart = this.position;
    while (hex ? isHex(this.peek()) : this.peek() >= 0x30 && this.peek() <= 0x37) this.position++;
    const count = this.position - digitsStart;
    const malformed = isWordChar(this.peek());
    while (isWordChar(this.peek())) this.position++;
    const token = this.emit(K.integerLiteral, start, 'integerLiteral');
    const literal = this.source.slice(start, this.position);
    let value = 0;
    let tooLarge = false;
    if (!malformed && count > 0) {
      for (let i = digitsStart; i < digitsStart + count; i++) {
        const d = this.text.charCodeAt(i);
        const digit = isDigit(d) ? d - 0x30 : (d | 0x20) - 0x61 + 10;
        value = value * (hex ? 16 : 8) + digit;
        if (value > 0xffffffff) {
          tooLarge = true;
          break;
        }
      }
    }
    if (malformed || count === 0 || count > (hex ? 8 : 11) || tooLarge) {
      this.report(C.invalidNumber, start, this.position, hex
        ? `'${literal}' is not a hexadecimal literal: &H needs 1 to 8 hexadecimal digits (CharacterScript.md §4.2).`
        : `'${literal}' is not an octal literal: &O needs 1 to 11 octal digits with a value below 2^32 (CharacterScript.md §4.2).`);
      return;
    }
    token.value = ScriptValue.long(value | 0);
    this.checkSuffix();
  }

  private lexString(start: number): void {
    this.position++;
    let content = '';
    let from = this.position;
    let closed = false;
    while (!this.atLineEnd(this.position)) {
      const c = this.text.charCodeAt(this.position);
      if (c === QUOTE) {
        if (this.peek(1) === QUOTE) {
          content += this.text.substring(from, this.position + 1);
          this.position += 2;
          from = this.position;
          continue;
        }
        content += this.text.substring(from, this.position);
        from = -1;
        this.position++;
        closed = true;
        break;
      }
      this.reportLoneCarriageReturn(this.position);
      this.position++;
    }
    if (from >= 0) content += this.text.substring(from, this.position);
    const token = this.emit(K.stringLiteral, start, 'stringLiteral');
    token.stringValue = content;
    if (!closed) this.report(C.unterminatedString, start, this.position, 'A string literal must end with " on the same line (CharacterScript.md §4.2).');
  }

  private lexOperator(start: number): boolean {
    const c = this.text.charCodeAt(this.position);
    const n = this.peek(1);
    let kind: ScriptTokenKind;
    let length = 1;
    switch (c) {
      case 0x2b: kind = K.plus; break;
      case 0x2d: kind = K.minus; break;
      case 0x2a: kind = K.asterisk; break;
      case 0x2f: kind = K.slash; break;
      case 0x5c: kind = K.backslash; break;
      case 0x5e: kind = K.caret; break;
      case AMPERSAND: kind = K.ampersand; break;
      case 0x3d: kind = K.equals; break;
      case 0x3c:
        if (n === 0x3e) { kind = K.notEquals; length = 2; } else if (n === 0x3d) { kind = K.lessOrEqual; length = 2; } else kind = K.less;
        break;
      case 0x3e:
        if (n === 0x3d) { kind = K.greaterOrEqual; length = 2; } else kind = K.greater;
        break;
      case 0x28: kind = K.openParen; break;
      case 0x29: kind = K.closeParen; break;
      case 0x2c: kind = K.comma; break;
      case DOT: kind = K.dot; break;
      case 0x3a:
        if (n === 0x3d) { kind = K.colonEquals; length = 2; } else kind = K.colon;
        break;
      default: return false;
    }
    this.position += length;
    const punctuation = kind === K.openParen || kind === K.closeParen || kind === K.comma || kind === K.dot || kind === K.colon;
    this.emit(kind, start, punctuation ? 'punctuation' : 'operator');
    return true;
  }
}
