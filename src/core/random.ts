/**
 * The random source of the runtime (Runtime.md §3): branch selection draws {@link RandomSource.nextPercent}, state and idle selection
 * draw {@link RandomSource.nextInt}.
 */
export interface RandomSource {
  /** A sample in [0, 100). */
  nextPercent(): number;
  /** A uniformly distributed sample in [0, bound). */
  nextInt(bound: number): number;
}

const MASK64 = (1n << 64n) - 1n;

/** One SplitMix64 step on a 64-bit state; returns the new state and the output. */
export function splitMix64(state: bigint): { state: bigint; value: bigint } {
  const next = (state + 0x9e3779b97f4a7c15n) & MASK64;
  let z = next;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return { state: next, value: z ^ (z >> 31n) };
}

const rotl = (x: number, k: number) => ((x << k) | (x >>> (32 - k))) >>> 0;

/**
 * The specified CharacterRuntime generator, version 1: xoshiro128** on four 32-bit words, seeded by two SplitMix64 outputs. The seed's
 * 64-bit two's-complement value is the SplitMix64 state. 64-bit arithmetic (BigInt) is used only while seeding.
 */
export class AgentRandom implements RandomSource {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;

  /** @param seed An integer seed (a safe integer or a bigint in the signed 64-bit range). */
  constructor(seed: number | bigint = 0) {
    if (typeof seed === 'number' && !Number.isSafeInteger(seed)) throw new RangeError('The seed must be a safe integer.');
    let state = BigInt.asUintN(64, BigInt(seed));
    const a = splitMix64(state);
    state = a.state;
    const b = splitMix64(state);
    this.s0 = Number(a.value & 0xffffffffn);
    this.s1 = Number(a.value >> 32n);
    this.s2 = Number(b.value & 0xffffffffn);
    this.s3 = Number(b.value >> 32n);
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  /** The state words (s0, s1, s2, s3). */
  get state(): readonly [number, number, number, number] {
    return [this.s0, this.s1, this.s2, this.s3];
  }

  /** The next 32-bit output (an unsigned integer). */
  nextUint32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** A uniformly distributed integer in [0, bound) for 1 ≤ bound < 2^31: threshold = 2^32 mod bound; words below it are rejected. */
  nextInt(bound: number): number {
    if (!Number.isInteger(bound) || bound < 1 || bound > 0x7fffffff) throw new RangeError('The bound must be an integer in [1, 2^31).');
    const threshold = 0x100000000 % bound;
    for (;;) {
      const r = this.nextUint32();
      if (r >= threshold) return r % bound;
    }
  }

  nextPercent(): number {
    return this.nextInt(100);
  }
}

/**
 * A source that supplies percent samples from a list (tests): bounded integers up to 100 draw samples and reject those at or above
 * 100 − (100 mod bound). Throws when the samples run out.
 */
export class ScriptedRandom implements RandomSource {
  private next = 0;
  constructor(private readonly samples: readonly number[], private readonly onExhausted: () => Error = () => new Error('The scripted random source ran out of samples.')) {}
  /** Samples drawn so far. */
  get drawn(): number {
    return this.next;
  }
  nextPercent(): number {
    if (this.next >= this.samples.length) throw this.onExhausted();
    return this.samples[this.next++]!;
  }
  nextInt(bound: number): number {
    return percentNextInt(this, bound);
  }
}

/** Bounded sampling over percent samples (bounds 1–100): the documented rejection of the biased tail. */
export function percentNextInt(source: { nextPercent(): number }, bound: number): number {
  if (!Number.isInteger(bound) || bound < 1 || bound > 100) throw new RangeError('Percent-sample sources support bounds 1..100.');
  if (bound === 1) return 0;
  const limit = 100 - (100 % bound);
  let sample: number;
  do {
    sample = source.nextPercent();
    if (!(sample >= 0 && sample < 100)) throw new Error('nextPercent must return a value in [0, 100).');
  } while (sample >= limit);
  return sample % bound;
}
