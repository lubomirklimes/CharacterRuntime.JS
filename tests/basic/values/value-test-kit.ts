import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import {
  Builtins, ScriptRuntimeError, ScriptValue, ScriptValueContractViolation, type BuiltinFunction,
} from '../../../src/basic/values/index.js';
import { doubleToBits, singleToBits } from '../../../src/basic/values/exact-real.js';

/** Short constructors and assertions for value-system tests. */
export const B = (v: number): ScriptValue => ScriptValue.byte(v);
export const I = (v: number): ScriptValue => ScriptValue.integer(v);
export const L = (v: number): ScriptValue => ScriptValue.long(v);
/** A Single from a number that is rounded to binary32 first (like a C# float literal). */
export const S = (v: number): ScriptValue => ScriptValue.single(Math.fround(v))!;
export const D = (v: number): ScriptValue => ScriptValue.double(v)!;
export const Tx = (v: string): ScriptValue => ScriptValue.string(v);
export const Bool = (v: boolean): ScriptValue => ScriptValue.boolean(v);

/** Asserts that the action raises the script error `number`. */
export function error(number: number, action: () => unknown): void {
  let thrown: unknown;
  try {
    action();
  } catch (e) {
    thrown = e;
  }
  expect(thrown, `expected script error ${number}`).toBeInstanceOf(ScriptRuntimeError);
  expect((thrown as ScriptRuntimeError).number).toBe(number);
}

/** Asserts that the action violates the operand contract. */
export function violation(action: () => unknown): void {
  expect(action).toThrow(ScriptValueContractViolation);
}

/** Asserts type and bits (Single/Double bit patterns, so −0 differs from 0). */
export function same(expected: ScriptValue, actual: ScriptValue): void {
  expect(actual.equals(expected), `expected ${expected.toString()}, got ${actual.toString()}`).toBe(true);
}

export const bits = (d: number): bigint => doubleToBits(d);
export const singleBits = (f: number): number => singleToBits(f);

export function call(fn: BuiltinFunction, ...args: ScriptValue[]): ScriptValue {
  return Builtins.evaluate(fn, args);
}

/** A parsed file of the conformance vectors. */
export function vectorFile(name: string): any {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../../../conformance/vectors/${name}`, import.meta.url)), 'utf8'));
}
