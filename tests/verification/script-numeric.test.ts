// Adversarial checks of CharacterScript numerics where JavaScript semantics differ (CharacterScript.md §4.2, §6.1–§6.5, §11.2–§11.4):
// one Number type, no checked 16/32-bit arithmetic, no binary32 arithmetic, round-half-away Math.round, locale-free formatting.
import { describe, expect, it } from 'vitest';
import { doubleHex, evaluate, fails, outputs, program, singleHex, staticErrors, VERSION } from './script-helpers.js';

const out = (expr: string, declarations = '') => outputs(`RaiseEvent Out(CStr(${expr}))`, declarations)[0];

describe('Integer and Long boundaries (§6.1, §6.3)', () => {
  it('Integer arithmetic is checked in 16 bits, also for intermediate results', () => {
    expect(out('32767 + 0')).toBe('32767');
    fails(6, 'RaiseEvent Out(CStr(32767 + 1))'); // Integer + Integer is Integer
    fails(6, 'Dim i As Integer\n i = 200 * 200');
    fails(6, 'Dim i As Integer\n i = -32768\n RaiseEvent Out(CStr(-i))');
    fails(6, 'Dim i As Integer\n i = -32768\n RaiseEvent Out(CStr(Abs(i)))');
    expect(outputs('Dim i As Integer\n i = -32767 - 1\n RaiseEvent Out(CStr(i))')).toEqual(['-32768']);
    // -32768 is unary minus on the Long 32768: a Long, so its negation does not overflow
    expect(out('-(-32768)')).toBe('32768');
    fails(6, 'Dim i As Integer\n i = 32767\n i = i + 1');
    fails(6, 'Dim i As Integer\n i = 1\n i = i * -32768 * -1');
  });

  it('Long arithmetic is checked in 32 bits (no silent JS double or int32 wrap)', () => {
    expect(out('2147483647 + 0')).toBe('2147483647');
    fails(6, 'RaiseEvent Out(CStr(2147483647 + 1))');
    fails(6, 'Dim l As Long\n l = 65536\n l = l * 65536');
    fails(6, 'Dim l As Long\n l = 46341\n l = l * l'); // 2147488281: just above the range, exact in a double
    expect(out('46340 * 46340')).toBe('2147395600');
    fails(6, 'Dim l As Long\n l = -2147483647 - 1\n l = -l');
    fails(6, 'Dim l As Long\n l = -2147483647 - 1\n RaiseEvent Out(CStr(Abs(l)))');
    fails(6, 'RaiseEvent Out(CStr(-2147483648 \\ -1))');
    expect(out('-2147483647 - 1')).toBe('-2147483648');
    // a Long + Long whose exact sum exceeds 2^53 cannot happen, but a product of two Longs can: it must still be error 6
    fails(6, 'Dim l As Long\n l = 2147483647\n l = l * l');
  });

  it('Byte arithmetic is unsigned and unary minus on Byte gives an Integer', () => {
    fails(6, 'RaiseEvent Out(CStr(CByte(1) - CByte(2)))');
    expect(out('-CByte(255)')).toBe('-255');
    fails(6, 'Dim b As Byte\n b = 255\n b = b + CByte(1)');
    expect(out('Not CByte(10)')).toBe('245');
    expect(out('Not 10')).toBe('-11');
    expect(out('CByte(200) \\ CByte(3)')).toBe('66');
  });

  it('integer division and Mod round their operands with banker\'s rounding and keep the sign of the dividend', () => {
    expect(out('7.5 \\ 2')).toBe('4');
    expect(out('6.5 \\ 2')).toBe('3');
    expect(out('19 Mod 6.7')).toBe('5');
    expect(out('-7 Mod 3')).toBe('-1');
    expect(out('7 Mod -3')).toBe('1');
    expect(out('-7 \\ 2')).toBe('-3');
    fails(11, 'RaiseEvent Out(CStr(5 Mod 0))');
    fails(11, 'RaiseEvent Out(CStr(5 \\ 0.4))'); // 0.4 rounds to 0
    fails(11, 'RaiseEvent Out(CStr(1 / 0))');
    fails(6, 'RaiseEvent Out(CStr(0 / 0))');
    fails(6, 'RaiseEvent Out(CStr(2147483648 \\ 1))'); // the Double operand converts to Long first
  });
});

describe('literal typing (§4.2)', () => {
  it('decimal literals are Integer, then Long, then Double', () => {
    fails(6, 'RaiseEvent Out(CStr(32767 * 2))');
    expect(out('32768 * 2')).toBe('65536');
    fails(6, 'RaiseEvent Out(CStr(2147483647 * 2))');
    expect(out('2147483648 * 2')).toBe('4294967296');
    expect(out('&HFFFF')).toBe('65535');
    expect(out('&HFFFFFFFF')).toBe('-1');
    expect(out('&H80000000')).toBe('-2147483648');
    expect(out('&O37777777777')).toBe('-1');
    expect(out('&o17')).toBe('15');
    expect(out('&H7FFF + 1')).toBe('32768'); // &H literals are Long (Difference D-15)
    expect(out('99999999999999999999')).toBe('1E+20');
  });

  it('refuses malformed literals and type suffixes', () => {
    const errors = (expr: string) => staticErrors(program(`RaiseEvent Out(CStr(${expr}))`));
    expect(errors('&O40000000000')).toEqual(['invalid-number']);
    expect(errors('&H123456789')).toEqual(['invalid-number']);
    expect(errors('&H')).toEqual(['invalid-number']);
    expect(errors('1E999')).toEqual(['invalid-number']);
    expect(errors('12abc')).toEqual(['invalid-number']);
    for (const suffix of ['%', '!', '#', '@']) expect(errors('12' + suffix), suffix).toContain('type-suffix');
    expect(staticErrors(program('Dim x As Long\n x% = 1'))).toContain('type-suffix');
    expect(staticErrors(program('RaiseEvent Out(Foo$("a"))', '', 'Function Foo(S As String) As String\nFoo = S\nEnd Function'))).toContain('type-suffix');
  });
});

describe('Single rounding (§6.2, §6.3)', () => {
  const single = (expr: string, declarations = '') => {
    const r = evaluate(program(`RaiseEvent Out(${expr})`, declarations, '', 'Single'));
    expect(r.status).toBe('completed');
    return r.values[0];
  };

  it('stores binary32 values and computes each operation rounded once', () => {
    expect(single('0.1')).toBe(singleHex(0.1));
    expect(single('CSng(0.1) + CSng(0.2)')).toBe(singleHex(Math.fround(Math.fround(0.1) + Math.fround(0.2))));
    expect(single('CSng(16777217)')).toBe('4b800000');
    expect(single('CSng(16777219)')).toBe(singleHex(16777220)); // tie to even
    expect(single('CSng(1) / CSng(3)')).toBe(singleHex(Math.fround(1 / 3)));
    expect(out('CSng(0.1) = 0.1')).toBe('False');
    expect(out('CSng(0.5) = 0.5')).toBe('True');
    expect(out('CSng(16777217)')).toBe('1.677722E+07');
    expect(out('CDbl(CSng(0.1))')).toBe('0.100000001490116');
    expect(out('CSng(0.1)')).toBe('0.1');
  });

  it('CSng of a string rounds twice: to the nearest Double, then to the nearest Single', () => {
    // 1 + 2^-24 + tiny: directly to Single it would round up; the nearest Double is the exact midpoint, which ties to even (1)
    expect(single('CSng("1.00000005960464477539062500000001")')).toBe('3f800000');
    expect(single('CSng("1.0000000596046448")')).toBe(singleHex(Math.fround(1.0000000596046448)));
  });

  it('Single overflow is error 6 and underflow is not an error', () => {
    fails(6, 'Dim s As Single\n s = 3.5E+38');
    fails(6, 'Dim s As Single\n s = CSng(3E+38)\n s = s * CSng(2)');
    expect(single('CSng(1E-46)')).toBe('00000000');
    expect(single('CSng(-1E-46)')).toBe('80000000');
    expect(single('CSng(1E-45)')).toBe('00000001');
    // Single with Long computes in Double (no silent binary32 rounding of the Long)
    expect(outputs('Dim s As Single\n s = 1\n RaiseEvent Out(CStr(s + 16777217))')).toEqual(['16777218']);
  });
});

describe('conversions with banker\'s rounding (§6.2)', () => {
  it('rounds half to even where Math.round would round half up', () => {
    expect(out('CInt(2.5)')).toBe('2');
    expect(out('CInt(3.5)')).toBe('4');
    expect(out('CInt(-2.5)')).toBe('-2');
    expect(out('CInt(-3.5)')).toBe('-4');
    expect(out('CByte(-0.5)')).toBe('0');
    expect(out('CByte(254.5)')).toBe('254');
    fails(6, 'RaiseEvent Out(CStr(CByte(255.5)))');
    expect(out('CInt(32766.5)')).toBe('32766');
    fails(6, 'RaiseEvent Out(CStr(CInt(32767.5)))');
    expect(out('CInt(-32768.5)')).toBe('-32768');
    fails(6, 'RaiseEvent Out(CStr(CInt(-32769.5)))');
    expect(out('CLng(2147483646.5)')).toBe('2147483646');
    fails(6, 'RaiseEvent Out(CStr(CLng(2147483647.5)))');
    expect(out('CLng(-2147483648.5)')).toBe('-2147483648');
    expect(out('CLng(0.49999999999999994)')).toBe('0'); // Math.round(x) = 1 in some engines' history; exact rounding gives 0
    expect(out('CLng(1.5)')).toBe('2');
    fails(6, 'RaiseEvent Out(CStr(CLng(4503599627370495.5)))');
    expect(outputs('Dim i As Integer\n i = 2.5\n RaiseEvent Out(CStr(i))')).toEqual(['2']);
    expect(out('CLng("2.5")')).toBe('2');
    expect(out('CInt(True)')).toBe('-1');
    fails(6, 'RaiseEvent Out(CStr(CByte(True)))');
  });

  it('Round, Int and Fix work on the exact binary value', () => {
    expect(out('Round(2.5)')).toBe('2');
    expect(out('Round(0.125, 2)')).toBe('0.12');
    expect(out('Round(2.675, 2)')).toBe('2.67');
    expect(out('Round(1.005, 2)')).toBe('1'); // 1.005 is 1.00499999999999989…
    expect(out('Int(-99.8)')).toBe('-100');
    expect(out('Fix(-99.8)')).toBe('-99');
    const r = evaluate(program('RaiseEvent Out(Fix(-0.5))\n RaiseEvent Out(Round(-0.4))\n RaiseEvent Out(Val("-0"))\n RaiseEvent Out(-CDbl(0))', '', '', 'Double'));
    expect(r.values).toEqual(['8000000000000000', '8000000000000000', '8000000000000000', '8000000000000000']);
    expect(out('Str$(-CDbl(0))')).toBe(' 0');
    fails(5, 'RaiseEvent Out(CStr(Round(1.5, 16)))');
  });
});

describe('strict Boolean and no implicit string/number conversion (§6.2, §6.5)', () => {
  it('conditions must be Boolean', () => {
    expect(staticErrors(program('If 1 Then RaiseEvent Out("x")'))).toContain('type-mismatch');
    expect(staticErrors(program('Do While "True"\n Loop'))).toContain('type-mismatch');
    expect(staticErrors(program('Dim b As Boolean\n b = 1'))).toContain('type-mismatch');
    expect(staticErrors(program('RaiseEvent Out(CStr(True + 1))'))).toContain('type-mismatch');
    expect(staticErrors(program('RaiseEvent Out("1" + 1)'))).toContain('type-mismatch');
    expect(staticErrors(program('RaiseEvent Out(CStr(True And 1))'))).toContain('type-mismatch');
    expect(staticErrors(program('Dim l As Long\n l = "5"'))).toContain('type-mismatch');
  });

  it('evaluates both operands (no short circuit), left before right', () => {
    const r = evaluate(program('If F("a") Or F("b") Then RaiseEvent Out("then")', '',
      'Function F(ByVal S As String) As Boolean\n RaiseEvent Out(S)\n F = True\nEnd Function'));
    expect(r.values).toEqual(['a', 'b', 'then']);
  });

  it('CBool of text matches ASCII case only', () => {
    expect(out('CBool(" tRuE ")')).toBe('True');
    expect(out('CBool("0.0")')).toBe('False');
    expect(out('CBool("-1E-300")')).toBe('True');
    fails(13, 'RaiseEvent Out(CStr(CBool("Falſe")))'); // U+017F uppercases to S in Unicode, not in ASCII folding
    fails(13, 'RaiseEvent Out(CStr(CBool("TRUEİ")))');
    fails(13, 'RaiseEvent Out(CStr(CBool("")))');
  });
});

describe('formatting and parsing (§11.2, §11.3)', () => {
  it('formats Single with 7 and Double with 15 significant digits, without locale', () => {
    expect(out('1E+15')).toBe('1E+15');
    expect(out('123456789012345')).toBe('123456789012345');
    expect(out('0.00001')).toBe('0.00001');
    expect(out('0.000001')).toBe('1E-06');
    expect(out('-2.5E+100')).toBe('-2.5E+100');
    expect(out('0.1 + 0.2')).toBe('0.3');
    expect(out('1 / 3')).toBe('0.333333333333333');
    expect(out('2 / 3')).toBe('0.666666666666667');
    expect(out('CSng(2) / CSng(3)')).toBe('0.6666667');
    expect(out('5E-324')).toBe('4.94065645841247E-324');
    expect(out('1.7976931348623157E+308')).toBe('1.79769313486232E+308');
    expect(out('Str$(5)')).toBe(' 5');
    expect(out('Hex$(-1)')).toBe('FFFFFFFF');
    expect(out('Oct$(8)')).toBe('10');
    expect(out('Hex$(0)')).toBe('0');
  });

  it('Val reads the longest number prefix after removing whitespace', () => {
    expect(out('Val("12 34abc")')).toBe('1234');
    expect(out('Val("&H123456789")')).toBe(String(0x12345678));
    expect(out('Val("&HFFFF")')).toBe('65535');
    expect(out('Val("  -1.5e2x")')).toBe('-150');
    expect(out('Val("x1")')).toBe('0');
    expect(out('Val("5.")')).toBe('5');
    fails(6, 'RaiseEvent Out(CStr(Val("1E400")))');
    fails(13, 'RaiseEvent Out(CStr(CDbl("1,5")))');
    fails(13, 'RaiseEvent Out(CStr(CDbl("-&H10")))');
    fails(13, 'RaiseEvent Out(CStr(CLng("Infinity")))');
    fails(13, 'RaiseEvent Out(CStr(CLng("NaN")))');
    fails(13, 'RaiseEvent Out(CStr(CLng("0x10")))');
    fails(13, 'RaiseEvent Out(CStr(CLng("1_000")))');
  });

  it('exponentiation follows §6.4', () => {
    expect(out('2 ^ 10')).toBe('1024');
    expect(out('10 ^ 15')).toBe('1E+15');
    expect(out('-2 ^ 2')).toBe('-4');
    expect(out('(-2) ^ 3')).toBe('-8');
    expect(out('0 ^ 0')).toBe('1');
    fails(5, 'RaiseEvent Out(CStr(0 ^ -1))');
    fails(5, 'RaiseEvent Out(CStr((-8) ^ (1 / 3)))');
    fails(6, 'RaiseEvent Out(CStr(10 ^ 400))');
    const r = evaluate(program('RaiseEvent Out((-CDbl(0)) ^ 3)\n RaiseEvent Out((-CDbl(0)) ^ 2)', '', '', 'Double'));
    expect(r.values).toEqual([doubleHex(-0), doubleHex(0)]);
  });

  it('keeps every Double operation free of fused multiply-add (exactly as two roundings)', () => {
    // a*b + c with a product that is not representable: FMA would give the exactly rounded sum
    const a = 1 + 2 ** -27, c = -(1 + 2 ** -26);
    const body = `Dim A As Double\n Dim C As Double\n A = ${a.toPrecision(17)}\n C = ${c.toPrecision(17)}\n RaiseEvent Out(A * A + C)`;
    const r = evaluate(program(body, '', '', 'Double'));
    expect(r.values).toEqual([doubleHex(a * a + c)]);
  });
});

describe('static source rules', () => {
  it('the source is ASCII outside strings and comments, a lone CR and an unpaired surrogate are refused', () => {
    expect(staticErrors(VERSION + 'Public Sub Main()\n Dim é As Long\nEnd Sub\n')).toEqual(['invalid-character']);
    expect(staticErrors(VERSION + 'Public Sub Main()\n Dim x As Long \' 😀 ok\nEnd Sub\n')).toEqual([]);
    expect(staticErrors(VERSION + 'Public Sub Main()\r Dim x As Long\nEnd Sub\n')).toContain('invalid-character');
    expect(staticErrors(VERSION + 'Public Sub Main()\n Dim s As String\n s = "\ud800"\nEnd Sub\n')).toEqual(['invalid-encoding']);
  });
});
