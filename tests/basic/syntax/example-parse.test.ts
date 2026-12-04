import { describe, expect, it } from 'vitest';
import { parseScript } from '../../../src/basic/syntax/index.js';
import { example, exampleNames } from './support.js';

/** The 18 approved examples parse without diagnostics, reproduce their text exactly and have a stable canonical form. */
describe('approved examples (parse)', () => {
  it('has all eighteen examples', () => expect(exampleNames()).toHaveLength(18));

  for (const name of exampleNames()) {
    describe(name, () => {
      it('parses without diagnostics', () => {
        const result = parseScript(example(name));
        expect(result.diagnostics.map(String)).toEqual([]);
        expect(result.success).toBe(true);
      });

      it('round-trips its text', () => {
        const text = example(name);
        const tree = parseScript(text).tree!;
        expect(tree.toFullString()).toBe(text);
        expect(tree.root.tokens().map((t) => t.leadingTrivia.map((x) => x.text).join('') + t.text).join('')).toBe(text);
      });

      it('numbers statements in pre-order', () => {
        const tree = parseScript(example(name)).tree!;
        tree.statements.forEach((s, i) => expect(s.statementId).toBe(i));
        const starts = tree.statements.map((s) => s.span.start);
        expect([...starts].sort((a, b) => a - b)).toEqual(starts);
      });

      it('has a canonical form independent of line ends', () => {
        const text = example(name);
        const a = parseScript(text).tree!.toCanonicalJson();
        const b = parseScript(text.replace(/\n/g, '\r\n')).tree!.toCanonicalJson();
        expect(b).toBe(a);
        expect(a).not.toContain('"kind":"InvalidStatement"');
      });

      it('parses the same from UTF-8 bytes with a byte-order mark', () => {
        const text = example(name);
        const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
        expect(parseScript(bytes).tree!.toCanonicalJson()).toBe(parseScript(text).tree!.toCanonicalJson());
      });
    });
  }
});
