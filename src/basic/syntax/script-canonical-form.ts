// Translated from CharacterRuntime.NET (MIT).

import type { ArrayBound, ScriptNode } from './script-nodes.js';
import type { ScriptToken } from './script-token.js';

/**
 * A value of the canonical model of Conformance.md §3: null, boolean, integer, string, list or object (keys sorted by UTF-16 code
 * unit order when serialized). Integers are JavaScript numbers (always safe integers in a canonical tree).
 */
export type ScriptCanonicalValue = null | boolean | number | string | ScriptCanonicalValue[] | ScriptCanonicalObject;

/** An object of the canonical model. */
export interface ScriptCanonicalObject {
  [key: string]: ScriptCanonicalValue;
}

/**
 * The canonical form of a syntax tree (CharacterScript.md §16.1, §16.5): every node becomes an object with `kind`, `line` and
 * `column` (the start of its first token), `id` (statement and clause kinds only: the statement id, null outside procedures) and the
 * members of its kind. Trivia and punctuation are omitted; keywords are in canonical spelling; names as written; floating literals as
 * their source text.
 */
export const ScriptCanonicalForm = {
  of(node: ScriptNode): ScriptCanonicalObject {
    const members: ScriptCanonicalObject = {};
    node.addCanonical(members);
    members.kind = node.kind;
    const span = node.span;
    members.line = span.startLine;
    members.column = span.startColumn;
    if (node.isStatement) members.id = node.statementId < 0 ? null : node.statementId;
    return members;
  },

  node(node: ScriptNode | undefined): ScriptCanonicalValue {
    return node === undefined ? null : ScriptCanonicalForm.of(node);
  },

  nodes(nodes: readonly ScriptNode[]): ScriptCanonicalValue {
    return nodes.map((n) => ScriptCanonicalForm.of(n));
  },

  /** A keyword in canonical spelling, a name as written; null when absent. */
  name(token: ScriptToken | undefined): ScriptCanonicalValue {
    return token === undefined ? null : token.canonicalText;
  },

  /** A token's text as written; null when absent. */
  text(token: ScriptToken | undefined): ScriptCanonicalValue {
    return token === undefined ? null : token.text;
  },

  bounds(bounds: readonly ArrayBound[] | undefined): ScriptCanonicalValue {
    return bounds === undefined ? null : ScriptCanonicalForm.nodes(bounds);
  },

  /** Operator text in the canonical form: symbols as written, word operators in canonical keyword spelling. */
  operatorText(op: ScriptToken): ScriptCanonicalValue {
    return op.isKeyword ? op.canonicalText : op.text;
  },

  /**
   * The canonical serialization of Conformance.md §3.2: no insignificant whitespace, object keys sorted by UTF-16 code units, integers
   * in decimal, strings escaping only `"`, `\` and U+0000–U+001F (as `\u00xx`).
   */
  serialize(value: ScriptCanonicalValue): string {
    const out: string[] = [];
    write(out, value);
    return out.join('');
  },
} as const;

const HEX = '0123456789abcdef';

function writeString(out: string[], s: string): void {
  let result = '"';
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 0x22 && c !== 0x5c && c >= 0x20) continue;
    result += s.substring(from, i);
    result += c === 0x22 ? '\\"' : c === 0x5c ? '\\\\' : '\\u00' + HEX[c >> 4] + HEX[c & 15];
    from = i + 1;
  }
  out.push(result + s.substring(from) + '"');
}

// Canonical trees are bounded in depth by the parser's nesting and expression limits, so recursion here is shallow.
function write(out: string[], value: ScriptCanonicalValue): void {
  if (value === null) out.push('null');
  else if (typeof value === 'boolean') out.push(value ? 'true' : 'false');
  else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('Canonical values contain integers only.');
    out.push(String(value));
  } else if (typeof value === 'string') writeString(out, value);
  else if (Array.isArray(value)) {
    out.push('[');
    value.forEach((item, i) => {
      if (i > 0) out.push(',');
      write(out, item);
    });
    out.push(']');
  } else {
    out.push('{');
    const keys = Object.keys(value).sort();
    keys.forEach((key, i) => {
      if (i > 0) out.push(',');
      writeString(out, key);
      out.push(':');
      write(out, value[key]);
    });
    out.push('}');
  }
}
