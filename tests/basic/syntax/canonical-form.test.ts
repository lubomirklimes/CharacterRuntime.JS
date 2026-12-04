import { describe, expect, it } from 'vitest';
import { ScriptCanonicalForm, type ScriptCanonicalObject } from '../../../src/basic/syntax/index.js';
import { firstStatement, json, parse, stripPositions, tree } from './support.js';

/** The canonical form (CharacterScript.md §16.1, §16.5): node kinds and members, precedence, literals, keyword spelling, ids, serialization. */
const canonical = (statement: string): string => json(firstStatement(statement));
const shape = (statement: string): string => json(stripPositions(firstStatement(statement)));
const expr = (expression: string): string => json(stripPositions(firstStatement('X = ' + expression).value));

describe('canonical form', () => {
  it('assignment', () => {
    expect(canonical('X = 1')).toBe(
      '{"column":1,"id":0,"kind":"AssignmentStatement","let":false,"line":3,"target":{"column":1,"kind":"NameExpression","line":3,"name":"X"},"value":{"column":5,"kind":"LiteralExpression","line":3,"type":"Integer","value":1}}');
    expect(canonical('Let X = 1')).toContain('"let":true');
  });

  const statements: [string, string][] = [
    ['Set C = Nothing', '{"kind":"SetStatement","target":{"kind":"NameExpression","name":"C"},"value":{"kind":"LiteralExpression","type":"Nothing","value":null}}'],
    ['C.Play "Wave", Interrupt:=True', '{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"String","value":"Wave"}},{"kind":"Argument","name":"Interrupt","value":{"kind":"LiteralExpression","type":"Boolean","value":true}}],"call":false,"callee":{"kind":"MemberAccess","member":"Play","target":{"kind":"NameExpression","name":"C"}},"kind":"CallStatement"}'],
    ['Call F(1)', '{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"Integer","value":1}}],"call":true,"callee":{"kind":"NameExpression","name":"F"},"kind":"CallStatement"}'],
    ['F (X)', '{"arguments":[{"kind":"Argument","name":null,"value":{"expression":{"kind":"NameExpression","name":"X"},"kind":"ParenthesizedExpression"}}],"call":false,"callee":{"kind":"NameExpression","name":"F"},"kind":"CallStatement"}'],
    ['F', '{"arguments":[],"call":false,"callee":{"kind":"NameExpression","name":"F"},"kind":"CallStatement"}'],
    ['Dim A(1 To 3) As Long, B', '{"kind":"DimStatement","variables":[{"bounds":[{"kind":"ArrayBound","lower":{"kind":"LiteralExpression","type":"Integer","value":1},"upper":{"kind":"LiteralExpression","type":"Integer","value":3}}],"kind":"Variable","name":"A","type":"Long"},{"bounds":null,"kind":"Variable","name":"B","type":null}],"withEvents":false}'],
    ['Dim D() As Double', '{"kind":"DimStatement","variables":[{"bounds":[],"kind":"Variable","name":"D","type":"Double"}],"withEvents":false}'],
    ['Static N As Integer', '{"kind":"StaticStatement","variables":[{"bounds":null,"kind":"Variable","name":"N","type":"Integer"}]}'],
    ['Const K As Long = 2, L = "a"', '{"constants":[{"kind":"Constant","name":"K","type":"Long","value":{"kind":"LiteralExpression","type":"Integer","value":2}},{"kind":"Constant","name":"L","type":null,"value":{"kind":"LiteralExpression","type":"String","value":"a"}}],"kind":"ConstStatement"}'],
    ['ReDim Preserve A(5), B(1 To 2) As Long', '{"items":[{"bounds":[{"kind":"ArrayBound","lower":null,"upper":{"kind":"LiteralExpression","type":"Integer","value":5}}],"kind":"ReDimItem","target":{"kind":"NameExpression","name":"A"},"type":null},{"bounds":[{"kind":"ArrayBound","lower":{"kind":"LiteralExpression","type":"Integer","value":1},"upper":{"kind":"LiteralExpression","type":"Integer","value":2}}],"kind":"ReDimItem","target":{"kind":"NameExpression","name":"B"},"type":"Long"}],"kind":"ReDimStatement","preserve":true}'],
    ['Erase A, B', '{"kind":"EraseStatement","targets":[{"kind":"NameExpression","name":"A"},{"kind":"NameExpression","name":"B"}]}'],
    ['exit sub', '{"kind":"ExitStatement","target":"Sub"}'],
    ['On Error GoTo Fail', '{"kind":"OnErrorStatement","label":"Fail","mode":"GoTo"}'],
    ['On Error GoTo 0', '{"kind":"OnErrorStatement","label":null,"mode":"Disable"}'],
    ['On Error Resume Next', '{"kind":"OnErrorStatement","label":null,"mode":"ResumeNext"}'],
    ['Resume Next', '{"kind":"ResumeStatement","label":null}'],
    ['Resume Retry', '{"kind":"ResumeStatement","label":"Retry"}'],
    ['RaiseEvent Done(1)', '{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"Integer","value":1}}],"kind":"RaiseEventStatement","name":"Done"}'],
    ['Sleep 500', '{"duration":{"kind":"LiteralExpression","type":"Integer","value":500},"kind":"SleepStatement"}'],
    ['Wait For Editor.RunFinished(Ok)', '{"captures":["Ok"],"event":"RunFinished","kind":"WaitForStatement","object":"Editor"}'],
    ['Unload C', '{"kind":"UnloadStatement","target":{"kind":"NameExpression","name":"C"}}'],
    ['DoEvents', '{"kind":"DoEventsStatement"}'],
    ['End', '{"kind":"EndStatement"}'],
    ['If A Then B = 1 Else C', '{"condition":{"kind":"NameExpression","name":"A"},"else":[{"arguments":[],"call":false,"callee":{"kind":"NameExpression","name":"C"},"kind":"CallStatement"}],"kind":"SingleLineIf","then":[{"kind":"AssignmentStatement","let":false,"target":{"kind":"NameExpression","name":"B"},"value":{"kind":"LiteralExpression","type":"Integer","value":1}}]}'],
    ['If A Then\nElseIf B Then\nElse\nEnd If', '{"body":[],"condition":{"kind":"NameExpression","name":"A"},"else":{"body":[],"kind":"ElseClause"},"elseIfs":[{"body":[],"condition":{"kind":"NameExpression","name":"B"},"kind":"ElseIfClause"}],"kind":"IfBlock"}'],
    ['Select Case X\nCase 1, 2 To 3, Is >= 4\nCase Else\nEnd Select', '{"cases":[{"body":[],"items":[{"kind":"CaseValue","value":{"kind":"LiteralExpression","type":"Integer","value":1}},{"kind":"CaseRange","lower":{"kind":"LiteralExpression","type":"Integer","value":2},"upper":{"kind":"LiteralExpression","type":"Integer","value":3}},{"kind":"CaseIs","operator":">=","value":{"kind":"LiteralExpression","type":"Integer","value":4}}],"kind":"CaseClause"}],"else":{"body":[],"kind":"CaseElseClause"},"expression":{"kind":"NameExpression","name":"X"},"kind":"SelectBlock"}'],
    ['For I = 1 To 10 Step 2\nNext I', '{"body":[],"end":{"kind":"LiteralExpression","type":"Integer","value":10},"kind":"ForBlock","next":"I","start":{"kind":"LiteralExpression","type":"Integer","value":1},"step":{"kind":"LiteralExpression","type":"Integer","value":2},"variable":"I"}'],
    ['Do Until A\nLoop', '{"body":[],"doCondition":{"condition":{"kind":"NameExpression","name":"A"},"kind":"LoopCondition","until":true},"kind":"DoBlock","loopCondition":null}'],
    ['Do\nLoop While A', '{"body":[],"doCondition":null,"kind":"DoBlock","loopCondition":{"condition":{"kind":"NameExpression","name":"A"},"kind":"LoopCondition","until":false}}'],
    ['While A\nWend', '{"body":[],"condition":{"kind":"NameExpression","name":"A"},"kind":"WhileBlock"}'],
    ['With C\n.Show\nEnd With', '{"body":[{"arguments":[],"call":false,"callee":{"kind":"MemberAccess","member":"Show","target":null},"kind":"CallStatement"}],"expression":{"kind":"NameExpression","name":"C"},"kind":"WithBlock"}'],
    ['Parallel Any\nBranch\nBranch\nEnd Parallel', '{"any":true,"branches":[{"body":[],"kind":"BranchClause"},{"body":[],"kind":"BranchClause"}],"kind":"ParallelBlock"}'],
  ];
  for (const [statement, expected] of statements) it(`statement form: ${statement.replace(/\n/g, ' / ')}`, () => expect(shape(statement)).toBe(expected));

  const render = (node: ScriptCanonicalObject): string => {
    switch (node.kind) {
      case 'BinaryExpression': return `(${render(node.left as ScriptCanonicalObject)} ${String(node.operator)} ${render(node.right as ScriptCanonicalObject)})`;
      case 'UnaryExpression': return `(${String(node.operator)} ${render(node.operand as ScriptCanonicalObject)})`;
      case 'NameExpression': return node.name as string;
      case 'LiteralExpression': return node.value === null ? 'Nothing' : String(node.value);
      case 'ParenthesizedExpression': return render(node.expression as ScriptCanonicalObject);
      default: return node.kind as string;
    }
  };
  const precedence: [string, string][] = [
    ['1 + 2 * 3', '(1 + (2 * 3))'], ['2 ^ 3 ^ 2', '((2 ^ 3) ^ 2)'], ['-2 ^ 2', '(- (2 ^ 2))'], ['A And B Or C Xor D', '(((A And B) Or C) Xor D)'],
    ['Not A = B', '(Not (A = B))'], ['A & B + C', '(A & (B + C))'], ['A Mod B \\ C * D', '(A Mod (B \\ (C * D)))'], ['A = B < C', '((A = B) < C)'],
    ['A Eqv B Imp C', '((A Eqv B) Imp C)'], ['X Is Nothing And Y', '((X Is Nothing) And Y)'], ['a mod b', '(a Mod b)'], ['2 ^ -1', '(2 ^ (- 1))'],
  ];
  for (const [expression, expected] of precedence) {
    it(`precedence: ${expression}`, () => expect(render(firstStatement('X = ' + expression).value as ScriptCanonicalObject)).toBe(expected));
  }

  const literals: [string, string][] = [
    ['32767', '{"kind":"LiteralExpression","type":"Integer","value":32767}'],
    ['32768', '{"kind":"LiteralExpression","type":"Long","value":32768}'],
    ['2147483648', '{"kind":"LiteralExpression","type":"Double","value":"2147483648"}'],
    ['1.50', '{"kind":"LiteralExpression","type":"Double","value":"1.50"}'],
    ['1E3', '{"kind":"LiteralExpression","type":"Double","value":"1E3"}'],
    ['.5', '{"kind":"LiteralExpression","type":"Double","value":".5"}'],
    ['&HFF', '{"kind":"LiteralExpression","type":"Long","value":255}'],
    ['&HFFFFFFFF', '{"kind":"LiteralExpression","type":"Long","value":-1}'],
    ['&o17', '{"kind":"LiteralExpression","type":"Long","value":15}'],
    ['"say ""hi"""', '{"kind":"LiteralExpression","type":"String","value":"say \\"hi\\""}'],
    ['true', '{"kind":"LiteralExpression","type":"Boolean","value":true}'],
    ['Left$(S, 1)', '{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"NameExpression","name":"S"}},{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"Integer","value":1}}],"kind":"InvocationExpression","target":{"kind":"NameExpression","name":"Left$"}}'],
    ['String(3, "x")', '{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"Integer","value":3}},{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"String","value":"x"}}],"kind":"InvocationExpression","target":{"kind":"NameExpression","name":"String"}}'],
    ['A(1).B.C(2)', '{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"Integer","value":2}}],"kind":"InvocationExpression","target":{"kind":"MemberAccess","member":"C","target":{"kind":"MemberAccess","member":"B","target":{"arguments":[{"kind":"Argument","name":null,"value":{"kind":"LiteralExpression","type":"Integer","value":1}}],"kind":"InvocationExpression","target":{"kind":"NameExpression","name":"A"}}}}}'],
    ['"😀é"', '{"kind":"LiteralExpression","type":"String","value":"😀é"}'],
  ];
  for (const [expression, expected] of literals) it(`literal and postfix: ${expression}`, () => expect(expr(expression)).toBe(expected));

  it('module declarations', () => {
    const t = tree(`Option Explicit
Private Type P
    X As Long
    C(1 To 2) As Double
End Type
Dim WithEvents E As CodeEditor
Const K = 1
Event Done(ByVal N As Long)
Private Function F(B() As Long, Optional ByVal A As Integer = 2) As Long
End Function
`);
    const root = ScriptCanonicalForm.of(t.root);
    expect(json(stripPositions(root.version))).toBe('{"kind":"VersionDirective","major":1,"minor":0}');
    const members = root.members as ScriptCanonicalObject[];
    expect(members.map((m) => m.kind)).toEqual(['OptionExplicitStatement', 'TypeDeclaration', 'DimStatement', 'ConstStatement', 'EventDeclaration', 'FunctionProcedure']);
    expect(json(stripPositions(members[1]))).toBe('{"fields":[{"bounds":null,"kind":"Field","name":"X","type":"Long"},{"bounds":[{"kind":"ArrayBound","lower":{"kind":"LiteralExpression","type":"Integer","value":1},"upper":{"kind":"LiteralExpression","type":"Integer","value":2}}],"kind":"Field","name":"C","type":"Double"}],"kind":"TypeDeclaration","name":"P","private":true}');
    expect(json(members[2])).toContain('"withEvents":true');
    expect(json(stripPositions(members[4]))).toBe('{"kind":"EventDeclaration","name":"Done","parameters":[{"array":false,"default":null,"kind":"Parameter","name":"N","optional":false,"passing":"ByVal","type":"Long"}]}');
    expect(json(stripPositions(members[5]))).toBe('{"access":"Private","body":[],"kind":"FunctionProcedure","name":"F","parameters":[{"array":true,"default":null,"kind":"Parameter","name":"B","optional":false,"passing":null,"type":"Long"},{"array":false,"default":{"kind":"LiteralExpression","type":"Integer","value":2},"kind":"Parameter","name":"A","optional":true,"passing":"ByVal","type":"Integer"}],"returnType":"Long"}');
    // module-level statements have no id
    expect(json(members[2])).toContain('"id":null');
  });

  it('writes keywords in canonical spelling and names as written', () => {
    const a = tree('public sub main()\ndim x as LONG\nx = x MOD 2\nend sub\n').toCanonicalJson();
    expect(a).toContain('"access":"Public"');
    expect(a).toContain('"type":"Long"');
    expect(a).toContain('"operator":"Mod"');
    expect(a).toContain('"name":"main"');
    expect(a).toContain('"name":"x"');
  });

  it('ignores trivia (only positions differ)', () => {
    const plain = 'Public Sub Main()\nDim X As Long\nX = 1 + 2\nEnd Sub\n';
    const trivia = "Public Sub Main()   ' entry\n\n  Dim X As Long\n  X = 1 _\n      + 2 ' sum\nRem done\nEnd Sub\n";
    expect(tree(trivia).toCanonicalJson()).not.toBe(tree(plain).toCanonicalJson());
    expect(json(stripPositions(ScriptCanonicalForm.of(tree(trivia).root)))).toBe(json(stripPositions(ScriptCanonicalForm.of(tree(plain).root))));
  });

  it('numbers statements in pre-order over procedures, clauses included', () => {
    const t = tree(`Dim M As Long
Public Sub A()
    If M = 1 Then
        M = 2
    ElseIf M = 3 Then
        M = 4
    Else
        Parallel
        Branch
            M = 5
        Branch
            If M Then M = 6 Else M = 7
        End Parallel
    End If
Start:
    M = 8
End Sub
Private Sub B()
    Select Case M
    Case 1
    Case Else
        M = 9
    End Select
End Sub
`);
    expect(t.statements.map((s) => s.kind)).toEqual(['IfBlock', 'AssignmentStatement', 'ElseIfClause', 'AssignmentStatement', 'ElseClause',
      'ParallelBlock', 'BranchClause', 'AssignmentStatement', 'BranchClause', 'SingleLineIf', 'AssignmentStatement', 'AssignmentStatement',
      'AssignmentStatement', 'SelectBlock', 'CaseClause', 'CaseElseClause', 'AssignmentStatement']);
    expect(t.statements.map((s) => s.statementId)).toEqual([...Array(17).keys()]);
    expect(t.root.members[0].statementId).toBe(-1);
  });

  it('escapes in the serialization', () => {
    expect(ScriptCanonicalForm.serialize({ b: {}, a: [1, true, null, 'q"\\\n\u0001é'] })).toBe('{"a":[1,true,null,"q\\"\\\\\\u000a\\u0001é"],"b":{}}');
  });

  it('keeps invalid lines as invalid statements', () => {
    const result = parse('Public Sub Main()\nX = (\nSleep 1\nEnd Sub\n');
    const j = result.tree!.toCanonicalJson();
    expect(j).toContain('"kind":"InvalidStatement"');
    expect(j).toContain('"kind":"SleepStatement"');
    expect(result.tree!.toFullString()).toBe('Version 1.0\nPublic Sub Main()\nX = (\nSleep 1\nEnd Sub\n');
  });

  it('gives UTF-16 columns and offsets to nodes after non-BMP characters', () => {
    const t = tree('Public Sub Main()\nDim S As String\nS = "😀": S = "x"\nEnd Sub\n');
    const second = t.statements[2];
    expect(second.kind).toBe('AssignmentStatement');
    expect(ScriptCanonicalForm.of(second).column).toBe(11);
    expect(second.span.start).toBe(t.text.indexOf('S = "x"'));
  });
});
