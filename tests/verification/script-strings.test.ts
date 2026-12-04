// Adversarial checks of CharacterScript strings (CharacterScript.md §6.1, §6.5, §11.1, §17): scalar-value semantics where JavaScript
// strings are UTF-16, the fixed simple case mapping where String.prototype.toUpperCase applies SpecialCasing, and the length limits
// counted in scalar values.
import { describe, expect, it } from 'vitest';
import { CharacterScript, ScriptEvalRunner, ScriptValue } from '../../src/basic/index.js';
import { evaluate, fails, outputs, program } from './script-helpers.js';

const out = (expr: string) => outputs(`RaiseEvent Out(CStr(${expr}))`)[0];
const EMOJI = '\u{1F600}'; // 😀, a supplementary-plane scalar (two UTF-16 code units)

describe('scalar-value semantics (§11.1)', () => {
  it('Len, Left, Right, Mid, InStr and InStrRev count scalar values, not UTF-16 code units', () => {
    const s = `"a${EMOJI}b${EMOJI}c"`;
    expect(out(`Len(${s})`)).toBe('5');
    expect(out(`Mid$(${s}, 2, 1)`)).toBe(EMOJI);
    expect(out(`Mid$(${s}, 3)`)).toBe(`b${EMOJI}c`);
    expect(out(`Left$(${s}, 2)`)).toBe(`a${EMOJI}`);
    expect(out(`Right$(${s}, 2)`)).toBe(`${EMOJI}c`);
    expect(out(`InStr(${s}, "b")`)).toBe('3');
    expect(out(`InStr(3, ${s}, "${EMOJI}")`)).toBe('4');
    expect(out(`InStrRev(${s}, "${EMOJI}")`)).toBe('4');
    expect(out(`InStrRev(${s}, "${EMOJI}", 3)`)).toBe('2');
    expect(out(`InStr(${s}, "")`)).toBe('1');
    expect(out(`InStr(6, ${s}, "")`)).toBe('0');
    expect(out(`InStr("", "")`)).toBe('0');
    expect(out(`Asc("${EMOJI}")`)).toBe('128512');
    expect(out('Chr$(128512)')).toBe(EMOJI);
    expect(out('Len(Chr$(&H10FFFF))')).toBe('1');
    fails(5, 'RaiseEvent Out(Chr$(&HD800))');
    fails(5, 'RaiseEvent Out(Chr$(&HDFFF))');
    fails(5, 'RaiseEvent Out(Chr$(&H110000))');
    fails(5, 'RaiseEvent Out(Chr$(-1))');
    expect(out(`String$(3, "${EMOJI}b")`)).toBe(EMOJI.repeat(3));
    expect(out(`Replace("a${EMOJI}a${EMOJI}a", "${EMOJI}", "xy", 2)`)).toBe('xyaxya');
    expect(out(`Replace("aaaa", "aa", "b")`)).toBe('bb');
    expect(out(`Replace("abc", "", "x", 2)`)).toBe('bc');
    fails(5, 'RaiseEvent Out(Replace("abc", "b", "x", 0))');
    fails(5, 'RaiseEvent Out(Replace("abc", "", "x", 9, -2))');
    // a lone half of a pair can never be produced: Mid of a pair yields the whole scalar
    expect(out(`Len(Mid$("${EMOJI}", 1, 1))`)).toBe('1');
  });

  it('compares strings by scalar values, not by UTF-16 code units', () => {
    // U+FF61 < U+1F600 as scalars, but as UTF-16 the surrogate D83D < FF61
    expect(out(`"｡" < "${EMOJI}"`)).toBe('True');
    expect(out(`"￿" < "\u{10000}"`)).toBe('True');
    expect(out('"ab" < "abc"')).toBe('True');
    expect(out('"B" < "a"')).toBe('True');
    expect(out('"é" = "é"')).toBe('False'); // no normalization
  });

  it('the string length limit counts scalar values (65,536)', () => {
    expect(out(`Len(String$(65536, "${EMOJI}"))`)).toBe('65536');
    fails(14, `RaiseEvent Out(String$(65536, "${EMOJI}") & "x")`);
    fails(14, 'RaiseEvent Out(Space$(65537))');
    fails(5, 'RaiseEvent Out(Space$(-1))');
    // argument checks come before the result length check
    fails(5, 'RaiseEvent Out(String$(70000, ""))');
    fails(14, `Dim s As String\n s = String$(40000, "x")\n s = s + s`);
  });
});

describe('UCase$ and LCase$ use the fixed simple mapping of Unicode 15.1 (§11.1)', () => {
  const cases: [string, string, string][] = [
    // [expression, expected, what JavaScript would produce instead]
    ['UCase$("ß")', 'ß', 'SS'],
    ['UCase$("ﬁ")', 'ﬁ', 'FI'],
    ['UCase$("ŉ")', 'ŉ', 'ʼN'],
    ['UCase$("ᾳ")', 'ᾼ', 'ΑΙ'],
    ['UCase$("ΐ")', 'ΐ', 'Ϊ́'],
    ['LCase$("İ")', 'i', 'i̇'],
    ['UCase$("ı")', 'I', 'I'],
    ['UCase$("i")', 'I', 'I'],
    ['LCase$("ΣΣ")', 'σσ', 'σς'],
    ['UCase$("ǆ")', 'Ǆ', 'Ǆ'],
    ['LCase$("ǅ")', 'ǆ', 'ǆ'],
    ['UCase$("\u{10428}")', '\u{10400}', '\u{10400}'],
    ['LCase$("\u{1E900}")', '\u{1E922}', '\u{1E922}'],
    ['UCase$("ⱥ")', 'Ⱥ', 'Ⱥ'],
    ['UCase$("ẞ")', 'ẞ', 'ẞ'],
    ['LCase$("ẞ")', 'ß', 'ß'],
    ['UCase$("ͅ")', 'Ι', 'Ι'],
  ];

  it.each(cases)('%s', (expr, expected) => {
    expect(out(expr)).toBe(expected);
  });

  it('never changes the length and differs from the platform where SpecialCasing applies', () => {
    const differing = cases.filter(([expr, expected]) => {
      const arg = expr.slice(expr.indexOf('"') + 1, expr.lastIndexOf('"'));
      const js = expr.startsWith('UCase') ? arg.toUpperCase() : arg.toLowerCase();
      return js !== expected;
    });
    expect(differing.length).toBeGreaterThanOrEqual(6);
    expect(out('Len(UCase$("ßﬁŉ"))')).toBe('3');
  });

  it('is independent of any locale (Turkish dotless i stays an ASCII mapping)', () => {
    expect(out('UCase$("istanbul")')).toBe('ISTANBUL');
    expect(out('LCase$("I")')).toBe('i');
  });
});

describe('strings from the host and the source (§4.1, §6.1, §10.1)', () => {
  it('a script value never holds an unpaired surrogate', () => {
    expect(() => ScriptValue.string('\ud800')).toThrow(RangeError);
    expect(() => ScriptValue.string('a\udc00b')).toThrow(RangeError);
    expect(() => ScriptValue.string('\udc00\ud800')).toThrow(RangeError);
    expect(ScriptValue.string(EMOJI).stringValue).toBe(EMOJI);
  });

  it('an unpaired surrogate in source text is invalid-encoding at its UTF-16 column', () => {
    const parsed = CharacterScript.parse('Version 1.0\nPublic Sub Main()\n Rem 😀\ud800\nEnd Sub\n');
    const d = parsed.diagnostics.filter((x) => x.isError);
    expect(d.map((x) => [x.code, x.span.startLine, x.span.startColumn])).toEqual([['invalid-encoding', 3, 8]]);
  });

  it('invalid UTF-8 bytes are invalid-encoding; a BOM is ignored', () => {
    const encode = (s: string) => new TextEncoder().encode(s);
    const bytes = encode('Version 1.0\nPublic Sub Main()\n Rem xx\nEnd Sub\n');
    bytes[bytes.indexOf(0x78)] = 0xc0; // an overlong lead byte
    expect(CharacterScript.parse(bytes).diagnostics.map((x) => x.code)).toContain('invalid-encoding');
    const surrogate = encode('Version 1.0\nPublic Sub Main()\n Rem xxx\nEnd Sub\n');
    surrogate.set([0xed, 0xa0, 0x80], surrogate.indexOf(0x78)); // UTF-8 of U+D800 (not allowed in UTF-8)
    expect(CharacterScript.parse(surrogate).diagnostics.map((x) => x.code)).toContain('invalid-encoding');
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...encode('Version 1.0\nPublic Sub Main()\nEnd Sub\n')]);
    expect(CharacterScript.parse(bom).success).toBe(true);
  });

  it('an entry argument longer than the string limit is refused (argument-type)', () => {
    const source = program('RaiseEvent Out(CStr(Len(S)))').replace('Public Sub Main()', 'Public Sub Main(ByVal S As String)');
    const long = ScriptValue.string('x'.repeat(65537));
    expect(ScriptEvalRunner.run(source, { positional: [long] }).refused).toEqual(['argument-type']);
    const ok = evaluate(source, { positional: [ScriptValue.string(EMOJI.repeat(65536))] });
    expect(ok.values).toEqual(['65536']);
  });
});
