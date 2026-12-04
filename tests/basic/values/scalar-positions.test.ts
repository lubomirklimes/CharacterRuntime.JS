import { describe, expect, it } from 'vitest';
import { Builtins, ScalarText, ScriptOperators, ScriptValue } from '../../../src/basic/values/index.js';

// Scalar positions with and without the cached scalar length, comparison across the native chunks, and the cached length of values.

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

const PIECES = ['a', 'Z', 'é', '', '￿', '\u{1F600}', '\u{10000}', '\u{10FFFF}'];

function randomText(next: () => number, n: number, pieces: readonly string[] = PIECES): string {
  let s = '';
  for (let i = 0; i < n; i++) s += pieces[Math.floor(next() * pieces.length)];
  return s;
}

/** Reference: the UTF-16 offset of scalar `k` by materializing the scalars. */
function referenceOffset(s: string, k: number): number {
  return [...s].slice(0, Math.max(0, k)).join('').length;
}

function referenceCompare(a: string, b: string): number {
  const x = [...a].map((c) => c.codePointAt(0)!), y = [...b].map((c) => c.codePointAt(0)!);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  return x.length === y.length ? 0 : x.length < y.length ? -1 : 1;
}

const str = (s: string) => ScriptValue.string(s);
const lng = (n: number) => ScriptValue.long(n);

describe('ScalarPositionTests', () => {
  it('offsetAndScalarIndex_WithKnownLength_MatchTheWalk', () => {
    const next = rng(7);
    const texts = [
      '', 'abc', '\u{1F600}'.repeat(9), 'x'.repeat(40) + '\u{1F600}'.repeat(40), '\u{1F600}'.repeat(33) + 'y'.repeat(17),
      ...Array.from({ length: 30 }, () => randomText(next, 1 + Math.floor(next() * 60))),
      ...Array.from({ length: 10 }, () => randomText(next, 40, ['a', '\u{1F600}'])),
    ];
    for (const s of texts) {
      const total = [...s].length;
      expect(ScalarText.length(s)).toBe(total);
      expect(str(s).stringLength).toBe(total);
      for (let k = -1; k <= total + 1; k++) {
        const o = referenceOffset(s, k);
        expect(ScalarText.offset(s, k), `${JSON.stringify(s)} ${k}`).toBe(o);
        expect(ScalarText.offset(s, k, total), `${JSON.stringify(s)} ${k}`).toBe(o);
        if (k >= 0 && k < total) {
          expect(ScalarText.scalarIndex(s, o)).toBe(k);
          expect(ScalarText.scalarIndex(s, o, total)).toBe(k);
        }
        for (const count of [0, 1, 2, 5, total]) {
          const expected = [...s].slice(Math.max(0, k), Math.max(0, k) + count).join('');
          expect(ScalarText.substring(s, k, count)).toBe(count <= 0 ? '' : expected);
          expect(ScalarText.substring(s, k, count, total)).toBe(count <= 0 ? '' : expected);
        }
      }
    }
  });

  it('compare_DifferencesAroundNativeChunks_MatchScalarOrder', () => {
    const next = rng(11);
    for (const n of [1000, 1023, 1024, 1025, 2048, 3000, 5000]) {
      const base = randomText(next, n);
      const units = base.length;
      for (const at of [0, 1, 1022, 1023, 1024, 1025, 2047, 2048, units - 2, units - 1]) {
        if (at < 0 || at >= units) continue;
        // a different scalar at the scalar boundary at or before code unit `at`
        const cut = (base.charCodeAt(at) & 0xfc00) === 0xdc00 ? at - 1 : at;
        for (const replacement of ['\u0000', '', '￿', '\u{1F601}', '\u{10FFFF}']) {
          const other = base.slice(0, cut) + replacement + base.slice(cut);
          expect(ScalarText.compare(base, other)).toBe(referenceCompare(base, other));
          expect(ScalarText.compare(other, base)).toBe(referenceCompare(other, base));
        }
      }
      expect(ScalarText.compare(base, base.slice(0, base.length - 2) + 'z')).toBe(referenceCompare(base, base.slice(0, base.length - 2) + 'z'));
      expect(ScalarText.compare(base, base + 'a')).toBe(-1);
      expect(ScalarText.compare(base + 'a', base)).toBe(1);
      expect(ScalarText.compare(base, [...base].join(''))).toBe(0);
    }
  });

  it('builtins_OnMixedStrings_MatchReference', () => {
    const s = 'x'.repeat(1500) + '\u{1F600}'.repeat(1500) + 'y' + 'é'.repeat(10);
    const scalars = [...s];
    const total = scalars.length;
    const v = str(s);
    const call = (fn: Parameters<typeof Builtins.evaluate>[0], ...args: ScriptValue[]) => Builtins.evaluate(fn, args);
    expect(call('len', v).longValue).toBe(total);
    for (const k of [0, 1, 1499, 1500, 1501, 2999, 3000, 3001, total - 1, total, total + 5]) {
      const left = call('left', v, lng(k));
      expect(left.stringValue).toBe(scalars.slice(0, k).join(''));
      expect(left.stringLength).toBe([...left.stringValue!].length);
      const right = call('right', v, lng(k));
      expect(right.stringValue).toBe(k === 0 ? '' : scalars.slice(-k).join(''));
      expect(right.stringLength).toBe([...right.stringValue!].length);
      if (k >= 1) {
        const mid = call('mid', v, lng(k), lng(3));
        expect(mid.stringValue).toBe(scalars.slice(k - 1, k + 2).join(''));
        expect(mid.stringLength).toBe([...mid.stringValue!].length);
        const tail = call('mid', v, lng(k));
        expect(tail.stringValue).toBe(scalars.slice(k - 1).join(''));
        expect(tail.stringLength).toBe([...tail.stringValue!].length);
        const replaced = call('replace', v, str('\u{1F600}'), str('ab'), lng(k), lng(-1));
        expect(replaced.stringValue).toBe(scalars.slice(k - 1).join('').replaceAll('\u{1F600}', 'ab'));
        expect(replaced.stringLength).toBe([...replaced.stringValue!].length);
      }
    }
    expect(call('inStr', lng(1), v, str('y')).longValue).toBe(3001);
    expect(call('inStr', lng(1600), v, str('\u{1F600}')).longValue).toBe(1600);
    expect(call('inStr', lng(1), v, str('é')).longValue).toBe(3002);
    expect(call('inStrRev', v, str('\u{1F600}'), lng(-1)).longValue).toBe(3000);
    expect(call('inStrRev', v, str('x'), lng(2000)).longValue).toBe(1500);
    expect(call('inStrRev', v, str('\u{1F600}'), lng(2000)).longValue).toBe(2000);
  });

  it('concatenation_SumsTheCachedLengths', () => {
    const a = str('\u{1F600}'.repeat(3) + 'a'), b = str('bc\u{10FFFF}');
    const joined = ScriptOperators.concatenate(a, b);
    expect(joined.stringValue).toBe('\u{1F600}'.repeat(3) + 'abc\u{10FFFF}');
    expect(joined.stringLength).toBe(7);
    expect(ScriptOperators.concatenate(joined, joined).stringLength).toBe(14);
    expect(ScriptValue.string('').stringLength).toBe(0);
    expect(ScriptValue.long(1).stringLength).toBeUndefined();
  });
});
