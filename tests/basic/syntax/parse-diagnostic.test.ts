import { describe, expect, it } from 'vitest';
import {
  AssignmentStatement, InvalidStatement, parseScript, ScriptLimits, ScriptLimitsOutOfRange, TypeDeclaration, type ProcedureDeclaration,
} from '../../../src/basic/syntax/index.js';
import { parse, parseCodes } from './support.js';

/** Every parse diagnostic code of CharacterScript.md §16.3, its position, error recovery and the limits. */
const inMain = (statements: string): string => 'Public Sub InMain()\n' + statements + '\nEnd Sub\n';
const found = (body: string): [string, number, number][] => parse(body).diagnostics.map((d) => [d.code, d.span.startLine, d.span.startColumn]);

describe('parse diagnostics', () => {
  const cases: [string, string][] = [
    [inMain('Dim X As Long\nX = 1 ~ 2'), 'invalid-character'],
    [inMain('Dim X As String\nX = "é" & é'), 'invalid-character'],
    [inMain('Dim X As String\nX = "abc'), 'unterminated-string'],
    [inMain('Dim X As Double\nX = 1.2.3'), 'invalid-number'],
    [inMain('Dim X As Double\nX = 12abc'), 'invalid-number'],
    [inMain('Dim X As Double\nX = 1E999'), 'invalid-number'],
    [inMain('Dim X As Long\nX = &H123456789'), 'invalid-number'],
    [inMain('Dim X As Long\nX = &HG'), 'invalid-number'],
    [inMain('Dim X As Long\nX = &O77777777777'), 'invalid-number'],
    [inMain('Dim X As Long\nX% = 1'), 'type-suffix'],
    [inMain('Dim X As Long\nX = 1#'), 'type-suffix'],
    [inMain('Dim X As String\nX = Foo$'), 'type-suffix'],
    [inMain('Dim X As Long\nX = 1 +'), 'unexpected-token'],
    [inMain('Dim ' + 'A'.repeat(256) + ' As Long'), 'unexpected-token'],
    [inMain('Dim Next As Long'), 'reserved-word'],
    [inMain('GoSub There'), 'not-supported'],
    [inMain('Dim X As Variant'), 'not-supported'],
    [inMain('Dim O As New Character'), 'not-supported'],
    [inMain('Resume'), 'not-supported'],
    [inMain('Dim S As String * 5'), 'not-supported'],
    ['Public X As Long\n', 'not-supported'],
    ['Option Base 1\n', 'not-supported'],
    ['Public Type T\nX As Long\nEnd Type\n', 'not-supported'],
    ['Event E(X As Long)\n', 'not-supported'],
    ['Event E(Optional ByVal X As Long)\n', 'not-supported'],
    [inMain('Dim X As Double\nX = Rnd(1)'), 'not-supported'],
    [inMain('Dim B As Boolean\nB = "a" Like "b"'), 'not-supported'],
    [inMain('Start: Sleep 1'), 'label-not-alone'],
    [inMain('Dim C As Character\nC.Play("Wave", True)'), 'call-parentheses'],
    [inMain('If True Then If False Then Sleep 1'), 'nested-single-line-if'],
    [inMain('If True Then\nSleep 1'), 'block-mismatch'],
    [inMain('Sleep 1\nEnd If'), 'block-mismatch'],
    [inMain('Dim I As Long, J As Long\nFor I = 1 To 2\nFor J = 1 To 2\nNext I\nNext J'), 'block-mismatch'],
    [inMain('If True Then\nElse\nElseIf False Then\nEnd If'), 'block-mismatch'],
    ['Public Sub InMain()\nSleep 1\n', 'block-mismatch'],
    ['End Sub\n', 'block-mismatch'],
  ];
  for (const [body, code] of cases) {
    it(`reports ${code}: ${body.replace(/\n/g, ' / ').slice(0, 70)}`, () => {
      const result = parse(body);
      expect(result.diagnostics.map((d) => d.code)).toContain(code);
      for (const d of result.diagnostics) {
        expect(d.category).toBe('parse');
        expect(d.isError).toBe(true);
      }
      expect(result.success).toBe(false);
      if (result.tree !== undefined) expect(result.tree.toFullString()).toBe('Version 1.0\n' + body);
    });
  }

  it('missing and unsupported versions', () => {
    expect(parseCodes('Public Sub InMain()\nEnd Sub\n', false)).toEqual(['missing-version']);
    expect(parseCodes('', false)).toEqual(['missing-version']);
    expect(parseCodes('Version 2.0\nPublic Sub InMain()\nEnd Sub\n', false)).toEqual(['unsupported-version']);
    expect(parseCodes('Version 1.1\n', false)).toEqual(['unsupported-version']);
    expect(parseCodes("' comment first\nVersion 1.0\n", false)).toEqual([]);
    expect(parseCodes('version 1.0\n', false)).toEqual([]);
  });

  for (const line of ['Version 0.0', 'Version 0.9', 'Version 00.5', 'Version 2.0', 'Version 1.1', 'Version 1.00000000000000000001', 'Version 100000000000000000001.0']) {
    it(`unsupported version: ${line}`, () => {
      const result = parseScript(line + '\nPublic Sub Main()\nX = ~\nEnd Sub\n');
      expect(result.diagnostics).toHaveLength(1);
      const d = result.diagnostics[0];
      expect(d.code).toBe('unsupported-version');
      expect([d.span.startLine, d.span.startColumn]).toEqual([1, 9]);
      expect(result.tree).toBeUndefined();
    });
  }

  for (const [line, major, minor] of [['Version 1.0', 1, 0], ['Version 01.00', 1, 0], ['Version 0000000000001.0000000000000', 1, 0]] as const) {
    it(`supported version: ${line}`, () => {
      const t = parseScript(line + '\n').tree!;
      expect(t.diagnostics).toEqual([]);
      expect([t.root.version!.major, t.root.version!.minor]).toEqual([major, minor]);
    });
  }

  for (const line of ['Version 1', 'Version 1.', 'Version .5', 'Version 1.0E0', 'Version "1.0"', 'Version', 'Version -1.0']) {
    it(`malformed version line: ${line}`, () => expect(parseCodes(line + '\n', false)).toEqual(['unexpected-token']));
  }

  it('refuses a lone carriage return everywhere', () => {
    expect(parseCodes(inMain('Dim S As String\nS = "a\rb"'))).toEqual(['invalid-character']);
    expect(parseCodes(inMain("Sleep 1 ' a\rb"))).toEqual(['invalid-character']);
    expect(parseCodes(inMain('Rem a\rb'))).toEqual(['invalid-character']);
    expect(found(inMain("Sleep 1 ' a\rb"))).toEqual([['invalid-character', 3, 12]]);
  });

  it('limits identifiers and continuations', () => {
    expect(parseCodes(inMain('Dim ' + 'A'.repeat(255) + ' As Long'))).toEqual([]);
    expect(parseCodes(inMain('Dim ' + 'A'.repeat(256) + ' As Long'))).toEqual(['unexpected-token']);
    const continued = (n: number): string => 'Dim X As Long\nX = 1' + ' _\n+ 1'.repeat(n);
    expect(parseCodes(inMain(continued(24)))).toEqual([]);
    expect(found(inMain(continued(25)))).toEqual([['line-too-long', 28, 1]]);
    // a comment cannot be continued: the next line is a statement of its own
    expect(parseCodes(inMain("Sleep 1 ' comment _\n+ 1"))).toEqual(['unexpected-token']);
    // line length counts UTF-8 bytes of the physical line without its line end, reported at column 1
    const limits = ScriptLimits.default.with({ maxLineBytes: 20 });
    expect(parseCodes(inMain("Sleep 1 ' 1234567890").replace(/\n/g, '\r\n'), true, limits)).toEqual([]);
    const tooLong = parse(inMain("Sleep 1 ' 12345678901"), true, limits).diagnostics;
    expect(tooLong.map((d) => [d.code, d.span.startLine, d.span.startColumn])).toEqual([['line-too-long', 3, 1]]);
  });

  it('limits lines and documents', () => {
    const limits = { maxLineBytes: 40, maxScriptBytes: 200 };
    expect(parseCodes(inMain("Sleep 1 ' " + 'x'.repeat(40)), true, limits)).toContain('line-too-long');
    expect(parseCodes(inMain("Sleep 1 ' " + 'x'.repeat(28)), true, limits)).toEqual([]);
    expect(parseCodes(inMain('\n'.repeat(200)), true, limits)).toEqual(['document-too-large']);
    expect(parseCodes(inMain("Sleep 1 ' " + 'é'.repeat(16)), true, limits)).toContain('line-too-long');
    expect(parseCodes(inMain('Dim X As Long\nX = 1' + ' _\n+ 1'.repeat(25)))).toContain('line-too-long');
  });

  it('limits nesting without exhausting the stack', () => {
    const limits = { maxBlockNesting: 3, maxParallelNesting: 1 };
    const ifs = (n: number): string => 'If True Then\n'.repeat(n) + 'Sleep 1\n' + 'End If\n'.repeat(n);
    expect(parseCodes(inMain(ifs(3)), true, limits)).toEqual([]);
    expect(parseCodes(inMain(ifs(4)), true, limits)).toEqual(['nesting-too-deep']);
    const nested = 'Parallel\nBranch\nParallel\nBranch\nSleep 1\nBranch\nSleep 2\nEnd Parallel\nBranch\nSleep 3\nEnd Parallel';
    expect(parseCodes(inMain(nested), true, limits)).toEqual(['nesting-too-deep']);
    expect(parseCodes(inMain(ifs(5000)))).toContain('nesting-too-deep');
  });

  it('limits expressions', () => {
    const limits = { maxExpressionDepth: 4, maxExpressionNodes: 7 };
    expect(parseCodes(inMain('Dim X As Long\nX = 1 + 2 + 3'), true, limits)).toEqual([]);
    expect(parseCodes(inMain('Dim X As Long\nX = ((((1))))'), true, limits)).toEqual(['expression-too-complex']);
    expect(parseCodes(inMain('Dim X As Long\nX = 1 + 2 + 3 + 4 + 5'), true, limits)).toEqual(['expression-too-complex']);
    const open = Array(10).fill('('.repeat(900)).join(' _\n');
    const close = Array(10).fill(')'.repeat(900)).join(' _\n');
    expect(parseCodes(inMain('Dim X As Long\nX = ' + open + ' _\n1 _\n' + close))).toEqual(['expression-too-complex']);
  });

  it('encodings', () => {
    const invalid = parseScript(new Uint8Array([0x56, 0xc3, 0x28]));
    expect(invalid.diagnostics.map((d) => d.code)).toEqual(['invalid-encoding']);
    expect(invalid.tree).toBeUndefined();
    expect([invalid.diagnostics[0].span.startLine, invalid.diagnostics[0].span.startColumn]).toEqual([1, 2]);
    const surrogate = parseScript("Version 1.0\n'\uD800\n");
    expect(surrogate.diagnostics.map((d) => d.code)).toEqual(['invalid-encoding']);
    expect([surrogate.diagnostics[0].span.startLine, surrogate.diagnostics[0].span.startColumn]).toEqual([2, 2]);
    expect(parseScript("Version 1.0\n'\uDC00\uD800x\n").diagnostics.map((d) => d.code)).toEqual(['invalid-encoding']);
    expect(parseScript(new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('Version 1.0\n')])).success).toBe(true);
    expect(parseScript('﻿Version 1.0\n').success).toBe(true);
    // offsets exclude the byte-order mark
    const bom = parseScript('﻿Version 1.0\nPublic Sub Main()\nSleep ~\nEnd Sub\n');
    expect(bom.diagnostics[0].span.start).toBe('Version 1.0\nPublic Sub Main()\nSleep '.length);
    // overlong, surrogate and out-of-range encodings
    for (const bytes of [[0xc0, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82], [0xff]]) {
      expect(parseScript(new Uint8Array([0x27, ...bytes])).diagnostics.map((d) => d.code)).toEqual(['invalid-encoding']);
    }
    // 4-byte UTF-8 decodes to a surrogate pair
    const emoji = parseScript(new Uint8Array([...new TextEncoder().encode('Version 1.0\n\'😀\nPublic Sub Main()\nSleep ~\nEnd Sub\n')]));
    expect(emoji.tree!.text).toContain('😀');
    expect([emoji.diagnostics[0].span.startLine, emoji.diagnostics[0].span.startColumn]).toEqual([4, 7]);
  });

  it('counts UTF-16 code units in positions', () => {
    expect(found(inMain('Dim S As String\nS = "😀" ~'))).toEqual([['invalid-character', 4, 10]]);
    const text = 'Version 1.0\r\n' + inMain('Sleep 1 ~');
    const crlf = parseScript(text).diagnostics;
    expect(crlf.map((d) => [d.span.startLine, d.span.startColumn])).toEqual([[3, 9]]);
    expect(crlf[0].span.start).toBe(text.indexOf('~'));
    // an invalid non-ASCII scalar outside strings is reported once at its first code unit
    expect(found(inMain('Sleep 1 😀'))).toEqual([['invalid-character', 3, 9]]);
  });

  it('recovers at the next line', () => {
    const result = parse(inMain('Dim X As Long\nX = 1 +\nX = ~\nGoSub A\nX = 2'));
    // at most one parse diagnostic per logical line: "X = ~" gives invalid-character only
    expect(result.diagnostics.map((d) => d.code)).toEqual(['unexpected-token', 'invalid-character', 'not-supported']);
    const main = result.tree!.root.members[0] as ProcedureDeclaration;
    expect(main.body[main.body.length - 1]).toBeInstanceOf(AssignmentStatement);
    expect(main.body.filter((s) => s instanceof InvalidStatement)).toHaveLength(3);
  });

  const perLine: [string, string, number, number][] = [
    ['Public Sub Main()\n    RaiseEvent Out(2 × 3)\nEnd Sub', 'invalid-character', 3, 22],
    ['Public Sub Main()\n    RaiseEvent Say("abc)\n    Sleep 1\nEnd Sub', 'unterminated-string', 3, 20],
    ['Public Sub Main()\n    Sleep 1 +\nEnd Sub', 'unexpected-token', 3, 14],
    ['Public Sub Main()\n    Sleep 1 _\n        ~ 2 ~\nEnd Sub', 'invalid-character', 4, 9],
  ];
  for (const [body, code, line, column] of perLine) {
    it(`one parse diagnostic per logical line: ${code}`, () => expect(found(body)).toEqual([[code, line, column]]));
  }

  it('closes the innermost block with a wrong block end', () => {
    expect(found('Public Sub Main()\n    Dim i As Long\n    For i = 1 To 2\n        Sleep i\n    Loop\nEnd Sub')).toEqual([['block-mismatch', 6, 5]]);
    expect(found('Public Sub Main()\nDim i As Long\nFor i = 1 To 2\nEnd If\nEnd Sub')).toEqual([['block-mismatch', 5, 1]]);
    expect(found('Public Sub Main()\nDo\nIf True Then\nSleep 1\nWend\nLoop\nEnd Sub')).toEqual([['block-mismatch', 6, 1]]);
    expect(found('Public Sub Main()\nDo\nSleep 1\nEnd Sub')).toEqual([['block-mismatch', 5, 1]]);
    expect(found('Public Sub Main()\nLoop\nEnd Sub')).toEqual([['block-mismatch', 3, 1]]);
  });

  it('reports Public Type once at Public', () => {
    const result = parse('Public Type Point\n    X As Double\nEnd Type\nPublic Sub Main()\nEnd Sub\n');
    expect(result.diagnostics.map((d) => [d.code, d.span.startLine, d.span.startColumn])).toEqual([['not-supported', 2, 1]]);
    const type = result.tree!.root.members[0] as TypeDeclaration;
    expect(type).toBeInstanceOf(TypeDeclaration);
    expect(type.isPrivate).toBe(false);
    expect(type.fields).toHaveLength(1);
  });

  it('sorts and caps diagnostics', () => {
    const result = parse(inMain('Sleep ~\n'.repeat(150)));
    expect(result.diagnostics).toHaveLength(100);
    const starts = result.diagnostics.map((d) => d.span.start);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
  });

  it('refuses invalid limits as misuse', () => {
    expect(() => parseScript('Version 1.0\n', { maxStringLength: 65537 })).toThrow(ScriptLimitsOutOfRange);
    expect(() => parseScript('Version 1.0\n', { maxBlockNesting: 0 })).toThrow(ScriptLimitsOutOfRange);
    expect(() => parseScript('Version 1.0\n', { maxBlockNesting: 65 })).toThrow(ScriptLimitsOutOfRange);
    expect(() => parseScript('Version 1.0\n', { maxBlockNesting: 1.5 })).toThrow(ScriptLimitsOutOfRange);
    expect(parseScript('Version 1.0\n', { maxBlockNesting: 64 }).success).toBe(true);
  });
});

/** Hostile depth must produce the normative limit diagnostics (or a size limit), never a JavaScript stack overflow. */
describe('hostile nesting (100,000 levels)', () => {
  const depth = 100_000;
  const maxBytes = 2 * 1_048_576;
  const NL = '\n';
  const lines = (s: string, n: number): string => (s + NL).repeat(n);

  // One logical line holds at most 25 physical lines of 2,000 bytes, so 100,000 levels on one line are also line-too-long (and that is
  // the line's one parse diagnostic); the parser still reads through the whole expression.
  for (const [name, make] of [
    ['parentheses', (): string => '('.repeat(depth) + '1' + ')'.repeat(depth)],
    ['unary minus', (): string => '-'.repeat(depth) + '1'],
    ['Not', (): string => 'Not '.repeat(depth) + 'True'],
    ['power operands', (): string => '2 ^ -'.repeat(depth) + '1'],
    ['left-associative chain', (): string => Array<string>(depth).fill('1').join(' + ')],
    ['member chain', (): string => 'A' + '.B'.repeat(depth)],
    ['call chain', (): string => 'F' + '(1)'.repeat(depth)],
    ['nested call arguments', (): string => 'F('.repeat(depth) + '1' + ')'.repeat(depth)],
    ['comparison chain', (): string => Array<string>(depth).fill('1').join(' = ')],
  ] as const) {
    it(`expression: ${name}`, () => {
      const text = ['Version 1.0', 'Public Sub Main()', `X = ${make()}`, 'Sleep 1', 'End Sub', ''].join(NL);
      const result = parseScript(text, { maxScriptBytes: maxBytes, maxLineBytes: 2_000 });
      expect(result.diagnostics.map((d) => d.code)).toEqual(['line-too-long']);
      const main = result.tree!.root.members[0] as ProcedureDeclaration;
      expect(main.body[0]).toBeInstanceOf(InvalidStatement);
      expect(result.tree!.toFullString()).toBe(text);
    });
  }

  it('expression spread over continuation lines', () => {
    const open = Array<string>(24).fill('('.repeat(1_000)).join(' _' + NL);
    const text = ['Version 1.0', 'Public Sub Main()', `X = ${open} _`, '1', 'End Sub', ''].join(NL);
    expect(parseScript(text, { maxLineBytes: 2_000 }).diagnostics.map((d) => d.code)).toEqual(['expression-too-complex']);
  });

  for (const [name, open, close] of [
    ['If blocks', 'If True Then', 'End If'], ['Do loops', 'Do', 'Loop'], ['While loops', 'While True', 'Wend'],
    ['With blocks', 'With X', 'End With'], ['For loops', 'For I = 1 To 2', 'Next'],
    ['Select blocks', 'Select Case 1' + NL + 'Case 1', 'End Select'],
    ['Parallel blocks', 'Parallel' + NL + 'Branch', 'Branch' + NL + 'End Parallel'],
  ] as const) {
    it(`blocks: ${name}`, () => {
      const n = Math.min(depth, Math.floor((maxBytes - 100) / (open.length + close.length + 2)));
      const text = 'Version 1.0' + NL + 'Public Sub Main()' + NL + lines(open, n) + 'Sleep 1' + NL + lines(close, n) + 'End Sub' + NL;
      const result = parseScript(text, { maxScriptBytes: maxBytes });
      expect(result.diagnostics.map((d) => d.code)).toContain('nesting-too-deep');
      expect(result.tree!.toFullString()).toBe(text);
    });
  }

  it('unclosed blocks', () => {
    const text = 'Version 1.0' + NL + 'Public Sub Main()' + NL + lines('If True Then', depth) + 'End Sub' + NL;
    const result = parseScript(text, { maxScriptBytes: maxBytes });
    expect(result.diagnostics.map((d) => d.code)).toContain('nesting-too-deep');
  });

  it('too large a document is refused before parsing', () => {
    const text = 'Version 1.0' + NL + lines('If True Then', depth * 2);
    expect(parseScript(text).diagnostics.map((d) => d.code)).toEqual(['document-too-large']);
  });
});
