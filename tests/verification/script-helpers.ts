// Shared helpers of the adversarial CharacterScript tests: the public API only (CharacterScript, ScriptEvalRunner, ScriptHost).
import { expect } from 'vitest';
import { CharacterScript, ScriptEvalRunner, type ScriptEvalOptions, type ScriptEvalResult } from '../../src/basic/index.js';
import { serialize, type Value } from '../../tools/conformance/canonical.js';
import { toTyped } from '../../tools/conformance/typed-values.js';

export const VERSION = 'Version 1.0\n';

/** A script with an `Out` event of `type` and a `Main` with `body`; `declarations` go before `Main`, `procedures` after it. */
export function program(body: string, declarations = '', procedures = '', type = 'String'): string {
  return `${VERSION}Event Out(ByVal V As ${type})\n${declarations}\nPublic Sub Main()\n${body}\nEnd Sub\n${procedures}\n`;
}

export interface Evaluated {
  readonly status: string | undefined;
  /** The `Out` arguments as typed values (CF §12.3) in canonical text. */
  readonly out: string[];
  /** The `Out` arguments' plain payloads (strings, numbers, booleans; Single/Double as bit text). */
  readonly values: Value[];
  /** Error numbers of every script-error, in order. */
  readonly errors: number[];
  /** The final error number, or null. */
  readonly error: number | null;
  readonly diagnostics: string[];
  readonly raw: ScriptEvalResult;
}

export function evaluate(source: string, options: ScriptEvalOptions = {}): Evaluated {
  const raw = ScriptEvalRunner.run(source, options);
  const typed = raw.raised.flatMap((r) => r.arguments.map(toTyped));
  return {
    status: raw.status, out: typed.map(serialize), values: typed.map((t) => (t as Value[])[1]!),
    errors: raw.errors.map((e) => e.number), error: raw.error?.number ?? null,
    diagnostics: (raw.diagnostics ?? []).filter((d) => d.isError).map((d) => d.code), raw,
  };
}

/** Runs `body` in Main and returns the Out strings; the run must complete. */
export function outputs(body: string, declarations = '', procedures = ''): Value[] {
  const r = evaluate(program(body, declarations, procedures));
  expect(r.diagnostics, 'diagnostics').toEqual([]);
  expect(r.status, `status (errors ${r.errors.join(',')})`).toBe('completed');
  return r.values;
}

/** Runs `body` in Main; the run must fail with `number`. Returns the Out strings raised before. */
export function fails(number: number, body: string, declarations = '', procedures = ''): Value[] {
  const r = evaluate(program(body, declarations, procedures));
  expect(r.diagnostics, 'diagnostics').toEqual([]);
  expect([r.status, r.error]).toEqual(['failed', number]);
  return r.values;
}

/** The error codes of validating `source` without an environment (parse errors when it does not parse). */
export function staticErrors(source: string): string[] {
  const parsed = CharacterScript.parse(source);
  if (!parsed.tree || parsed.tree.hasErrors) return parsed.diagnostics.filter((d) => d.isError).map((d) => d.code);
  return CharacterScript.validate(parsed.tree).filter((d) => d.isError).map((d) => d.code);
}

const view = new DataView(new ArrayBuffer(8));
export function singleHex(x: number): string {
  view.setFloat32(0, x);
  return view.getUint32(0).toString(16).padStart(8, '0');
}
export function doubleHex(x: number): string {
  view.setFloat64(0, x);
  return view.getUint32(0).toString(16).padStart(8, '0') + view.getUint32(4).toString(16).padStart(8, '0');
}
