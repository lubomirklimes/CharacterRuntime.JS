import { describe, expect, it } from 'vitest';
import {
  BoundAssignment, BoundBinary, BoundBuiltinCall, BoundConversion, BoundIntrinsicCall, BoundIs, BoundLiteral, BoundUnary, ScalarType,
  type BoundExpression,
} from '../../../src/basic/binding/index.js';
import { AssignmentStatement } from '../../../src/basic/syntax/index.js';
import { ScriptScalarType as T, scalarTypeName, ScriptValue } from '../../../src/basic/values/script-value.js';
import { mainStatements, program } from './support.js';

/** The typing tables of CharacterScript.md §6.2–§6.6 and constant evaluation (§5.1). */
const vars = 'Dim Y As Byte, I As Integer, L As Long, S As Single, D As Double, T As String, F As Boolean\n';
const names = ['Y', 'I', 'L', 'S', 'D'];
const types = [T.byte, T.integer, T.long, T.single, T.double];

/** Binds `expression` in Main with the variables above and returns it without the conversion of the assignment. */
function bind(expression: string, target = 'Double'): BoundExpression {
  const statements = mainStatements(`Dim R As ${target}\nY = 1: I = 1: L = 1: S = 1: D = 1: T = "": F = False\nR = ${expression}`, vars);
  const value = (statements[statements.length - 1] as BoundAssignment).value;
  return value instanceof BoundConversion && value.kind === 'numeric' && value.syntax.parent instanceof AssignmentStatement ? value.operand : value;
}

const typeOf = (expression: string, target = 'Double'): number => (bind(expression, target).type as ScalarType).scalar;
const scalar = (e: BoundExpression): number => (e.type as ScalarType).scalar;

describe('typing', () => {
  it('+ - *', () => {
    for (let a = 0; a < 5; a++) {
      for (let b = 0; b < 5; b++) {
        const singleLong = (types[a] === T.single && types[b] === T.long) || (types[a] === T.long && types[b] === T.single);
        const expected = singleLong ? T.double : Math.max(a, b);
        for (const op of ['+', '-', '*']) {
          const e = bind(`${names[a]} ${op} ${names[b]}`) as BoundBinary;
          expect([scalar(e), scalar(e.left), scalar(e.right)]).toEqual([expected, expected, expected]);
        }
      }
    }
  });

  it('/', () => {
    for (let a = 0; a < 5; a++) {
      for (let b = 0; b < 5; b++) {
        const single = (types[a] === T.single && [0, 1, 3].includes(b)) || (types[b] === T.single && [0, 1, 3].includes(a));
        expect(typeOf(`${names[a]} / ${names[b]}`)).toBe(single ? T.single : T.double);
      }
    }
  });

  it('\\, Mod and bitwise operators', () => {
    for (let a = 0; a < 5; a++) {
      for (let b = 0; b < 5; b++) {
        const expected = a === 0 && b === 0 ? T.byte : a <= 1 && b <= 1 ? T.integer : T.long;
        for (const op of ['\\', 'Mod', 'And', 'Xor']) expect(typeOf(`${names[a]} ${op} ${names[b]}`)).toBe(expected);
      }
    }
    expect(typeOf('F Or F', 'Boolean')).toBe(T.boolean);
    expect(typeOf('F Imp F Eqv F', 'Boolean')).toBe(T.boolean);
  });

  it('unary operators', () => {
    expect(typeOf('-Y')).toBe(T.integer);
    expect(typeOf('-S')).toBe(T.single);
    expect(typeOf('Not Y')).toBe(T.byte);
    expect(typeOf('Not D')).toBe(T.long);
    expect(typeOf('Not F', 'Boolean')).toBe(T.boolean);
    const negate = bind('-Y') as BoundUnary;
    expect(negate.op).toBe('negate');
    expect(negate.operand).toBeInstanceOf(BoundConversion);
  });

  it('power, comparison and concatenation', () => {
    const power = bind('I ^ Y') as BoundBinary;
    expect([power.op, scalar(power.left), scalar(power.right)]).toEqual(['power', T.double, T.double]);
    const compare = bind('S = D', 'Boolean') as BoundBinary;
    expect([compare.op, scalar(compare.left), scalar(compare)]).toEqual(['equal', T.double, T.boolean]);
    expect(scalar((bind('T < T', 'Boolean') as BoundBinary).left)).toBe(T.string);
    const join = bind('T & L & F', 'String') as BoundBinary;
    expect(join.op).toBe('concatenate');
    expect(join.right).toBeInstanceOf(BoundConversion);
    expect((join.right as BoundConversion).kind).toBe('explicit');
    expect((bind('T + T', 'String') as BoundBinary).op).toBe('concatenate');
    expect(bind('Nothing Is Nothing', 'Boolean')).toBeInstanceOf(BoundIs);
  });

  it('converts numbers implicitly in assignments', () => {
    const statements = mainStatements('Dim N As Integer, X As Double\nX = 2.5\nN = X');
    const value = (statements[1] as BoundAssignment).value as BoundConversion;
    expect(value).toBeInstanceOf(BoundConversion);
    expect([value.kind, value.target.scalar]).toEqual(['numeric', T.integer]);
  });

  const constants: [string, string, number | string | boolean][] = [
    ['Long', '7 \\ 2', 3], ['Long', '-7 Mod 3', -1], ['Double', '2 ^ 10', 1024], ['Double', '7 / 2', 3.5], ['Integer', 'CInt(2.5)', 2],
    ['Integer', 'CInt(3.5)', 4], ['Long', '&HFFFF', 65535], ['Long', '&HFFFFFFFF', -1], ['Long', 'Not 10', -11],
    ['Long', 'Len("abc") + Abs(-2)', 5], ['String', '"a" & 1 & True', 'a1True'], ['String', 'Chr$(65) & vbTab', 'A\t'],
    ['Boolean', '1 < 2 And Not False', true], ['Double', 'Pi', Math.PI], ['Single', 'CSng(0.1)', Math.fround(0.1)], ['Byte', 'CByte(255)', 255],
    ['String', 'Len("😀") & ""', '1'], ['Double', '1E3 + .5', 1000.5],
  ];
  for (const [type, expression, expected] of constants) {
    it(`evaluates constant expressions: ${type} ${expression}`, () => {
      const p = program(`Const C As ${type} = ${expression}\nPublic Sub Main()\nDim X As ${type}\nX = C\nEnd Sub\n`);
      const value = (p.entry('Main')!.body!.statements[0] as BoundAssignment).value;
      expect(value).toBeInstanceOf(BoundLiteral);
      const constant = (value as BoundLiteral).value;
      expect(scalarTypeName(constant.type)).toBe(type);
      const actual = constant.type === T.string ? constant.stringValue : constant.type === T.boolean ? constant.booleanValue : constant.numericValue;
      expect(actual).toBe(expected);
    });
  }

  it('types literals', () => {
    expect(typeOf('32767 + Y')).toBe(T.integer);
    expect(typeOf('32768 + Y')).toBe(T.long);
    expect(typeOf('2147483648 + Y')).toBe(T.double);
    expect(typeOf('1.5 + Y')).toBe(T.double);
    expect(typeOf('&H1 + Y')).toBe(T.long);
  });

  it('binds non-constant built-ins with filled defaults', () => {
    const instr = bind('InStr(T, "a")', 'Long') as BoundBuiltinCall;
    expect(instr).toBeInstanceOf(BoundBuiltinCall);
    expect(instr.function).toBe('inStr');
    expect(instr.arguments).toHaveLength(3);
    expect((instr.arguments[0] as BoundLiteral).value.equals(ScriptValue.long(1))).toBe(true);
    const rev = bind('InStrRev(T, "a")', 'Long') as BoundBuiltinCall;
    expect(rev.arguments[2].constant!.longValue).toBe(-1);
    expect((bind('Replace(T, "a", "b")', 'String') as BoundBuiltinCall).arguments).toHaveLength(5);
    const round = bind('Round(S)', 'Single') as BoundBuiltinCall;
    expect([scalar(round), round.arguments.length]).toEqual([T.single, 2]);
    expect((bind('Mid$(T, 2)', 'String') as BoundBuiltinCall).arguments).toHaveLength(2);
    expect((bind('String$(3, 65)', 'String') as BoundBuiltinCall).function).toBe('stringOfCode');
    expect((bind('String(3, T)', 'String') as BoundBuiltinCall).function).toBe('stringOfString');
    expect(typeOf('Sgn(D)', 'Integer')).toBe(T.integer);
    expect(typeOf('Int(S)', 'Single')).toBe(T.single);
    expect((bind('Rnd', 'Single') as BoundIntrinsicCall).intrinsic).toBe('rnd');
    expect((bind('CLng(T)', 'Long') as BoundConversion).kind).toBe('explicit');
    expect((bind('CStr(D)', 'String') as BoundConversion).kind).toBe('explicit');
  });
});
