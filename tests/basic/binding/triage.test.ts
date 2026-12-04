import { describe, expect, it } from 'vitest';
import { BoundAssignment, BoundError } from '../../../src/basic/binding/index.js';
import { codeEditor, codes, exampleEnvironment, found, mainCodes, mainStatements } from './support.js';

/** Positions and follow-on rules (CharacterScript.md §16.3). */
describe('diagnostic positions and follow-ons', () => {
  it('reports built-in names as duplicate declarations', () => {
    expect(found('Const Pi As Double = 3.14\nPublic Sub Main()\nEnd Sub')).toEqual([['duplicate-declaration', 2, 7]]);
  });

  it('reports nine dimensions at the declared name without follow-ons', () => {
    expect(found('Public Sub Main()\nDim a(1, 1, 1, 1, 1, 1, 1, 1, 1) As Byte\na(0, 0, 0, 0, 0, 0, 0, 0, 0) = 1\nEnd Sub')).toEqual([['limit-exceeded', 3, 5]]);
  });

  it('leaves ReDim with nine dimensions to run time', () => {
    expect(found('Public Sub Main()\nDim a() As Byte\nReDim a(1, 1, 1, 1, 1, 1, 1, 1, 1)\nEnd Sub')).toEqual([]);
  });

  it('reports seventeen parameters at the procedure header', () => {
    const parameters = [...Array(17).keys()].map((i) => `ByVal P${i + 1} As Long`).join(', ');
    expect(found(`Private Sub Many(${parameters})\nEnd Sub`)).toEqual([['limit-exceeded', 2, 1]]);
  });

  it('reports a loop variable assigned through ByRef at the argument', () => {
    expect(found('Public Sub Main()\nDim i As Long\nFor i = 1 To 3\n    Show i\n    Inc    i\nNext\nEnd Sub\nPrivate Sub Inc(N As Long)\nN = N + 1\nEnd Sub\nPrivate Sub Show(N As Long)\nDim M As Long\nM = N\nEnd Sub'))
      .toEqual([['loop-variable-assigned', 6, 12]]);
  });

  it('gives no unused-variable after missing-type', () => {
    expect(found('Public Sub Main()\nDim b As Long\nDim a, c As Long\nb = c\nEnd Sub')).toEqual([['missing-type', 4, 5]]);
  });

  it('reports recursive-type at every field of the cycle', () => {
    expect(found('Private Type Node\n    Value As Long\n    Child As Node\nEnd Type\nPublic Sub Main()\nEnd Sub')).toEqual([['recursive-type', 4, 5]]);
    expect(found('Private Type Outer\n    Inner As Middle\nEnd Type\nPrivate Type Middle\n    Back As Outer\nEnd Type\nPublic Sub Main()\nEnd Sub'))
      .toEqual([['recursive-type', 3, 5], ['recursive-type', 6, 5]]);
    // a field whose record merely contains a cycle is not on it
    expect(found('Private Type User\n    N As Node\nEnd Type\nPrivate Type Node\n    Value As Long\n    Child As Node\nEnd Type\nPublic Sub Main()\nEnd Sub'))
      .toEqual([['recursive-type', 7, 5]]);
    expect(found('Private Type A\n    X(1 To 2) As A\nEnd Type\nPublic Sub Main()\nEnd Sub')).toEqual([['recursive-type', 3, 5]]);
  });

  it('reports a record over the cell limit at the type name and the oversize field', () => {
    expect(found('Private Type Big\n    A(1 To 600000) As Byte\n    B(1 To 600000) As Byte\nEnd Type\nPrivate Type Wide\n    C(1000000) As Byte\nEnd Type\nPublic Sub Main()\nEnd Sub'))
      .toEqual([['limit-exceeded', 2, 14], ['limit-exceeded', 6, 14], ['limit-exceeded', 7, 5]]);
  });

  it('treats unknown type names as host interface types', () => {
    const script = 'Dim T As Terminal\nPublic Sub Main()\nT.Run\nEnd Sub\nPrivate Function Make() As Pointt\nEnd Function\nSub P(X As Gadget)\nEnd Sub';
    const plain = found(script);
    expect(plain.filter((d) => d[0] === 'unknown-type' || d[0] === 'unknown-interface')).toEqual([]);
    expect(plain.map((d) => d[0])).toContain('unchecked-member');
    expect(found(script, { interfaces: [] }).filter((d) => d[0] === 'unknown-type')).toEqual([['unknown-type', 2, 10], ['unknown-type', 6, 28], ['unknown-type', 8, 12]]);
    expect(found(script, exampleEnvironment()).filter((d) => d[0] === 'unknown-type' && d[1] === 6)).toEqual([['unknown-type', 6, 28]]);
  });

  it('reports unknown-interface for a binding with an undescribed interface', () => {
    const environment = { interfaces: [codeEditor()], hostObjects: [{ name: 'editor', interface: 'CodeEditor' }, { name: 'term', interface: 'Terminal' }] };
    expect(found('Dim E As CodeEditor\nPublic Sub Main()\nSet E = HostObject("editor")\nEnd Sub', environment)).toEqual([]);
    expect(found('Dim E As CodeEditor\nPublic Sub Main()\nSet E = HostObject("term")\nEnd Sub', environment)).toEqual([['unknown-interface', 4, 20]]);
  });

  for (const statements of [
    'Dim D As Double\nD = CDbl("1,5")', 'Dim D As Double\nD = 1 / 0', 'Dim I As Integer\nI = 200 * 200', 'Dim B As Byte\nB = 256',
    'Dim S As String\nS = Chr$(-1)', 'Dim L As Long\nL = -(-2147483647 - 1)',
  ]) {
    it(`leaves failing constant expressions outside constants to run time: ${statements.replace(/\n/g, ' / ')}`, () => {
      expect(mainCodes(statements)).toEqual([]);
      const value = (mainStatements(statements)[0] as BoundAssignment).value;
      expect(value.constant).toBeUndefined();
      expect(value).not.toBeInstanceOf(BoundError);
    });
  }

  for (const declarations of ['Const C As Double = CDbl("1,5")', 'Dim A(1 To CInt(40000)) As Long', 'Sub P(Optional ByVal X As Integer = 200 * 200)\nEnd Sub']) {
    it(`reports failing constants, bounds and defaults as constant-error: ${declarations.replace(/\n/g, ' / ')}`, () => {
      expect(codes(declarations)).toContain('constant-error');
    });
  }

  it('reports a constant cycle at the constant evaluated first', () => {
    expect(found('Const A As Long = B\nConst B As Long = A').filter((d) => d[0] === 'constant-error')).toEqual([['constant-error', 2, 7]]);
  });
});
