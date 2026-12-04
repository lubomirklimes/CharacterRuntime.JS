// Shared helpers of the adversarial CharacterPack tests: the public API only, every archive opened synchronously and asynchronously.
import { expect } from 'vitest';
import { CharacterPack, type PackLimits, type PackOpenResult } from '../../src/pack/index.js';
import { conformanceInput } from '../helpers/inputs.js';
import { forgePack, utf8, type PackFile, type PackSpec } from './zip-forge.js';

export const ACS = conformanceInput('baseline');

export const character = (over: Partial<PackFile> = {}): PackFile =>
  ({ kind: 'character', id: 'robot', path: 'characters/robot.acs', data: ACS, ...over });
export const text = (over: Partial<PackFile> = {}): PackFile =>
  ({ kind: 'resource', id: 'readme', type: 'text/plain', path: 'docs/readme.txt', data: utf8('Hello, packages.\n'), ...over });
export const script = (over: Partial<PackFile> = {}): PackFile =>
  ({ kind: 'script', id: 'main', path: 'scripts/main.charscript', data: utf8('Version 1.0\nPublic Sub Main()\nEnd Sub\n'), ...over });

/** A valid package: a character and a text resource. */
export const basic = (over: Partial<PackSpec> = {}): PackSpec => ({ files: [character(), text()], ...over });

export interface Outcome {
  code: string | null;
  path: string | null;
}

function outcome(r: PackOpenResult): Outcome {
  r.pack?.close();
  return { code: r.error?.code ?? null, path: r.error?.path ?? null };
}

/** Opens bytes with the synchronous and the asynchronous API; both must report the same first error. */
export async function open(bytes: Uint8Array, limits: Partial<PackLimits> = {}): Promise<Outcome> {
  const sync = outcome(CharacterPack.open(bytes, { limits }));
  const asyncResult = outcome(await CharacterPack.openAsync(
    { length: bytes.length, read: async (offset: number, length: number) => bytes.slice(offset, offset + length) }, { limits }));
  expect(asyncResult).toEqual(sync);
  return sync;
}

export async function code(bytes: Uint8Array, limits: Partial<PackLimits> = {}): Promise<string | null> {
  return (await open(bytes, limits)).code;
}

export const packCode = (spec: PackSpec, limits: Partial<PackLimits> = {}) => code(forgePack(spec).bytes, limits);
