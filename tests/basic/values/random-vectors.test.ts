import { describe, expect, it } from 'vitest';
import { ScriptRandom, ScriptScalarType, splitMix64 } from '../../../src/basic/values/index.js';
import { singleBits, vectorFile } from './value-test-kit.js';

// CharacterScript.md §11.5 / Runtime.md §3: xoshiro128** seeded by two SplitMix64 outputs, against vectors/RandomVectors.json.

/** Bounded sampling of Runtime.md §3 on top of the generator's words (the runtime's nextInt; used to cover the nextInt vectors). */
function nextInt(g: ScriptRandom, bound: number): number {
  const threshold = 0x100000000 % bound;
  for (;;) {
    const r = g.nextUInt32();
    if (r >= threshold) return r % bound;
  }
}

describe('random vectors', () => {
  const root = vectorFile('RandomVectors.json').random;

  it('SplitMix64 from zero', () => {
    let state = 0n;
    for (const expected of root.splitmix64FromZero as string[]) {
      const step = splitMix64(state);
      state = step.state;
      expect(step.value).toBe(BigInt(expected));
    }
  });

  it('every seed gives the vector state, words, Rnd values, percents and bounded integers', () => {
    let checked = 0;
    for (const v of root.seeds as { seed: string; state: number[]; nextUInt32: number[]; nextPercent: number[]; nextInt: [number, number][] }[]) {
      const seed = BigInt(v.seed);
      const g = new ScriptRandom(seed);
      expect(g.state, `seed ${v.seed}`).toEqual(v.state);
      checked++;
      for (const word of v.nextUInt32) { expect(g.nextUInt32()).toBe(word); checked++; }
      g.reseed(seed);
      for (const word of v.nextUInt32) {
        const rnd = g.nextSingle();
        expect(rnd.type).toBe(ScriptScalarType.single);
        expect(singleBits(rnd.singleValue!)).toBe(singleBits(Math.fround((word >>> 8) / 16777216)));
        expect(rnd.singleValue! >= 0 && rnd.singleValue! < 1).toBe(true);
        checked++;
      }
      g.reseed(seed);
      for (const p of v.nextPercent) { expect(nextInt(g, 100)).toBe(p); checked++; }
      g.reseed(seed);
      for (const [bound, value] of v.nextInt) { expect(nextInt(g, bound)).toBe(value); checked++; }
    }
    console.log(`random vectors: ${checked} checked`);
    expect(checked).toBeGreaterThan(200);
  });

  it('numeric seeds equal bigint seeds; Long seeds use the 64-bit two\'s complement', () => {
    expect(new ScriptRandom(-1).state).toEqual(new ScriptRandom(-1n).state);
    expect(new ScriptRandom(-1).state).toEqual(new ScriptRandom(0xffffffffffffffffn).state);
    expect(new ScriptRandom(7).state).toEqual(new ScriptRandom(7n).state);
    expect(() => new ScriptRandom(0.5)).toThrow(RangeError);
    expect(() => new ScriptRandom(2 ** 60)).toThrow(RangeError);
  });

  it('words stay unsigned 32-bit and Rnd has 24 significant bits', () => {
    const g = new ScriptRandom(123456789);
    for (let i = 0; i < 2000; i++) {
      const w = g.nextUInt32();
      expect(Number.isInteger(w) && w >= 0 && w <= 0xffffffff).toBe(true);
      for (const s of g.state) expect(s >= 0 && s <= 0xffffffff && Number.isInteger(s)).toBe(true);
      const r = g.nextSingle().singleValue!;
      expect(Number.isInteger(r * 16777216)).toBe(true);
    }
  });
});
