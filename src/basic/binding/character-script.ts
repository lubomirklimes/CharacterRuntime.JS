// Translated from CharacterRuntime.NET (MIT).

// The binder is one class split over several files; each part installs its methods explicitly before the first binding.
import { Binder } from './binder.js';
import { installBinderExpressions } from './binder-expressions.js';
import { installBinderCalls } from './binder-calls.js';
import { installBinderStatements } from './binder-statements.js';
import { installBinderAnalysis } from './binder-analysis.js';

import { parseScript, type ScriptLimitsInput } from '../syntax/character-script-parse.js';
import { ScriptDiagnosticCodes, type ScriptDiagnostic } from '../syntax/script-diagnostic.js';
import type { ScriptParseResult, ScriptSyntaxTree } from '../syntax/script-syntax-tree.js';
import { SUPPORTED_MAJOR, SUPPORTED_MINOR } from '../syntax/parser.js';
import type { BoundProgram } from './bound-nodes.js';
import type { ScriptEnvironment } from './script-environment.js';
import type { ScriptFacts } from './script-facts.js';
import { buildSemanticModel } from './binder-semantic.js';
import type { ScriptSemanticModel } from './semantic-model.js';

/** The result of binding a tree for execution: the bound program and every diagnostic (parse, static, resolve). */
export interface ScriptBindResult {
  readonly program: BoundProgram;
  readonly diagnostics: readonly ScriptDiagnostic[];
}

let installed = false;

function installBinder(): void {
  if (installed) return;
  installBinderExpressions(Binder);
  installBinderCalls(Binder);
  installBinderStatements(Binder);
  installBinderAnalysis(Binder);
  installed = true;
}

function bindTree(tree: ScriptSyntaxTree, environment: ScriptEnvironment | undefined): { program: BoundProgram; diagnostics: ScriptDiagnostic[]; facts: ScriptFacts } {
  installBinder();
  const binder = new Binder(tree, environment);
  const program = binder.run();
  return { program, diagnostics: binder.diagnostics, facts: binder.facts() };
}

/**
 * Static validation (CharacterScript.md §10.1 `validate`, §16.3): the parse diagnostics of the tree followed by the static diagnostics
 * and, with an `environment`, the resolution of characters, resources, host bindings and interfaces. A tree with parse errors is not
 * bound (its parse diagnostics are returned). Without interface descriptions host members are reported as `unchecked-member` warnings,
 * never as valid. Sorted by line, column and code; at most 100. Never throws for problems in the script.
 */
export function validateScript(tree: ScriptSyntaxTree, environment?: ScriptEnvironment): ScriptDiagnostic[] {
  if (tree.hasErrors) return [...tree.diagnostics];
  const bound = bindTree(tree, environment);
  return ScriptDiagnosticCodes.normalize([...tree.diagnostics, ...bound.diagnostics]);
}

/**
 * The facts of a script that tools compare without running it (CharacterPack.md §12.2): the version, the entry points with their
 * parameters, the ids of `LoadCharacter`, `LoadResource` and `LoadResString`, the `HostCharacter` names, the `HostObject` names with the
 * interface types of their targets, the declared events and the observed event kinds. Names that are not constant expressions are not
 * facts (they are `dynamic-name` errors of `validate`).
 */
export function inspectScript(tree: ScriptSyntaxTree): ScriptFacts {
  return bindTree(tree, undefined).facts;
}

/**
 * `analyze(tree, environment?)` (CharacterScript.md §16.7): the semantic model of a parsed tree — its symbols, scopes and resolutions,
 * the built-in names and the members of types — computed by the same binder as `validateScript` with the same environment, without
 * running anything. The model is immutable and tied to this tree; it is complete only when the tree has no parse errors (a tree with
 * parse errors gives the declarations and resolutions of the lines that parsed). Never throws for problems in the script.
 */
export function analyzeScript(tree: ScriptSyntaxTree, environment?: ScriptEnvironment): ScriptSemanticModel {
  installBinder();
  const binder = new Binder(tree, environment);
  binder.references = new Map();
  binder.run();
  const diagnostics = tree.hasErrors ? [...tree.diagnostics] : ScriptDiagnosticCodes.normalize([...tree.diagnostics, ...binder.diagnostics]);
  return buildSemanticModel(binder, diagnostics);
}

/**
 * Binds a tree for execution (interpreter, `createInstance`): the bound program and every diagnostic (parse, static, resolve). The
 * program is executable only when `BoundProgram.isExecutable`.
 */
export function bindScript(tree: ScriptSyntaxTree, environment?: ScriptEnvironment): ScriptBindResult {
  const bound = bindTree(tree, environment);
  return { program: bound.program, diagnostics: ScriptDiagnosticCodes.normalize([...tree.diagnostics, ...bound.diagnostics]) };
}

/**
 * The language-neutral operations of CharacterScript.md §10.1 that need no host: `parse`, `validate`, `analyze` (the semantic model of
 * §16.7), and the facts the CharacterPack
 * script checker needs (`inspect`, CharacterPack.md §12.2); `bind` produces the bound program for the interpreter. None of them throws
 * for problems in the script text (only `parse` with invalid `limits`, which is misuse).
 */
export const CharacterScript = {
  /** The highest language version this implementation supports (§3.1). */
  supportedMajor: SUPPORTED_MAJOR,
  supportedMinor: SUPPORTED_MINOR,
  parse(source: string | Uint8Array, limits?: ScriptLimitsInput): ScriptParseResult {
    return parseScript(source, limits);
  },
  validate: validateScript,
  analyze: analyzeScript,
  inspect: inspectScript,
  bind: bindScript,
} as const;
