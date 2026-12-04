import { expect } from 'vitest';
import {
  BoundAssignment, CharacterScript, ScriptInterfaceDescription, type BoundExpression, type BoundProgram, type BoundStatement,
  type ScriptEnvironment,
} from '../../../src/basic/binding/index.js';
import type { ScriptDiagnostic } from '../../../src/basic/syntax/index.js';
import { parse } from '../syntax/support.js';

/** The CodeEditor interface of CharacterScript.md §10.2. */
export const codeEditorJson = `{
  "interface": "CodeEditor",
  "members": [
    { "name": "HighlightLine", "kind": "sub", "parameters": [ { "name": "Line", "type": "Long" } ] },
    { "name": "ShowHint", "kind": "sub", "optional": true,
      "parameters": [ { "name": "Message", "type": "String" }, { "name": "Seconds", "type": "Integer", "default": 5 } ] },
    { "name": "LineCount", "kind": "function", "parameters": [], "returns": "Long" },
    { "name": "CurrentLine", "kind": "property", "type": "Long", "access": "read" },
    { "name": "ReadOnly", "kind": "property", "type": "Boolean", "access": "readwrite" }
  ],
  "events": [
    { "name": "RunFinished", "parameters": [ { "name": "Success", "type": "Boolean" } ] },
    { "name": "LineChanged", "parameters": [ { "name": "Line", "type": "Long" } ] },
    { "name": "TextChanged", "parameters": [] }
  ]
}`;

export function codeEditor(): ScriptInterfaceDescription {
  const result = ScriptInterfaceDescription.fromJson(codeEditorJson);
  expect(result.diagnostics.map(String)).toEqual([]);
  return result.description!;
}

const animations = [
  'Applause', 'Blink', 'Bow', 'Congratulate', 'Dance', 'Explain', 'Greet', 'Land', 'Laugh', 'Listen', 'RestPose', 'Sad',
  'Surprised', 'Think', 'Wave', 'Count', 'Waiting', 'Pleased', 'Search', 'GetAttention', 'Read', 'Write', 'Fly', 'Hide', 'Show',
];

/** An environment in which every approved example resolves (examples/README.md). */
export function exampleEnvironment(): ScriptEnvironment {
  return {
    characters: ['owl', 'fox', 'robot', 'ada', 'bit', 'tutor', 'bear', 'bee'].map((id) => ({
      id, animations, states: ['Speaking', 'Idling', 'Moving', 'Hearing', 'Listening', 'Thinking'],
    })),
    resources: [
      { id: 'intro-audio', type: 'audio/wav' }, { id: 'step1-audio', type: 'audio/wav' }, { id: 'step2-audio', type: 'audio/wav' },
      { id: 'step3-audio', type: 'audio/wav' }, { id: 'welcome-audio', type: 'audio/mpeg', language: 'en', durationMs: 2400 },
      { id: 'welcome-text', type: 'text/plain' },
    ],
    interfaces: [codeEditor()],
    hostCharacters: ['guide'],
    hostObjects: [{ name: 'editor', interface: 'CodeEditor' }],
  };
}

/** All diagnostics of a script (parse and validation). */
export function diagnostics(body: string, environment?: ScriptEnvironment): ScriptDiagnostic[] {
  const parsed = parse(body);
  expect(parsed.tree).toBeDefined();
  return CharacterScript.validate(parsed.tree!, environment);
}

/** All diagnostic codes of a script. */
export function codes(body: string, environment?: ScriptEnvironment): string[] {
  return diagnostics(body, environment).map((d) => d.code);
}

/** The codes of a script with the body of `Public Sub Main()`. */
export function mainCodes(statements: string, declarations = '', environment?: ScriptEnvironment): string[] {
  return codes(declarations + '\nPublic Sub Main()\n' + statements + '\nEnd Sub\n', environment);
}

/** (code, line, column) of every diagnostic. */
export function found(body: string, environment?: ScriptEnvironment): [string, number, number][] {
  return diagnostics(body, environment).map((d) => [d.code, d.span.startLine, d.span.startColumn]);
}

/** Binds a script that must have no diagnostics at all. */
export function program(body: string, environment?: ScriptEnvironment): BoundProgram {
  const parsed = parse(body);
  expect(parsed.diagnostics.map(String)).toEqual([]);
  const bound = CharacterScript.bind(parsed.tree!, environment ?? exampleEnvironment());
  expect(bound.diagnostics.map(String)).toEqual([]);
  return bound.program;
}

/** The bound statements of `Main` in a program with the given statements. */
export function mainStatements(statements: string, declarations = ''): readonly BoundStatement[] {
  return program(declarations + '\nPublic Sub Main()\n' + statements + '\nEnd Sub\n').entry('Main')!.body!.statements;
}

/** The bound expression assigned by `R = expression` (R declared with the given type). */
export function assignedExpression(expression: string, resultType = 'Double', declarations = ''): BoundExpression {
  const statements = mainStatements(`Dim R As ${resultType}\nR = ${expression}`, declarations);
  return (statements[0] as BoundAssignment).value;
}
