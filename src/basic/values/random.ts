// Translated from CharacterRuntime.NET (MIT).

import { ScriptScalarType, ScriptValue } from './script-value.js';

const MASK64 = (1n << 64n) - 1n;

/** One SplitMix64 step (Runtime.md §3) on a 64-bit state: the new state and the output, both unsigned 64-bit. */
export function splitMix64(state: bigint): { state: bigint; value: bigint } {
  const next = (state + 0x9e3779b97f4a7c15n) & MASK64;
  let z = next;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return { state: next, value: z ^ (z >> 31n) };
}

/**
 * The instance's random generator (CharacterScript.md §11.5): xoshiro128** seeded through SplitMix64 exactly as Runtime.md §3. The
 * state words are unsigned 32-bit integers held in numbers; 64-bit (BigInt) arithmetic is used only while seeding.
 */
export class ScriptRandom {
  private s0 = 0;
  private s1 = 0;
  private s2 = 0;
  private s3 = 0;

  /** @param seed A signed 64-bit seed: a safe integer or a bigint (taken modulo 2^64). */
  constructor(seed: number | bigint) {
    this.reseed(seed);
  }

  /** The state words (s0, s1, s2, s3), unsigned. */
  get state(): readonly [number, number, number, number] {
    return [this.s0, this.s1, this.s2, this.s3];
  }

  /** `Randomize seed` / `Randomize` (with the instance seed): reseed. The seed's 64-bit two's complement is the SplitMix64 state. */
  reseed(seed: number | bigint): void {
    if (typeof seed === 'number' && !Number.isSafeInteger(seed)) throw new RangeError('The seed must be a safe integer or a bigint.');
    const a = splitMix64(BigInt.asUintN(64, BigInt(seed)));
    const b = splitMix64(a.state);
    this.s0 = Number(a.value & 0xffffffffn);
    this.s1 = Number(a.value >> 32n);
    this.s2 = Number(b.value & 0xffffffffn);
    this.s3 = Number(b.value >> 32n);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  /** Runtime.md §3 xoshiro128** step: the next unsigned 32-bit word. */
  nextUInt32(): number {
    const s1 = this.s1;
    const result = Math.imul(rotl(Math.imul(s1, 5), 7), 9) >>> 0;
    const t = s1 << 9;
    let s0 = this.s0, s2 = this.s2, s3 = this.s3, t1 = s1;
    s2 ^= s0;
    s3 ^= t1;
    t1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    this.s0 = s0 >>> 0;
    this.s1 = t1 >>> 0;
    this.s2 = s2 >>> 0;
    this.s3 = s3 >>> 0;
    return result;
  }

  /** `Rnd`: (u >> 8) ÷ 2^24 as a Single (exact: 24 bits times 2^−24). */
  nextSingle(): ScriptValue {
    return ScriptValue.unchecked(ScriptScalarType.single, (this.nextUInt32() >>> 8) / 16777216);
  }
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}
