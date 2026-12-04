// Translated from CharacterRuntime.NET (MIT).

import { Lexer } from './lexer.js';
import { Parser } from './parser.js';
import { ScriptDiagnostic, ScriptDiagnosticCodes, ScriptLimits, type ScriptLimitValues } from './script-diagnostic.js';
import { ProcedureDeclaration, type ScriptNode } from './script-nodes.js';
import { ScriptParseResult, ScriptSyntaxTree } from './script-syntax-tree.js';
import type { ScriptToken } from './script-token.js';
import { SourceSpan, SourceText } from './source-text.js';

/** Limits given to `parseScript`: a `ScriptLimits` or the values that differ from the defaults. */
export type ScriptLimitsInput = ScriptLimits | Partial<ScriptLimitValues>;

/** The limits to use; throws `ScriptLimitsOutOfRange` (misuse of the API) when a limit is outside 1 … twice its default. */
export function checkedLimits(limits: ScriptLimitsInput | undefined): ScriptLimits {
  if (limits === undefined) return ScriptLimits.default;
  const result = limits instanceof ScriptLimits ? limits : new ScriptLimits(limits);
  result.validate();
  return result;
}

/**
 * Parses a script (CharacterScript.md §10.1 `parse`): never throws for problems in the text, only for invalid `limits` (misuse).
 *
 * - A string is UTF-16 text: a leading U+FEFF is ignored like a UTF-8 byte-order mark (offsets exclude it); an unpaired surrogate is
 *   `invalid-encoding` at that code unit; the size limit applies to the UTF-8 length.
 * - A `Uint8Array` is UTF-8 (§4.1): the size limit applies to the bytes as given; a leading byte-order mark is ignored; invalid UTF-8 is
 *   `invalid-encoding` at the first invalid byte.
 */
export function parseScript(source: string | Uint8Array, limits?: ScriptLimitsInput): ScriptParseResult {
  const checked = checkedLimits(limits);
  return typeof source === 'string' ? parseText(source, checked) : parseBytes(source, checked);
}

function failed(diagnostic: ScriptDiagnostic): ScriptParseResult {
  return new ScriptParseResult(undefined, [diagnostic]);
}

function tooLarge(bytes: number, limits: ScriptLimits): ScriptParseResult {
  return failed(new ScriptDiagnostic(ScriptDiagnosticCodes.documentTooLarge, 'error', SourceSpan.origin,
    `The script has ${bytes} bytes; at most ${limits.maxScriptBytes} are allowed (CharacterScript.md §17).`));
}

/** UTF-8 length of well-formed UTF-16 text. */
function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const u = text.charCodeAt(i);
    if (u < 0x80) n += 1;
    else if (u < 0x800) n += 2;
    else if (u >= 0xd800 && u < 0xdc00) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

function parseText(input: string, limits: ScriptLimits): ScriptParseResult {
  const text = input.charCodeAt(0) === 0xfeff ? input.substring(1) : input;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xd800 || c > 0xdfff) continue;
    if (c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) { i++; continue; }
    }
    const source = new SourceText(text);
    return failed(new ScriptDiagnostic(ScriptDiagnosticCodes.invalidEncoding, 'error', source.span(i, i + 1),
      'The text contains an unpaired surrogate (CharacterScript.md §4.1).'));
  }
  const bytes = utf8Length(text);
  return bytes > limits.maxScriptBytes ? tooLarge(bytes, limits) : parseValid(text, limits);
}

function parseBytes(input: Uint8Array, limits: ScriptLimits): ScriptParseResult {
  if (input.length > limits.maxScriptBytes) return tooLarge(input.length, limits);
  const body = input.length >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf ? input.subarray(3) : input;
  const invalid = firstInvalidUtf8(body);
  if (invalid >= 0) {
    const source = new SourceText(decodeUtf8(body.subarray(0, invalid)));
    return failed(new ScriptDiagnostic(ScriptDiagnosticCodes.invalidEncoding, 'error', source.span(source.length, source.length),
      `Invalid UTF-8 at byte ${invalid} (CharacterScript.md §4.1).`));
  }
  return parseValid(decodeUtf8(body), limits);
}

/** The index of the first byte of the first ill-formed sequence (Unicode Table 3-7), or −1. */
export function firstInvalidUtf8(bytes: Uint8Array): number {
  const end = bytes.length;
  const cont = (j: number, lo = 0x80, hi = 0xbf): boolean => j < end && bytes[j] >= lo && bytes[j] <= hi;
  let i = 0;
  while (i < end) {
    const b = bytes[i];
    if (b <= 0x7f) i += 1;
    else if (b >= 0xc2 && b <= 0xdf) { if (!cont(i + 1)) return i; i += 2; }
    else if (b === 0xe0) { if (!cont(i + 1, 0xa0, 0xbf) || !cont(i + 2)) return i; i += 3; }
    else if ((b >= 0xe1 && b <= 0xec) || b === 0xee || b === 0xef) { if (!cont(i + 1) || !cont(i + 2)) return i; i += 3; }
    else if (b === 0xed) { if (!cont(i + 1, 0x80, 0x9f) || !cont(i + 2)) return i; i += 3; }
    else if (b === 0xf0) { if (!cont(i + 1, 0x90, 0xbf) || !cont(i + 2) || !cont(i + 3)) return i; i += 4; }
    else if (b >= 0xf1 && b <= 0xf3) { if (!cont(i + 1) || !cont(i + 2) || !cont(i + 3)) return i; i += 4; }
    else if (b === 0xf4) { if (!cont(i + 1, 0x80, 0x8f) || !cont(i + 2) || !cont(i + 3)) return i; i += 4; }
    else return i;
  }
  return -1;
}

/** Decodes well-formed UTF-8 (checked by `firstInvalidUtf8`). */
function decodeUtf8(bytes: Uint8Array): string {
  const parts: string[] = [];
  let units: number[] = [];
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    let cp: number;
    if (b < 0x80) { cp = b; i += 1; }
    else if (b < 0xe0) { cp = ((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f); i += 2; }
    else if (b < 0xf0) { cp = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f); i += 3; }
    else {
      cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      i += 4;
    }
    if (cp >= 0x10000) {
      cp -= 0x10000;
      units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      units.push(cp);
    }
    if (units.length >= 8192) {
      parts.push(String.fromCharCode(...units));
      units = [];
    }
  }
  if (units.length > 0) parts.push(String.fromCharCode(...units));
  return parts.join('');
}

/**
 * After a parse error the rest of the logical line is skipped, so a logical line has at most one parse diagnostic: the first by
 * position. Logical lines end at line ends that are not part of a line continuation.
 */
function firstPerLogicalLine(source: SourceText, tokens: readonly ScriptToken[], diagnostics: readonly ScriptDiagnostic[]): ScriptDiagnostic[] {
  const continued = new Set<number>();
  for (const token of tokens) {
    for (const trivia of token.leadingTrivia) {
      if (trivia.kind === 'lineContinuation') continued.add(trivia.offset + trivia.text.indexOf('\n'));
    }
  }
  const ends: number[] = [];
  const text = source.text;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0x0a && !continued.has(i)) ends.push(i);
  const seen = new Set<number>();
  const kept: ScriptDiagnostic[] = [];
  const ordered = diagnostics.map((d, i) => ({ d, i })).sort((a, b) => a.d.span.start - b.d.span.start || a.i - b.i);
  for (const { d } of ordered) {
    // the first line end ≥ the diagnostic's start
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid] < d.span.start) lo = mid + 1;
      else hi = mid;
    }
    if (!seen.has(lo)) {
      seen.add(lo);
      kept.push(d);
    }
  }
  return kept;
}

function parseValid(text: string, limits: ScriptLimits): ScriptParseResult {
  const source = new SourceText(text);
  const diagnostics: ScriptDiagnostic[] = [];
  const tokens = Lexer.tokenize(source, limits, diagnostics);
  const { root, consumedEnd } = Parser.parse(source, tokens, limits, diagnostics);
  if (root === undefined) {
    const kept = diagnostics.filter((d) => d.span.start < consumedEnd || d.code === ScriptDiagnosticCodes.unsupportedVersion);
    return new ScriptParseResult(undefined, ScriptDiagnosticCodes.normalize(kept));
  }
  const statements: ScriptNode[] = [];
  for (const member of root.members) {
    if (!(member instanceof ProcedureDeclaration)) continue;
    for (const node of member.descendantsAndSelf()) {
      if (!node.isStatement) continue;
      node.statementId = statements.length;
      statements.push(node);
    }
  }
  const normalized = ScriptDiagnosticCodes.normalize(firstPerLogicalLine(source, tokens, diagnostics));
  return new ScriptParseResult(new ScriptSyntaxTree(source, root, normalized, limits, statements), normalized);
}
