// Builds small synthetic ACS 2.1 files for tests (ACS.md §2–§7). Images are stored uncompressed unless `compress` is set, in which case
// a literal-only LZ stream is written.

export interface ImageSpec {
  readonly width: number;
  readonly height: number;
  /** Palette indices, top-down, left to right (width × height). */
  readonly pixels: readonly number[];
  readonly compress?: boolean;
  /** Raw record override (for malformed-record tests). */
  readonly record?: Uint8Array;
}

export interface FrameSpec {
  readonly ms?: number;
  readonly layers?: readonly (readonly [number, number, number])[];
  readonly sound?: number;
  readonly exit?: number;
  readonly branches?: readonly (readonly [number, number])[];
  /** [shape, replace, image, x, y] */
  readonly mouths?: readonly (readonly [number, number, number, number, number])[];
}

export interface AnimationSpec {
  readonly name: string;
  readonly returnType?: number;
  readonly returnName?: string;
  readonly frames: readonly FrameSpec[];
}

export interface CharacterSpec {
  readonly width?: number;
  readonly height?: number;
  readonly transparent?: number;
  readonly style?: number;
  readonly palette?: readonly number[];
  readonly name?: string;
  readonly images?: readonly ImageSpec[];
  readonly sounds?: readonly Uint8Array[];
  readonly animations: readonly AnimationSpec[];
  /** States in file order (an array allows duplicate names for malformed-input tests). */
  readonly states?: Readonly<Record<string, readonly string[]>> | readonly (readonly [string, readonly string[]])[];
}

class Writer {
  bytes: number[] = [];
  get length(): number {
    return this.bytes.length;
  }
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16((v >>> 16) & 0xffff);
  }
  raw(values: ArrayLike<number>): this {
    for (let i = 0; i < values.length; i++) this.bytes.push(values[i]! & 0xff);
    return this;
  }
  str(s: string): this {
    this.u32(s.length);
    if (s.length === 0) return this;
    for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i));
    return this.u16(0);
  }
  patchU32(at: number, v: number): void {
    this.bytes[at] = v & 0xff;
    this.bytes[at + 1] = (v >>> 8) & 0xff;
    this.bytes[at + 2] = (v >>> 16) & 0xff;
    this.bytes[at + 3] = (v >>> 24) & 0xff;
  }
}

/** A literal-only LZ stream of `data` with end marker, 1-padding and five 0xFF bytes (ACS.md §13). */
export function encodeLiteralLz(data: ArrayLike<number>): Uint8Array {
  const bits: number[] = [];
  const put = (value: number, count: number) => { for (let i = 0; i < count; i++) bits.push((value >> i) & 1); };
  for (let i = 0; i < data.length; i++) { put(0, 1); put(data[i]!, 8); }
  put(0b1111, 4);
  put(0xfffff, 20);
  while (bits.length % 8 !== 0) bits.push(1);
  const out = [0];
  for (let i = 0; i < bits.length; i += 8) { let b = 0; for (let k = 0; k < 8; k++) b |= bits[i + k]! << k; out.push(b); }
  out.push(0xff, 0xff, 0xff, 0xff, 0xff);
  return Uint8Array.from(out);
}

function imageRecord(image: ImageSpec): Uint8Array {
  if (image.record) return image.record;
  const stride = (image.width + 3) & ~3;
  const padded = new Uint8Array(stride * image.height);
  for (let y = 0; y < image.height; y++)
    for (let x = 0; x < image.width; x++) padded[(image.height - 1 - y) * stride + x] = image.pixels[y * image.width + x]!;
  const payload = image.compress ? encodeLiteralLz(padded) : padded;
  const w = new Writer().u8(1).u16(image.width).u16(image.height).u8(image.compress ? 1 : 0).u32(payload.length).raw(payload);
  return Uint8Array.from(w.bytes);
}

/** A complete ACS 2.1 file. */
export function buildAcs(spec: CharacterSpec): Uint8Array {
  const width = spec.width ?? 4, height = spec.height ?? 4;
  const palette = spec.palette ?? [0x000000, 0xff0000, 0x00ff00, 0x0000ff, 0xffffff];
  const w = new Writer();
  w.u32(0xabcdabc3);
  for (let i = 0; i < 8; i++) w.u32(0); // directory, patched below
  const loc: [number, number][] = [];

  const headerAt = w.length;
  w.u16(1).u16(2);
  const namesLocAt = w.length;
  w.u32(0).u32(0);
  w.raw(new Array(16).fill(0x11));
  w.u16(width).u16(height).u8(spec.transparent ?? 0).u32(spec.style ?? 0x110).u32(2);
  w.u32(palette.length);
  for (const c of palette) w.u32(c);
  w.u8(0); // no icon
  const states = Array.isArray(spec.states) ? spec.states : Object.entries(spec.states ?? {});
  w.u16(states.length);
  for (const [name, members] of states) {
    w.str(name).u16(members.length);
    for (const m of members) w.str(m);
  }
  const namesAt = w.length;
  w.u16(1).u16(0x0409).str(spec.name ?? 'Test').str('A synthetic character').str('');
  loc[0] = [headerAt, w.length - headerAt];
  w.patchU32(namesLocAt, namesAt);
  w.patchU32(namesLocAt + 4, w.length - namesAt);

  const images = (spec.images ?? []).map(imageRecord);
  const imageAt: number[] = [];
  for (const r of images) { imageAt.push(w.length); w.raw(r); }
  const soundAt: number[] = [];
  for (const s of spec.sounds ?? []) { soundAt.push(w.length); w.raw(s); }
  const animAt: [number, number][] = [];
  for (const a of spec.animations) {
    const start = w.length;
    w.str(a.name).u8(a.returnType ?? 2).str(a.returnName ?? '').u16(a.frames.length);
    for (const f of a.frames) {
      const layers = f.layers ?? [];
      w.u16(layers.length);
      for (const [image, x, y] of layers) w.u32(image).u16(x & 0xffff).u16(y & 0xffff);
      w.u16((f.sound ?? -1) & 0xffff).u16(Math.round((f.ms ?? 100) / 10)).u16((f.exit ?? -1) & 0xffff);
      const branches = f.branches ?? [];
      w.u8(branches.length);
      for (const [target, percent] of branches) w.u32(((percent & 0xffff) << 16 | (target & 0xffff)) >>> 0);
      const mouths = f.mouths ?? [];
      w.u8(mouths.length);
      for (const [shape, replace, image, x, y] of mouths) w.u8(shape).u8(replace).u32(image).u16(x & 0xffff).u16(y & 0xffff).u16(0).u16(0);
    }
    animAt.push([start, w.length - start]);
  }
  const animIndexAt = w.length;
  w.u32(spec.animations.length);
  spec.animations.forEach((a, i) => w.str(a.name).u32(animAt[i]![0]).u32(animAt[i]![1]));
  loc[1] = [animIndexAt, w.length - animIndexAt];
  const imageIndexAt = w.length;
  w.u32(images.length);
  images.forEach((r, i) => w.u32(imageAt[i]!).u32(r.length).u32(0));
  loc[2] = [imageIndexAt, w.length - imageIndexAt];
  const soundIndexAt = w.length;
  w.u32(soundAt.length);
  (spec.sounds ?? []).forEach((s, i) => w.u32(soundAt[i]!).u32(s.length).u32(0));
  loc[3] = [soundIndexAt, w.length - soundIndexAt];
  for (let i = 0; i < 4; i++) {
    w.patchU32(4 + i * 8, loc[i]![0]);
    w.patchU32(8 + i * 8, loc[i]![1]);
  }
  return Uint8Array.from(w.bytes);
}

/** A RIFF/WAVE file with a `fmt ` chunk and a `data` chunk. */
export function wave(format: { tag: number; channels: number; rate: number; bits: number; align?: number; byteRate?: number; extra?: number[] }, data: ArrayLike<number>): Uint8Array {
  const align = format.align ?? (format.channels * format.bits) / 8;
  const byteRate = format.byteRate ?? format.rate * align;
  const fmt = new Writer().u16(format.tag).u16(format.channels).u32(format.rate).u32(byteRate).u16(align).u16(format.bits);
  if (format.extra) fmt.u16(format.extra.length).raw(format.extra);
  const body = new Writer().raw([0x57, 0x41, 0x56, 0x45]).raw([0x66, 0x6d, 0x74, 0x20]).u32(fmt.length).raw(fmt.bytes);
  if (fmt.length % 2 === 1) body.u8(0);
  body.raw([0x64, 0x61, 0x74, 0x61]).u32(data.length).raw(data);
  if (data.length % 2 === 1) body.u8(0);
  return Uint8Array.from(new Writer().raw([0x52, 0x49, 0x46, 0x46]).u32(body.length).raw(body.bytes).bytes);
}

/** 16-bit PCM mono sound of `ms` milliseconds at 8 kHz (a sawtooth). */
export function pcm16Sound(ms: number): Uint8Array {
  const n = ms * 8, data: number[] = [];
  for (let i = 0; i < n; i++) { const v = ((i % 40) - 20) * 800; data.push(v & 0xff, (v >> 8) & 0xff); }
  return wave({ tag: 1, channels: 1, rate: 8000, bits: 16 }, data);
}

/** A solid image of one palette index. */
export function solid(width: number, height: number, index: number): ImageSpec {
  return { width, height, pixels: new Array(width * height).fill(index) };
}
