// Translated from CharacterRuntime.NET (MIT).

import { ScriptCanonicalForm, type ScriptCanonicalObject } from './script-canonical-form.js';
import type { ScriptDiagnostic, ScriptLimits } from './script-diagnostic.js';
import type { ScriptNode, ScriptRoot } from './script-nodes.js';
import type { SourceText } from './source-text.js';

/**
 * A parsed script (CharacterScript.md §16.1): the concrete tree with every token and trivia (`toFullString()` reproduces the decoded
 * text exactly; a leading byte-order mark is not part of the text), the parse diagnostics, the limits it was parsed with, and the
 * statements by id.
 */
export class ScriptSyntaxTree {
  /** @internal */
  constructor(
    /** @internal */ readonly source: SourceText,
    readonly root: ScriptRoot,
    /** The parse diagnostics (sorted by position, at most 100). */
    readonly diagnostics: readonly ScriptDiagnostic[],
    readonly limits: ScriptLimits,
    /** Statement and clause nodes indexed by statement id (§16.1): `statements[id].statementId === id`. */
    readonly statements: readonly ScriptNode[],
  ) {}

  /** The decoded source text. */
  get text(): string {
    return this.source.text;
  }

  get hasErrors(): boolean {
    return this.diagnostics.some((d) => d.isError);
  }

  /** The exact source text (trivia included). */
  toFullString(): string {
    return this.root.toFullString();
  }

  /** The canonical form (§16.1, §16.5) as a value of the Conformance.md §3.1 model. */
  toCanonical(): ScriptCanonicalObject {
    return ScriptCanonicalForm.of(this.root);
  }

  /** The canonical JSON text (Conformance.md §3.2) of `toCanonical()`. */
  toCanonicalJson(): string {
    return ScriptCanonicalForm.serialize(this.toCanonical());
  }

  /** The 1-based line and column of a UTF-16 offset (§4.1). */
  position(offset: number): { line: number; column: number } {
    return this.source.position(offset);
  }

  /** The innermost statement or clause whose span contains the offset, or undefined. */
  statementAt(offset: number): ScriptNode | undefined {
    let found: ScriptNode | undefined;
    for (const s of this.statements) {
      const span = s.span;
      if (span.start <= offset && offset < Math.max(span.end, span.start + 1)) found = s;
    }
    return found;
  }
}

/**
 * The result of `CharacterScript.parse` (§10.1): the tree (undefined when the text could not be read as a script at all:
 * `invalid-encoding`, `document-too-large`, `unsupported-version`) and the parse diagnostics.
 */
export class ScriptParseResult {
  constructor(readonly tree: ScriptSyntaxTree | undefined, readonly diagnostics: readonly ScriptDiagnostic[]) {}

  /** True when there is a tree and no parse error. */
  get success(): boolean {
    return this.tree !== undefined && !this.diagnostics.some((d) => d.isError);
  }
}
