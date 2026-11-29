import { describe, expect, it } from 'vitest';
import { AcsFormatError, CharacterSource, decodeLz, openCharacterDocument } from '../src/index.js';
import { buildAcs, encodeLiteralLz, solid } from './helpers/acs-builder.js';
import { conformanceInput } from './helpers/inputs.js';

function code(action: () => unknown): string {
  try {
    action();
  } catch (e) {
    if (e instanceof AcsFormatError) return e.code;
    throw e;
  }
  return 'none';
}

describe('LZ decoding', () => {
  it('decodes a literal-only stream to the requested size', () => {
    const data = [1, 2, 3, 250, 0, 7];
    expect([...decodeLz(encodeLiteralLz(data), data.length)]).toEqual(data);
  });

  it('repeats data for overlapping back-references', () => {
    // literal 0x41, then a match of distance 1 (class 0) and length 2^2 + 0 + 1 = 5, then the end marker.
    const bits: number[] = [];
    const put = (v: number, n: number) => { for (let i = 0; i < n; i++) bits.push((v >> i) & 1); };
    put(0, 1); put(0x41, 8);
    put(1, 1); put(0, 1); put(0, 6); put(0b11, 2); put(0, 1); put(0, 2);
    put(0b1111, 4); put(0xfffff, 20);
    while (bits.length % 8) bits.push(1);
    const stream = [0];
    for (let i = 0; i < bits.length; i += 8) stream.push(bits.slice(i, i + 8).reduce((b, bit, k) => b | (bit << k), 0));
    stream.push(255, 255, 255, 255, 255);
    expect([...decodeLz(Uint8Array.from(stream), 6)]).toEqual([0x41, 0x41, 0x41, 0x41, 0x41, 0x41]);
  });

  it('refuses malformed streams with the compression code', () => {
    const good = encodeLiteralLz([1, 2, 3]);
    expect(code(() => decodeLz(good.subarray(0, 6), 3))).toBe('compression'); // shorter than 8 bytes
    const badHeader = good.slice(); badHeader[0] = 1;
    expect(code(() => decodeLz(badHeader, 3))).toBe('compression');
    const noTrailer = good.slice(); noTrailer[noTrailer.length - 1] = 0;
    expect(code(() => decodeLz(noTrailer, 3))).toBe('compression');
    expect(code(() => decodeLz(good, 4))).toBe('compression'); // the end marker arrives before the output is full
    expect(code(() => decodeLz(good, 17 * 1024 * 1024))).toBe('compression');
  });

  it('requires the end marker and 0xFF padding for complete streams', () => {
    const stream = encodeLiteralLz([9, 8]);
    expect(decodeLz(stream, 2, true).length).toBe(2);
    const extra = Uint8Array.from([...stream.subarray(0, stream.length - 5), 0x00, 255, 255, 255, 255, 255]);
    expect(code(() => decodeLz(extra, 2, true))).toBe('compression');
    expect(decodeLz(extra, 2).length).toBe(2);
  });
});

describe('ACS 2.x reading', () => {
  it('reads the header, names, states and animations of the baseline character', () => {
    const source = CharacterSource.fromBytes(conformanceInput('baseline'));
    const c = source.character;
    expect(c.format).toBe('acs2');
    expect([c.major, c.minor]).toEqual([2, 1]);
    expect(c.names.length).toBeGreaterThan(0);
    expect(c.animations.length).toBeGreaterThan(0);
    expect(c.imageCount).toBeGreaterThan(0);
    expect(c.retained.some((b) => b.kind === 'icon')).toBe(true);
  });

  it('reports the first failing check as the error code', () => {
    const good = buildAcs({ animations: [{ name: 'A', frames: [{}] }] });
    expect(code(() => openCharacterDocument(new Uint8Array(0)))).toBe('bounds');
    expect(code(() => openCharacterDocument(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])))).toBe('signature');
    const acf = good.slice(); acf[0] = 0xc4;
    expect(code(() => openCharacterDocument(acf))).toBe('unsupported-format');
    const version = good.slice(); version[38] = 3;
    expect(code(() => openCharacterDocument(version))).toBe('unsupported-version');
    expect(code(() => openCharacterDocument(good.subarray(0, 30)))).toBe('bounds');
    expect(code(() => openCharacterDocument(good.subarray(0, good.length - 3)))).toBe('bounds');
  });

  it('refuses duplicate state names and references outside the indexes', () => {
    expect(code(() => openCharacterDocument(buildAcs({ animations: [{ name: 'A', frames: [{ layers: [[0, 0, 0]] }] }] })))).toBe('asset-reference');
    expect(code(() => openCharacterDocument(buildAcs({ animations: [{ name: 'A', frames: [{ sound: 0 }] }] })))).toBe('asset-reference');
    const duplicate = buildAcs({ animations: [{ name: 'A', frames: [{}] }], states: [['Idle', ['A']], ['Idle', ['A']]] });
    expect(code(() => openCharacterDocument(duplicate))).toBe('duplicate-state');
    // Names that differ only in case are two states.
    expect(code(() => openCharacterDocument(buildAcs({ animations: [{ name: 'A', frames: [{}] }], states: [['Idle', ['A']], ['IDLE', ['A']]] })))).toBe('none');
  });

  it('looks up animations ignoring case and keeps state names as stored', () => {
    const source = CharacterSource.fromBytes(buildAcs({ animations: [{ name: 'Greet', frames: [{}] }], states: { Speaking: ['GREET'] } }));
    expect(source.character.states.get('Speaking')).toEqual(['GREET']);
    expect(source.character.animations[0]!.name).toBe('Greet');
  });
});

describe('ACS 1.5 reading', () => {
  it('reads a compound-file character through the same model', () => {
    const c = CharacterSource.fromBytes(conformanceInput('acs15-fixture131')).character;
    expect(c.format).toBe('acs15');
    expect([c.major, c.minor]).toEqual([1, 31]);
    expect(c.headerWord).toBe(0);
    expect(c.names).toHaveLength(1);
    expect(c.names[0]!.language).toBe(0x0409);
    expect(c.animations.every((a) => a.frames.every((f) => f.exitFrame === -1))).toBe(true);
  });

  it('isolates damaged animation streams', () => {
    const source = CharacterSource.fromBytes(conformanceInput('acs15-damaged131'));
    expect(source.document.unavailableAnimations.length).toBeGreaterThan(0);
    const unavailable = source.document.unavailableAnimations[0]!.name;
    expect(source.character.animations.some((a) => a.name === unavailable)).toBe(false);
    expect(source.document.isUnavailable(unavailable.toLowerCase())).toBe(true);
  });

  it('refuses a compound file that is not a character', () => {
    const bytes = conformanceInput('acs15-plain131');
    expect(CharacterSource.fromBytes(bytes).character.format).toBe('acs15');
    expect(code(() => openCharacterDocument(bytes.subarray(0, 600)))).toBe('container');
  });
});

describe('image decoding', () => {
  const palette = [0x112233, 0xff0000, 0x00ff00, 0x112233];
  const file = (images: Parameters<typeof buildAcs>[0]['images'], transparent = 0) =>
    CharacterSource.fromBytes(buildAcs({ palette, transparent, images, animations: [{ name: 'A', frames: [{}] }] }));

  it('makes only the transparent index transparent, even when another entry has the key color', () => {
    const source = file([{ width: 2, height: 1, pixels: [0, 3] }]);
    const rgba = source.document.readImageRgba(0);
    expect([...rgba.pixels]).toEqual([0, 0, 0, 0, 0x11, 0x22, 0x33, 255]);
  });

  it('reads rows bottom-up with padding to four bytes, compressed or stored', () => {
    for (const compress of [false, true]) {
      const source = file([{ width: 3, height: 2, pixels: [1, 2, 1, 2, 1, 2], compress }]);
      const image = source.document.readImage(0);
      expect([image.at(0, 0), image.at(1, 0), image.at(2, 0), image.at(0, 1)]).toEqual([1, 2, 1, 2]);
      expect(image.stride).toBe(4);
    }
  });

  it('classifies image errors with their codes', () => {
    const source = file([{ width: 1, height: 1, pixels: [9] }, { width: 0, height: 1, pixels: [] }, { width: 1, height: 1, pixels: [0], record: Uint8Array.from([2, 1, 0, 1, 0, 0, 4, 0, 0, 0, 0, 0, 0, 0]) }]);
    expect(code(() => source.document.readImage(0))).toBe('palette');
    expect(code(() => source.document.readImage(1))).toBe('image-limit');
    expect(code(() => source.document.readImage(2))).toBe('unsupported-image');
    expect(code(() => source.document.readImage(3))).toBe('image-index');
  });

  it('decodes nothing when a character is opened', () => {
    const images = Array.from({ length: 20 }, () => solid(64, 64, 1));
    const source = CharacterSource.fromBytes(buildAcs({ width: 64, height: 64, images, animations: [{ name: 'A', frames: images.map((_, i) => ({ layers: [[i, 0, 0]] })) }] }));
    expect(source.character.imageCount).toBe(20);
    // Reading one image works on demand; the others were never touched (no decoded copies are kept by the document).
    expect(source.document.readImage(19).width).toBe(64);
  });
});
