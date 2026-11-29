// Little-endian primitives over byte arrays. Every read is explicit about byte order, so nothing depends on the host's endianness.

/** @internal */
export function u16(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8);
}

/** @internal */
export function i16(bytes: Uint8Array, at: number): number {
  return (u16(bytes, at) << 16) >> 16;
}

/** @internal */
export function u32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;
}

/** @internal */
export function i32(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24);
}

/** @internal */
export function writeU16(bytes: Uint8Array, at: number, value: number): void {
  bytes[at] = value & 0xff;
  bytes[at + 1] = (value >>> 8) & 0xff;
}

/** @internal */
export function writeU32(bytes: Uint8Array, at: number, value: number): void {
  bytes[at] = value & 0xff;
  bytes[at + 1] = (value >>> 8) & 0xff;
  bytes[at + 2] = (value >>> 16) & 0xff;
  bytes[at + 3] = (value >>> 24) & 0xff;
}

/**
 * Decodes `units` UTF-16LE code units starting at `at`. Returns null when the text contains an unpaired surrogate (such text cannot be
 * represented losslessly and is refused by the readers).
 * @internal
 */
export function utf16(bytes: Uint8Array, at: number, units: number): string | null {
  const codes = new Array<number>(units);
  for (let i = 0; i < units; i++) codes[i] = bytes[at + 2 * i]! | (bytes[at + 2 * i + 1]! << 8);
  for (let i = 0; i < units; i++) {
    const c = codes[i]!;
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = i + 1 < units ? codes[i + 1]! : -1;
      if (n < 0xdc00 || n > 0xdfff) return null;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return null;
    }
  }
  let text = '';
  for (let i = 0; i < units; i += 8192) text += String.fromCharCode(...codes.slice(i, i + 8192));
  return text;
}

/** The standard text form of a GUID stored in Windows memory order (u32, u16, u16 little-endian, then 8 bytes). @internal */
export function guidText(bytes: Uint8Array, at: number): string {
  const hex = (value: number, digits: number) => value.toString(16).padStart(digits, '0');
  let tail = '';
  for (let i = 8; i < 16; i++) tail += hex(bytes[at + i]!, 2);
  return `${hex(u32(bytes, at), 8)}-${hex(u16(bytes, at + 4), 4)}-${hex(u16(bytes, at + 6), 4)}-${tail.slice(0, 4)}-${tail.slice(4)}`;
}

/** @internal */
export function equalBytes(a: Uint8Array, aStart: number, b: ArrayLike<number>): boolean {
  if (aStart + b.length > a.length) return false;
  for (let i = 0; i < b.length; i++) if (a[aStart + i] !== b[i]) return false;
  return true;
}

/** ASCII bytes of a four-character chunk identifier. @internal */
export function fourCC(text: string): number[] {
  return [text.charCodeAt(0), text.charCodeAt(1), text.charCodeAt(2), text.charCodeAt(3)];
}

/**
 * Upper-case mapping used for case-insensitive names (ACS.md §3: ordinal comparison with an invariant, per-code-unit upper-case
 * mapping). Code units whose upper-case form is longer than one unit map to themselves, so lengths never change.
 * @internal
 */
export function foldCase(text: string): string {
  let ascii = true;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) { ascii = false; break; }
  if (ascii) return text.toUpperCase();
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const code = c.charCodeAt(0);
    if (code >= 0xd800 && code <= 0xdfff) { result += c; continue; }
    const upper = c.toUpperCase();
    result += upper.length === 1 ? upper : c;
  }
  return result;
}

/** Case-insensitive equality of two names (see {@link foldCase}). @internal */
export function equalsIgnoreCase(a: string, b: string): boolean {
  return a.length === b.length && (a === b || foldCase(a) === foldCase(b));
}
