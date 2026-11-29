import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../conformance/', import.meta.url));

/** The bytes of a synthetic character input of the shared conformance suite. */
export function conformanceInput(name: string): Uint8Array {
  const text = readFileSync(`${root}inputs/${name}.b64`, 'ascii').replace(/\s+/g, '');
  return new Uint8Array(Buffer.from(text, 'base64'));
}

/** The path of a file of the shared conformance suite. */
export function conformancePath(path: string): string {
  return root + path;
}
