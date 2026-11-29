import { openCharacterDocument, type CharacterDocument } from '../acs/document.js';
import { InvalidArgumentError } from '../acs/errors.js';
import { MAX_FILE_BYTES } from '../acs/acs2-reader.js';
import { AcsFormatError } from '../acs/errors.js';
import type { Character } from '../acs/model.js';

/** Inputs a character can be loaded from. A string is a URL (fetched with `fetch`). */
export type CharacterInput = string | URL | Blob | ArrayBuffer | ArrayBufferView;

/**
 * An opened, immutable character file (ACS 2.x or ACS 1.5). Several agents may play the same source: its bytes and parsed model exist
 * once. Images and sounds are decoded on demand by the resources of each agent.
 */
export class CharacterSource {
  private constructor(readonly document: CharacterDocument, readonly name: string) {}

  /** The read-only character model. */
  get character(): Character {
    return this.document.character;
  }

  /** Opens a character from bytes (the array is kept, not copied). Throws {@link AcsFormatError} for an unreadable file. */
  static fromBytes(bytes: ArrayBuffer | ArrayBufferView, name = 'character'): CharacterSource {
    const view = bytes instanceof Uint8Array ? bytes
      : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
      : null;
    if (!view) throw new InvalidArgumentError('Expected an ArrayBuffer or a typed array.');
    return new CharacterSource(openCharacterDocument(view), name);
  }

  /** Loads a character from a URL (with `fetch`), a `Blob`/`File`, an `ArrayBuffer` or a typed array. */
  static async load(input: CharacterInput, options: { signal?: AbortSignal } = {}): Promise<CharacterSource> {
    if (typeof input === 'string' || input instanceof URL) {
      const response = await fetch(input, { signal: options.signal ?? null });
      if (!response.ok) throw new InvalidArgumentError(`Loading ${String(input)} failed: HTTP ${response.status}.`);
      const length = Number(response.headers.get('content-length') ?? 0);
      if (length > MAX_FILE_BYTES) throw new AcsFormatError('limit', 'File exceeds 256 MiB policy.');
      return CharacterSource.fromBytes(await response.arrayBuffer(), nameOf(String(input)));
    }
    if (typeof Blob !== 'undefined' && input instanceof Blob) {
      if (input.size > MAX_FILE_BYTES) throw new AcsFormatError('limit', 'File exceeds 256 MiB policy.');
      const name = 'name' in input && typeof input.name === 'string' ? input.name : 'character';
      return CharacterSource.fromBytes(await input.arrayBuffer(), name);
    }
    return CharacterSource.fromBytes(input as ArrayBuffer | ArrayBufferView);
  }
}

function nameOf(url: string): string {
  const path = url.split(/[?#]/)[0] ?? url;
  const last = path.split('/').pop() ?? path;
  return decodeURIComponent(last) || 'character';
}
