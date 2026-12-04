import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import {
  parseScript, ScriptCanonicalForm, type ProcedureDeclaration, type ScriptCanonicalObject, type ScriptCanonicalValue, type ScriptLimitsInput,
  type ScriptParseResult, type ScriptSyntaxTree,
} from '../../../src/basic/syntax/index.js';

const here = dirname(fileURLToPath(import.meta.url));

/** The repository root. */
export const repositoryRoot = join(here, '..', '..', '..');

/** The approved examples (conformance/examples/script/*.charscript). */
export const examplesDirectory = join(repositoryRoot, 'conformance', 'examples', 'script');

export function exampleNames(): string[] {
  return readdirSync(examplesDirectory).filter((n) => n.endsWith('.charscript')).sort();
}

export function example(name: string): string {
  return readFileSync(join(examplesDirectory, name), 'utf8');
}

/** Parses a script; the text gets a version line unless it starts with one. */
export function parse(body: string, addVersion = true, limits?: ScriptLimitsInput): ScriptParseResult {
  const text = addVersion && !/^\s*version/i.test(body) ? 'Version 1.0\n' + body : body;
  return parseScript(text, limits);
}

/** A tree that must parse without diagnostics. */
export function tree(body: string): ScriptSyntaxTree {
  const result = parse(body);
  expect(result.diagnostics.map(String)).toEqual([]);
  return result.tree!;
}

/** The codes of the parse diagnostics. */
export function parseCodes(body: string, addVersion = true, limits?: ScriptLimitsInput): string[] {
  return parse(body, addVersion, limits).diagnostics.map((d) => d.code);
}

/** The canonical form of the first statement of `Main` in `Public Sub Main() … End Sub`. */
export function firstStatement(statements: string): ScriptCanonicalObject {
  const t = tree('Public Sub Main()\n' + statements + '\nEnd Sub\n');
  const proc = t.root.members[0] as ProcedureDeclaration;
  return ScriptCanonicalForm.of(proc.body[0]);
}

export function json(value: ScriptCanonicalValue): string {
  return ScriptCanonicalForm.serialize(value);
}

/** A canonical value without `line`, `column` and `id`. */
export function stripPositions(value: ScriptCanonicalValue): ScriptCanonicalValue {
  if (Array.isArray(value)) return value.map(stripPositions);
  if (value !== null && typeof value === 'object') {
    const result: ScriptCanonicalObject = {};
    for (const [k, v] of Object.entries(value)) if (k !== 'line' && k !== 'column' && k !== 'id') result[k] = stripPositions(v);
    return result;
  }
  return value;
}
