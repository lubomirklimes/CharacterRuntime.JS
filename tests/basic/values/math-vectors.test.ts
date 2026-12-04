import { describe, expect, it } from 'vitest';
import { Fdlibm, ScriptOperators } from '../../../src/basic/values/index.js';
import { bitsToDouble, doubleToBits } from '../../../src/basic/values/exact-real.js';
import { D, bits, call, error, same, vectorFile } from './value-test-kit.js';

// D-14 / V-2 for TypeScript: the fdlibm port reproduces vectors/MathVectors.json (made from the original fdlibm 5.3 C sources) bit for
// bit; every vector the built-in accepts gives the same bits through Builtins and ScriptOperators.power.

const functions = ['sin', 'cos', 'tan', 'atan', 'log', 'exp', 'pow'] as const;
const hex = (s: string): number => bitsToDouble(BigInt('0x' + s));
const port: Record<(typeof functions)[number], (x: number, y: number) => number> = {
  sin: (x) => Fdlibm.sin(x), cos: (x) => Fdlibm.cos(x), tan: (x) => Fdlibm.tan(x), atan: (x) => Fdlibm.atan(x),
  log: (x) => Fdlibm.log(x), exp: (x) => Fdlibm.exp(x), pow: (x, y) => Fdlibm.pow(x, y),
};
const builtinName = { sin: 'sin', cos: 'cos', tan: 'tan', atan: 'atn', log: 'log', exp: 'exp' } as const;

describe('math vectors', () => {
  const root = vectorFile('MathVectors.json');
  let total = 0;

  it.each(functions)('the port reproduces every %s vector bit for bit', (fn) => {
    const vectors: string[] = root.functions[fn];
    expect(vectors.length).toBeGreaterThan(300);
    const mismatches: string[] = [];
    for (const line of vectors) {
      const v = line.split(' ');
      const x = hex(v[0]!), y = fn === 'pow' ? hex(v[1]!) : 0;
      const r = port[fn](x, y);
      if (doubleToBits(r) !== BigInt('0x' + v[v.length - 1]!)) mismatches.push(`${line} got ${doubleToBits(r).toString(16)}`);
    }
    expect(mismatches.slice(0, 10)).toEqual([]);
    total += vectors.length;
    console.log(`math vectors ${fn}: ${vectors.length} compared, ${mismatches.length} mismatches`);
  });

  it('accepting built-ins and ^ give the vector bits; the rest are errors 5 or 6', () => {
    let checked = 0;
    for (const fn of functions) {
      for (const line of root.functions[fn] as string[]) {
        const v = line.split(' ');
        const x = hex(v[0]!), expected = hex(v[v.length - 1]!);
        if (!Number.isFinite(x) || (fn === 'pow' && !Number.isFinite(hex(v[1]!)))) continue;
        let got: number | undefined;
        let errorNumber = 0;
        try {
          got = fn === 'pow' ? ScriptOperators.power(D(x), D(hex(v[1]!))).doubleValue : call(builtinName[fn], D(x)).doubleValue;
        } catch (e) {
          errorNumber = (e as { number: number }).number;
        }
        if (got !== undefined) {
          expect(doubleToBits(got), line).toBe(doubleToBits(expected));
          checked++;
        } else {
          expect([5, 6], line).toContain(errorNumber);
        }
      }
    }
    expect(checked).toBeGreaterThan(4000);
  });

  it('the vectors name their pinned sources', () => {
    expect(root.format).toBe('characterscript-math-vectors/1');
    expect(root.sources['e_pow.c']).toBe('763b86baa63eb3518b43f7f3e44e5ed10992b62650f4a45c3a2ea6015e6d5122');
    expect(root.algorithm).toContain('fdlibm 5.3');
    const count = functions.reduce((n, f) => n + (root.functions[f] as string[]).length, 0);
    expect(count).toBe(5533);
  });

  it('built-ins use the port and map its results to errors', () => {
    expect(call('sin', D(1.0)).doubleValue).toBe(Fdlibm.sin(1.0));
    expect(bits(call('sin', D(1.0)).doubleValue!)).toBe(0x3feaed548f090ceen);
    expect(call('sin', D(500000.0)).doubleValue).toBe(Fdlibm.sin(500000.0));
    error(5, () => call('sin', D(500000.00000000006)));
    error(5, () => call('cos', D(-500001)));
    error(5, () => call('tan', D(1e300)));
    error(5, () => call('log', D(0.0)));
    error(5, () => call('log', D(-0.0)));
    error(5, () => call('log', D(-1)));
    error(5, () => call('sqr', D(-1e-300)));
    same(D(-0), call('sqr', D(-0.0)));
    expect(call('sqr', D(9)).doubleValue).toBe(3);
    const threshold = 7.09782712893383973096e+02;
    expect(bits(threshold)).toBe(0x40862e42fefa39efn);
    expect(call('exp', D(threshold)).doubleValue).toBe(1.7976931348622732e308);
    error(6, () => call('exp', D(bitsToDouble(bits(threshold) + 1n))));
    error(6, () => call('exp', D(Number.MAX_VALUE)));
    expect(call('exp', D(-746)).doubleValue).toBe(0);
    const e740 = call('exp', D(-740)).doubleValue!;
    expect(e740 > 0 && e740 < 2.2250738585072014e-308).toBe(true);
    expect(call('exp', D(0)).doubleValue).toBe(1);
    expect(call('atn', D(1e300)).doubleValue).toBe(Fdlibm.atan(1e300));
    same(D(-0), call('atn', D(-0.0)));
  });

  it('Tan never overflows at the closest approach to a multiple of pi/2', () => {
    const t = call('tan', D(45.553093477052)).doubleValue!;
    expect(Number.isFinite(t) && Math.abs(t) > 1e18).toBe(true);
  });

  it('large arguments outside the medium range are not part of the port', () => {
    expect(Number.isFinite(Fdlibm.sin(1647099.9999999998))).toBe(true);
    expect(Fdlibm.sin(1647100.0)).toBeNaN();
    expect(Fdlibm.cos(-1e300)).toBeNaN();
    expect(Fdlibm.tan(Number.MAX_VALUE)).toBeNaN();
    expect(Fdlibm.sin(Infinity)).toBeNaN();
    expect(Fdlibm.cos(NaN)).toBeNaN();
  });

  it('integral powers whose exact result is representable are exact (V-6)', () => {
    for (let a = -64; a <= 64; a++) {
      if (a === 0) continue;
      let exact = 1;
      for (let b = 0; b <= 60; b++) {
        if (!Number.isFinite(exact) || Math.abs(exact) >= 9007199254740992) break;
        expect(Fdlibm.pow(a, b), `${a}^${b}`).toBe(exact);
        exact *= a;
      }
    }
    let p = 1;
    for (let b = 0; b <= 22; b++) { expect(Fdlibm.pow(10, b)).toBe(p); p *= 10; }
    for (let t = -1074; t <= 1023; t++) expect(Fdlibm.pow(2, t)).toBe(2 ** t);
  });

  it('subnormal operands and results are kept (no flush to zero)', () => {
    expect(Fdlibm.log(5e-324)).toBe(Fdlibm.log(5e-324));
    expect(Fdlibm.log(5e-324)).toBeCloseTo(-744.44007192138126, 10);
    expect(Fdlibm.exp(-745)).toBe(5e-324);
    expect(Fdlibm.pow(2, -1074)).toBe(5e-324);
    expect(Fdlibm.pow(5e-324, 0.5)).toBe(Math.sqrt(5e-324));
    expect(Fdlibm.sin(5e-324)).toBe(5e-324);
    expect(Object.is(Fdlibm.sin(-0), -0)).toBe(true);
    expect(Object.is(Fdlibm.tan(-0), -0)).toBe(true);
  });
});
