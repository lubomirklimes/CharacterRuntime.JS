import { describe, expect, it } from 'vitest';
import {
  BoundAssignment, BoundBinary, BoundCallStatement, BoundConversion, BoundDo, BoundDoEvents, BoundElementReference, BoundEnd, BoundErase,
  BoundExit, BoundFieldReference, BoundFor, BoundIf, BoundIntrinsicCall, BoundMemberCall, BoundOnError, BoundParallel, BoundProcedureCall,
  BoundPropertyAssignment, BoundRaiseEvent, BoundReDim, BoundResume, BoundSelect, BoundSet, BoundSleep, BoundUnload, BoundVariableReference,
  BoundWaitFor, BoundWith, BoundWithReference, CharacterScript, ScalarType, type BoundStatement,
} from '../../../src/basic/binding/index.js';
import { parseScript } from '../../../src/basic/syntax/index.js';
import { ScriptScalarType as T, ScriptValue } from '../../../src/basic/values/script-value.js';
import { example } from '../syntax/support.js';
import { parse } from '../syntax/support.js';
import { diagnostics, exampleEnvironment, program } from './support.js';

/** The bound tree: statement forms, storage layout, arguments, labels, analyses and facts. */
const decls = `Type Point
    X As Double
    Y As Double
End Type
Dim Owl As Character
Dim WithEvents Editor As CodeEditor
Dim Values() As Long
Dim Path(1 To 3) As Point
Event Done(ByVal Score As Long)
Sub Bump(N As Long)
    N = N + 1
End Sub`;

const forms: [string, abstract new (...args: never[]) => BoundStatement][] = [
  ['Dim N As Long\nN = 1', BoundAssignment], ['Dim N As Long\nLet N = 1', BoundAssignment], ['Path(1).X = 2', BoundAssignment],
  ['Dim P As Point\nP = Path(2)', BoundAssignment], ['Dim A() As Long\nA = Values', BoundAssignment],
  ['Set Owl = LoadCharacter("owl")', BoundSet], ['Set Editor = HostObject("editor")', BoundSet],
  ['Owl.Left = 10', BoundPropertyAssignment], ['Editor.ReadOnly = True', BoundPropertyAssignment],
  ['Owl.Play "Wave", Interrupt:=True', BoundCallStatement], ['Call Owl.Play("Wave")', BoundCallStatement],
  ['Dim N As Long\nBump N', BoundCallStatement], ['Randomize 7', BoundCallStatement], ['Err.Raise 5', BoundCallStatement],
  ['Err.Clear', BoundCallStatement], ['Editor.HighlightLine 3', BoundCallStatement],
  ['If True Then Sleep 1 Else Sleep 2', BoundIf], ['If True Then\nSleep 1\nElseIf False Then\nSleep 2\nElse\nSleep 3\nEnd If', BoundIf],
  ['Select Case 3\nCase 1, 2 To 4, Is > 5\nSleep 1\nCase Else\nSleep 2\nEnd Select', BoundSelect],
  ['Dim I As Integer\nFor I = 1 To 3 Step 2\nNext I', BoundFor], ['Do While False\nLoop', BoundDo], ['Do\nLoop Until True', BoundDo],
  ['While False\nWend', BoundDo], ['With Owl\n.Show\nEnd With', BoundWith],
  ['Parallel Any\nBranch\nSleep 1\nBranch\nWait For Editor.RunFinished\nEnd Parallel', BoundParallel],
  ['ReDim Preserve Values(1 To 5)', BoundReDim], ['Erase Values, Path', BoundErase], ['Exit Sub', BoundExit],
  ['On Error Resume Next', BoundOnError], ['On Error GoTo 0', BoundOnError], ['RaiseEvent Done(42)', BoundRaiseEvent],
  ['Sleep 100', BoundSleep], ['Dim B As Boolean\nWait For Editor.RunFinished(B)', BoundWaitFor], ['Unload Owl', BoundUnload],
  ['DoEvents', BoundDoEvents], ['End', BoundEnd],
];

const call = (s: BoundStatement): BoundProcedureCall => (s as BoundCallStatement).call as BoundProcedureCall;

describe('bound program', () => {
  for (const [statements, expected] of forms) {
    it(`statement form ${expected.name}: ${statements.replace(/\n/g, ' / ').slice(0, 60)}`, () => {
      const parsed = parse(decls + '\nPublic Sub Main()\n' + statements + '\nEnd Sub\n');
      const bound = CharacterScript.bind(parsed.tree!, exampleEnvironment());
      expect(bound.diagnostics.filter((d) => d.isError).map(String)).toEqual([]);
      const body = bound.program.entry('Main')!.body!.statements;
      expect(body[body.length - 1]).toBeInstanceOf(expected);
    });
  }

  it('maps statements by id', () => {
    const p = program('Public Sub Main()\nDim N As Long\nIf N = 1 Then\nN = 2\nElse\nN = 3\nEnd If\nEnd Sub\n');
    const main = p.entry('Main')!;
    const ifStatement = main.body!.statements[0] as BoundIf;
    expect(p.statementsById.has(main.declaration.body[0].statementId)).toBe(false);
    expect(p.statementsById.get(ifStatement.id)).toBe(ifStatement);
    expect(p.statementsById.get(ifStatement.id + 2)).toBe(ifStatement);
    expect(p.statementsById.get(ifStatement.id + 1)).toBe(ifStatement.clauses[0].body.statements[0]);
  });

  it('lays out frames and storage', () => {
    const p = program(`Dim A As Long
Dim B(1 To 10) As Double
Type P
    X As Long
    C(1 To 4) As Long
End Type
Function F(ByVal X As Long, Y As Long, Z() As Long, Optional ByVal W As Integer = 3) As Long
    Dim L As Long
    Dim Q As P
    Static S As String
    Dim D() As Long
    F = X + Y + W + L + Q.X + Len(S) + UBound(Z) + UBound(D)
End Function
Public Sub Main()
    Dim Z() As Long
    ReDim Z(1)
    A = F(1, A, Z) + B(1)
End Sub
`);
    const f = p.procedures.find((x) => x.name === 'F')!;
    expect(f.frameSlots.map((v) => v.name)).toEqual(['X', 'Y', 'Z', 'W', 'F', 'L', 'Q', 'D']);
    expect(f.frameSlots.map((v) => v.slot)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(f.parameters.map((v) => v.passing)).toEqual(['byVal', 'byRef', 'array', 'byVal']);
    expect(f.parameters[3].defaultValue!.equals(ScriptValue.integer(3))).toBe(true);
    expect(f.frameCells).toBe(1 + 1 + 1 + 1 + 5);
    expect(f.statics.map((v) => v.name)).toEqual(['S']);
    expect(f.statics[0].slot).toBe(0);
    expect(p.moduleVariables.map((v) => v.slot)).toEqual([0, 1]);
    expect(p.moduleCells).toBe(1 + 10 + 1);
    expect(p.records[0].cellCount).toBe(5);
    const sum = ((p.entry('Main')!.body!.statements[1] as BoundAssignment).value as BoundConversion).operand as BoundBinary;
    const c = (sum.left as BoundConversion).operand as BoundProcedureCall;
    expect(c.arguments.map((a) => a.kind)).toEqual(['value', 'reference', 'array', 'default']);
    expect(c.arguments[3].defaultValue!.equals(ScriptValue.integer(3))).toBe(true);
    expect(c.evaluationOrder).toEqual([0, 1, 2]);
  });

  it('binds ByRef arguments', () => {
    const p = program(`Type P
    X As Long
End Type
Sub Swap(A As Long, B As Long)
    Dim T As Long
    T = A: A = B: B = T
End Sub
Sub Show(ByVal A As Long, B As Long)
    Dim C As Long
    C = A + B
End Sub
Public Sub Main()
    Dim X As Long, Y As Long, I As Integer, V(3) As Long, Q As P
    Swap X, (Y)
    Call Swap(V(1), Q.X)
    Swap (I), Y
    Swap X + 1, 3
    Show B:=X, A:=I
End Sub
`);
    const main = p.entry('Main')!.body!.statements;
    expect(call(main[0]).arguments.map((a) => a.kind)).toEqual(['reference', 'temporary']);
    expect(call(main[1]).arguments[0].value).toBeInstanceOf(BoundElementReference);
    expect(call(main[1]).arguments[1].value).toBeInstanceOf(BoundFieldReference);
    expect((call(main[2]).arguments[0].value!.type as ScalarType).scalar).toBe(T.long);
    expect(call(main[3]).arguments.map((a) => a.kind)).toEqual(['temporary', 'temporary']);
    const named = call(main[4]);
    expect(named.evaluationOrder).toEqual([1, 0]);
    expect(named.arguments.map((a) => a.kind)).toEqual(['value', 'reference']);
    expect(p.procedures.find((x) => x.name === 'Swap')!.mayWriteParameter).toEqual([true, true]);
    expect(p.procedures.find((x) => x.name === 'Show')!.mayWriteParameter).toEqual([false, false]);
  });

  it('computes may-write through calls and globals', () => {
    const p = program(`Dim Total As Long
Sub Inner(A As Long, B As Long)
    Total = A
    B = 1
End Sub
Sub Outer(X As Long, Y As Long)
    Inner X, Y
End Sub
Sub Rec(N As Long)
    If N > 0 Then Rec N
End Sub
Public Sub Main()
    Dim P As Long, Q As Long
    Outer P, Q
    Rec P
End Sub
`);
    const outer = p.procedures.find((x) => x.name === 'Outer')!;
    expect(outer.mayWriteParameter).toEqual([false, true]);
    expect([...outer.mayWriteGlobals].map((v) => v.name)).toEqual(['Total']);
    expect(p.procedures.find((x) => x.name === 'Rec')!.mayWriteParameter).toEqual([false]);
  });

  it('computes Parallel write sets for the run-time alias check', () => {
    const p = program(`Dim Total As Long
Sub Fill(A() As Long)
    A(0) = 1
End Sub
Sub Work(R As Long, A() As Long)
    Parallel
    Branch
        R = 1
    Branch
        Fill A
        Total = 2
    End Parallel
End Sub
Public Sub Main()
    Dim X As Long, B(2) As Long
    Work X, B
End Sub
`);
    const parallel = p.procedures.find((x) => x.name === 'Work')!.body!.statements[0] as BoundParallel;
    expect(parallel.isAny).toBe(false);
    expect(parallel.branches[0].writeSet.map((v) => v.name)).toEqual(['R']);
    expect(parallel.branches[1].writeSet.map((v) => v.name).sort()).toEqual(['A', 'Total']);
    expect(parallel.branches[0].writeSet[0].isReference).toBe(true);
  });

  for (const lineEnd of ['\n', '\r\n']) {
    it(`refuses Exit Sub inside a branch with ${JSON.stringify(lineEnd)} line ends`, () => {
      const lines = ['Public Sub Main()', 'On Error GoTo Failed', 'Parallel', 'Branch', 'On Error GoTo Inner', 'Sleep 2', 'Exit Sub',
        'Inner:', 'Resume Next', 'Branch', 'Sleep 3', 'End Parallel', 'Exit Sub', 'Failed:', 'Resume Done', 'Done:', 'End Sub'];
      const all = diagnostics(lines.join(lineEnd) + lineEnd);
      expect(all.map((d) => [d.code, d.span.startLine])).toEqual([['invalid-exit', 8]]);
    });
  }

  it('resolves labels to their scope', () => {
    const p = program(`Public Sub Main()
    On Error GoTo Failed
    Sleep 1
    Parallel
    Branch
        On Error GoTo Inner
        Sleep 2
        Sleep 4
Inner:
        Resume Next
    Branch
        Sleep 3
    End Parallel
    Exit Sub
Failed:
    Resume Done
Done:
End Sub
`);
    const body = p.entry('Main')!.body!;
    const onError = body.statements[0] as BoundOnError;
    expect(onError.label!.block).toBe(body);
    expect(onError.label!.index).toBe(4);
    const branch = (body.statements[2] as BoundParallel).branches[0];
    const inner = branch.body.statements[0] as BoundOnError;
    expect(inner.label!.block).toBe(branch.body);
    expect(inner.label!.index).toBe(3);
    expect((body.statements[4] as BoundResume).label!.index).toBe(5);
    expect(body.statements).toHaveLength(5);
  });

  it('holds objects by value and records by reference in With', () => {
    const p = program(`Type P
    X As Double
End Type
Dim Owl As Character
Public Sub Main()
    Dim Q(2) As P
    With Owl
        .Show
        With Q(1)
            .X = .X + 1
        End With
    End With
End Sub
`);
    const outer = p.entry('Main')!.body!.statements[0] as BoundWith;
    const inner = outer.body.statements[1] as BoundWith;
    expect([outer.isReference, inner.isReference]).toEqual([false, true]);
    expect([outer.slot, inner.slot]).toEqual([0, 1]);
    expect(p.entry('Main')!.withSlots).toBe(2);
    const field = (inner.body.statements[0] as BoundAssignment).target as BoundFieldReference;
    expect(field).toBeInstanceOf(BoundFieldReference);
    expect((field.record as BoundWithReference).with).toBe(inner);
    const c = (outer.body.statements[0] as BoundCallStatement).call as BoundMemberCall;
    expect(c.member.isRequest).toBe(true);
    expect(c.arguments.map((a) => a?.constant?.booleanValue)).toEqual([false]);
  });

  it('binds For steps and function results', () => {
    const p = program(`Function Twice(ByVal N As Single) As Single
    Twice = N
    Twice = Twice * 2
End Function
Public Sub Main()
    Dim I As Byte, X As Single
    For I = 1 To 3
        X = Twice(I)
    Next
End Sub
`);
    const forStatement = p.entry('Main')!.body!.statements[0] as BoundFor;
    expect(forStatement.type.scalar).toBe(T.byte);
    expect(forStatement.step.constant!.equals(ScriptValue.byte(1))).toBe(true);
    const twice = p.procedures.find((x) => x.name === 'Twice')!;
    const second = twice.body!.statements[1] as BoundAssignment;
    expect((second.target as BoundVariableReference).variable).toBe(twice.result);
    expect(((second.value as BoundBinary).left as BoundVariableReference).variable).toBe(twice.result);
  });

  it('binds events, handlers and entries', () => {
    const p = program(`Dim WithEvents Owl As Character
Dim WithEvents Editor As CodeEditor
Dim Editor_Count As Long
Event Finished(ByVal Score As Long, ByVal Name As String)
Private Sub Owl_Click()
End Sub
Private Sub Editor_LineChanged(ByVal Line As Long)
    Editor_Count = Line
End Sub
Public Sub Main(Optional ByVal Topic As String = "x")
    Set Owl = LoadCharacter("owl")
    Set Editor = HostObject("editor")
    Wait For Editor.RunFinished
    RaiseEvent Finished(Name:="a", Score:=1)
End Sub
Public Sub Second()
End Sub
`);
    expect(p.procedures.filter((x) => x.isEntry).map((x) => x.name)).toEqual(['Main', 'Second']);
    expect(p.observedEvents.map(String)).toEqual(['Owl.Click', 'Editor.LineChanged', 'Editor.RunFinished']);
    expect(p.handlers.size).toBe(2);
    for (const [kind, handler] of p.handlers) expect(handler.handledEvent).toBe(kind);
    const main = p.entry('Main')!.body!.statements;
    const raise = main[3] as BoundRaiseEvent;
    expect(raise.arguments.map((a) => (a.type as ScalarType).scalar)).toEqual([T.long, T.string]);
    expect(p.observedEvents).toContain((main[2] as BoundWaitFor).kind);
    const set = main[1] as BoundSet;
    expect(set.withEventsVariable).toBeDefined();
    const hostObject = set.value as BoundIntrinsicCall;
    expect([hostObject.name, hostObject.interface]).toEqual(['editor', 'CodeEditor']);
  });

  it('reports facts', () => {
    const facts = CharacterScript.inspect(parseScript(example('14-pack-resources.charscript')).tree!);
    expect([facts.versionMajor, facts.versionMinor]).toEqual([1, 0]);
    expect(facts.entries.length).toBeGreaterThan(0);
    expect(facts.characterIds.length + facts.hostCharacters.length).toBeGreaterThan(0);
    const all = CharacterScript.inspect(parseScript(`Version 1.0
Dim WithEvents Editor As CodeEditor
Dim Guide As Character
Event Scored(ByVal Points As Long)
Public Sub Main(ByVal Name As String, Optional Count As Integer = 2)
    Dim R As Resource, S As String
    Set Editor = HostObject("editor")
    Set Guide = HostCharacter("guide")
    Set Guide = LoadCharacter("owl")
    Set Guide = LoadCharacter("owl")
    Set R = LoadResource("intro-audio")
    S = LoadResString("welcome-text")
    Wait For Editor.RunFinished
End Sub
Private Sub Helper()
End Sub
`).tree!);
    expect(all.entries).toHaveLength(1);
    expect(all.entries[0].name).toBe('Main');
    expect(all.entries[0].parameters.map((x) => [x.name, x.type, x.isByRef, x.isOptional, x.defaultValue?.integerValue]))
      .toEqual([['Name', T.string, false, false, undefined], ['Count', T.integer, true, true, 2]]);
    expect(all.characterIds).toEqual(['owl']);
    expect(all.hostCharacters).toEqual(['guide']);
    expect(all.resourceIds).toEqual(['intro-audio']);
    expect(all.resStringIds).toEqual(['welcome-text']);
    expect(all.hostObjects).toEqual([{ name: 'editor', interface: 'CodeEditor' }]);
    expect(all.events.map((e) => e.name)).toEqual(['Scored']);
    expect(all.observedEvents).toEqual([{ variable: 'Editor', event: 'RunFinished', hasHandler: false }]);
  });

  it('inspects scripts with errors', () => {
    const parsed = parseScript('Version 1.0\nPublic Sub Main(\nSet X = LoadCharacter("owl")\nEnd Sub\nPublic Sub Other()\nDim C As Character\nSet C = LoadCharacter("fox")\nY = (\nEnd Sub\n');
    expect(CharacterScript.inspect(parsed.tree!).characterIds).toContain('fox');
  });
});
