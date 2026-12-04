// Random access to the bytes of an archive (CharacterPack.md §12): synchronous inputs (bytes in memory, or any host reader) and
// asynchronous ones (a browser Blob or File, read with `slice`). The archive readers are written once, as generators that yield the
// byte ranges they need; a synchronous or an asynchronous driver feeds them.

/** Synchronous random access to an archive. `read` returns exactly `length` bytes at `offset` (inside `length`); the caller never
 * modifies them, so an input may return views of its own memory. `close` releases the input. */
export interface PackInput {
  readonly length: number;
  read(offset: number, length: number): Uint8Array;
  close?(): void;
}

/** Asynchronous random access to an archive (for example a `Blob`): as {@link PackInput} with a promised read. */
export interface AsyncPackInput {
  readonly length: number;
  read(offset: number, length: number): Promise<Uint8Array>;
  close?(): void;
}

/** One byte range an archive reader needs. */
export interface ByteRange {
  readonly offset: number;
  readonly length: number;
}

/** A reader operation: it yields the byte ranges it needs and receives their bytes. */
export type Io<T> = Generator<ByteRange, T, Uint8Array>;

/** Requests `length` bytes at `offset`. */
export function* readBytes(offset: number, length: number): Io<Uint8Array> {
  if (length === 0) return new Uint8Array(0);
  return yield { offset, length };
}

function checked(range: ByteRange, bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== range.length)
    throw new Error(`The package input returned ${bytes?.length ?? 'no'} bytes for a read of ${range.length} bytes at ${range.offset}.`);
  return bytes;
}

/** Runs a reader operation on a synchronous input. Failures of the input itself propagate. */
export function runSync<T>(io: Io<T>, input: PackInput): T {
  let step = io.next();
  while (!step.done) step = io.next(checked(step.value, input.read(step.value.offset, step.value.length)));
  return step.value;
}

/** Runs a reader operation on an asynchronous input. */
export async function runAsync<T>(io: Io<T>, input: AsyncPackInput): Promise<T> {
  let step = io.next();
  while (!step.done) step = io.next(checked(step.value, await input.read(step.value.offset, step.value.length)));
  return step.value;
}

function view(bytes: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError('Expected an ArrayBuffer or a typed array.');
}

/** An input over bytes in memory. The bytes are not copied: the caller must not change them while the pack is open. */
export function packInputFromBytes(bytes: Uint8Array | ArrayBuffer | ArrayBufferView): PackInput {
  let data: Uint8Array | null = view(bytes);
  const length = data.length;
  return {
    length,
    read(offset: number, count: number): Uint8Array {
      if (data === null) throw new Error('The package input is closed.');
      if (!Number.isInteger(offset) || !Number.isInteger(count) || offset < 0 || count < 0 || offset + count > length)
        throw new RangeError(`A read of ${count} bytes at ${offset} lies outside the ${length}-byte input.`);
      return data.subarray(offset, offset + count);
    },
    close(): void {
      data = null;
    },
  };
}

/** An asynchronous input over a `Blob` or `File` (random access with `slice`; nothing else is read). */
export function packInputFromBlob(blob: Blob): AsyncPackInput {
  let source: Blob | null = blob;
  const length = blob.size;
  return {
    length,
    async read(offset: number, count: number): Promise<Uint8Array> {
      if (source === null) throw new Error('The package input is closed.');
      if (offset < 0 || count < 0 || offset + count > length) throw new RangeError(`A read of ${count} bytes at ${offset} lies outside the ${length}-byte input.`);
      return new Uint8Array(await source.slice(offset, offset + count).arrayBuffer());
    },
    close(): void {
      source = null;
    },
  };
}
