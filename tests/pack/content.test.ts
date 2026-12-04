// The content checks of CharacterPack.md §8 and the MP3 frame walk and duration estimate of §8.1.
import { describe, expect, it } from 'vitest';
import { checkContent, checkMp3, id3v2Length, isMp3DurationMismatch, walkMp3Frames } from '../../src/pack/content-checks.js';
import { concat, enc, JPEG, mp3, mp3Ms, PNG, TestPack, WAV } from './kit.js';

const MPEG1 = [0xff, 0xfb, 0x90, 0x00]; // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz: 417 bytes, 1,152 samples
const MPEG1_PADDED = [0xff, 0xfb, 0x92, 0x00]; // the same with the padding bit: 418 bytes
const MPEG1_48K = [0xff, 0xfb, 0x94, 0x00]; // 48 kHz: 384 bytes
const MPEG2 = [0xff, 0xf3, 0x90, 0x00]; // MPEG-2 Layer III, 80 kbit/s, 22.05 kHz: 261 bytes, 576 samples
const MPEG25 = [0xff, 0xe3, 0x90, 0x00]; // MPEG-2.5: not part of the profile
const LAYER2 = [0xff, 0xfd, 0x90, 0x00]; // MPEG-1 Layer II

const frame = (header: number[], length: number) => concat(header, new Uint8Array(length - 4));
const frames = (header: number[], length: number, count: number) => concat(...Array.from({ length: count }, () => frame(header, length)));
const id3v2 = (version: number, size: number, flags = 0) => concat([0x49, 0x44, 0x33, version, 0, flags, 0, 0, size >> 7, size & 0x7f], new Uint8Array(size));
const ID3V1 = concat(enc('TAG'), new Uint8Array(125));

describe('signatures and encodings', () => {
  it.each([
    ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], true], ['image/png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a], false],
    ['image/png', [0x88, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], false], ['image/png', [], false], ['image/jpeg', [0xff, 0xd8, 0xff], true],
    ['image/jpeg', [0xff, 0xd8, 0xfe, 0x00], false], ['image/jpeg', [0xff, 0xd8], false], ['text/plain', [], true], ['text/plain', [0xef, 0xbb, 0xbf, 0x41], true],
    ['text/plain', [0x41, 0xff], false], ['text/plain', [0xc0, 0x80], false], ['text/markdown', [0xed, 0xa0, 0x80], false],
    ['text/markdown', [0xf0, 0x9f, 0x98, 0x80], true], ['application/json', [0x7b, 0x7d], true], ['application/json', [0x7b], false],
    ['application/json', [0xef, 0xbb, 0xbf, 0x7b, 0x7d], false], ['application/json', [], false],
  ] as const)('checks %s %j', (type, bytes, valid) => expect(checkContent(type, Uint8Array.from(bytes)) === null).toBe(valid));

  it('requires WAVE data the portable decoder reads', () => {
    expect(checkContent('audio/wav', WAV)).toBeNull();
    expect(checkContent('audio/wav', new Uint8Array(0))).not.toBeNull();
    expect(checkContent('audio/wav', concat(enc('RIFF'), [0, 0, 0, 0], enc('WAVE')))).not.toBeNull();
    expect(checkContent('audio/wav', WAV.subarray(0, 30))).not.toBeNull();
    const unknownFormat = WAV.slice();
    unknownFormat[20] = 0x77;
    expect(checkContent('audio/wav', unknownFormat)).not.toBeNull();
  });

  it('treats other media types as misuse', () => expect(() => checkContent('image/gif', new Uint8Array(0))).toThrow(RangeError));
});

describe('the MP3 content check (§8)', () => {
  it('needs two matching frame headers', () => {
    expect(checkMp3(frames(MPEG1, 417, 2))).toBeNull();
    expect(checkMp3(concat(frame(MPEG1, 417), MPEG1))).toBeNull();
    expect(checkMp3(frames(MPEG2, 261, 2))).toBeNull();
    expect(checkMp3(concat(frame(MPEG1_PADDED, 418), frame(MPEG1, 417)))).toBeNull();
    expect(checkMp3(frame(MPEG1, 417))).not.toBeNull();
    expect(checkMp3(concat(frame(MPEG1, 417), MPEG1.slice(0, 3)))).not.toBeNull();
    expect(checkMp3(concat(frame(MPEG1, 417), frame(MPEG1_48K, 384)))).not.toBeNull();
    expect(checkMp3(concat(frame(MPEG1, 417), frame(MPEG2, 261)))).not.toBeNull();
    expect(checkMp3(concat([0], frames(MPEG1, 417, 2)))).not.toBeNull();
    expect(checkMp3(frames(MPEG25, 261, 3))).not.toBeNull();
    expect(checkMp3(frames(LAYER2, 417, 3))).not.toBeNull();
    expect(checkMp3(concat([0xff, 0xfb, 0xf0, 0x00], new Uint8Array(600)))).not.toBeNull();
    expect(checkMp3(concat([0xff, 0xfb, 0x00, 0x00], new Uint8Array(600)))).not.toBeNull();
    expect(checkMp3(concat([0xff, 0xfb, 0x9c, 0x00], new Uint8Array(600)))).not.toBeNull();
    expect(checkMp3(frames([0xff, 0xfb, 0x90, 0x02], 417, 3))).not.toBeNull();
    expect(checkMp3(frames([0xff, 0xfb, 0x90, 0x01], 417, 2))).toBeNull();
    expect(checkMp3(frames([0xff, 0xfb, 0x90, 0x03], 417, 2))).toBeNull();
    expect(checkMp3(new Uint8Array(0))).not.toBeNull();
    expect(checkMp3(enc('RIFF'))).not.toBeNull();
  });

  it('allows one ID3v2 tag at the start', () => {
    expect(checkMp3(concat(id3v2(3, 20), frames(MPEG1, 417, 2)))).toBeNull();
    expect(checkMp3(concat(id3v2(2, 0), frames(MPEG1, 417, 2)))).toBeNull();
    expect(checkMp3(concat(id3v2(4, 200), frames(MPEG1, 417, 2)))).toBeNull();
    expect(checkMp3(concat(id3v2(4, 20, 0x10), new Uint8Array(10), frames(MPEG1, 417, 2)))).toBeNull();
    expect(checkMp3(concat(id3v2(3, 20, 0x10), new Uint8Array(10), frames(MPEG1, 417, 2)))).not.toBeNull();
    expect(checkMp3(concat(id3v2(5, 20), frames(MPEG1, 417, 2)))).not.toBeNull();
    expect(checkMp3(concat(id3v2(1, 20), frames(MPEG1, 417, 2)))).not.toBeNull();
    const unsynchsafe = concat(id3v2(3, 20), frames(MPEG1, 417, 2));
    unsynchsafe[9] = 0x80;
    expect(checkMp3(unsynchsafe)).not.toBeNull();
    expect(checkMp3(concat(enc('ID3'), [3, 0, 0, 0, 0, 0x7f, 0x7f]))).not.toBeNull();
    expect(id3v2Length(concat(enc('ID3'), [3, 0, 0, 0, 0, 1, 0]))).toBe(-1);
    expect(id3v2Length(frames(MPEG1, 417, 1))).toBe(0);
    expect(checkMp3(concat(id3v2(3, 20), id3v2(3, 20), frames(MPEG1, 417, 2)))).not.toBeNull();
  });
});

describe('the frame walk and the estimate (§8.1)', () => {
  it('counts frames exactly', () => {
    const walk = walkMp3Frames(frames(MPEG1, 417, 100));
    expect(walk).toEqual({ frames: 100, samplesPerFrame: 1152, sampleRate: 44100, estimateMs: Math.floor((100 * 1152 * 1000) / 44100) });
    expect(typeof walk !== 'string' && walk.estimateMs).toBe(mp3Ms(100));
    expect(walkMp3Frames(frames(MPEG2, 261, 50))).toEqual({ frames: 50, samplesPerFrame: 576, sampleRate: 22050, estimateMs: 1306 });
    expect(walkMp3Frames(concat(frame(MPEG1, 417), frame(MPEG1_PADDED, 418), frame(MPEG1, 417)))).toMatchObject({ frames: 3 });
    // Bit rates may change between frames (VBR); version and sample rate may not.
    expect(walkMp3Frames(concat(frame(MPEG1, 417), frame([0xff, 0xfb, 0x50, 0x00], 208), frame(MPEG1, 417)))).toMatchObject({ frames: 3 });
  });

  it('skips tags at both ends', () => {
    expect(walkMp3Frames(concat(id3v2(3, 30), frames(MPEG1, 417, 10), ID3V1))).toMatchObject({ frames: 10 });
    expect(walkMp3Frames(mp3(20, { id3v2: true, id3v1: true }))).toMatchObject({ frames: 20 });
  });

  it('refuses anything that is not a frame', () => {
    for (const data of [
      concat(frames(MPEG1, 417, 5), [0]), concat(frames(MPEG1, 417, 5), MPEG1), concat(frames(MPEG1, 417, 5), frame(MPEG1, 417).subarray(0, 400)),
      concat(frames(MPEG1, 417, 3), frame(MPEG1_48K, 384), frames(MPEG1, 417, 2)), concat(frames(MPEG1, 417, 3), frame(MPEG2, 261)),
      concat(frames(MPEG1, 417, 3), new Uint8Array(417), frame(MPEG1, 417)), concat(frames(MPEG1, 417, 3), ID3V1, [0]),
      concat(frames(MPEG1, 417, 3), enc('TAG'), new Uint8Array(100)), frame(MPEG1, 417),
    ]) expect(typeof walkMp3Frames(data)).toBe('string');
  });

  it.each([
    [1000, 1000, false], [1000, 1500, false], [1000, 1501, true], [1000, 500, false], [1000, 499, true], [20_000, 21_000, false], [20_000, 21_001, true],
    [20_000, 18_999, true], [600_000, 630_000, false], [600_000, 630_001, true], [1, 501, false], [1, 502, true], [10_019, 10_519, false],
    [10_019, 10_520, true],
  ])('tolerates max(500 ms, 5 %%): declared %i, estimate %i', (declared, estimate, mismatch) => {
    expect(isMp3DurationMismatch(estimate, declared)).toBe(mismatch);
  });
});

describe('through the package', () => {
  it('checks every media type on read', () => {
    const p = TestPack.minimal();
    p.resource('png', 'image/png', JPEG);
    p.resource('jpg', 'image/jpeg', PNG);
    p.resource('wav', 'audio/wav', PNG);
    p.resource('mp3', 'audio/mpeg', WAV, { durationMs: 100 });
    p.resource('txt', 'text/plain', Uint8Array.from([0xff]));
    p.resource('md', 'text/markdown', Uint8Array.from([0xc3]));
    p.resource('json', 'application/json', enc('{'));
    const pack = p.openValid();
    for (const r of pack.resources) {
      const e = pack.readResource(r.id).error;
      expect([e?.code, e?.path]).toEqual(['content-type-mismatch', r.path]);
    }
    expect(pack.validate('content').diagnostics.filter((d) => d.code === 'content-type-mismatch')).toHaveLength(7);
  });

  it('checks the frame walk and the duration at the deep level', () => {
    const p = TestPack.minimal();
    p.resource('ok', 'audio/mpeg', mp3(40), { durationMs: mp3Ms(40) });
    p.resource('long', 'audio/mpeg', mp3(40), { durationMs: mp3Ms(40) + 501 });
    p.resource('torn', 'audio/mpeg', concat(mp3(40), [1, 2, 3]), { durationMs: mp3Ms(40) });
    const pack = p.openValid();
    for (const r of pack.resources) expect(pack.readResource(r.id).succeeded).toBe(true);
    expect(pack.validate('content').result).toBe('valid');
    const deep = pack.validate('deep');
    expect(deep.result).toBe('invalid');
    expect(deep.diagnostics.map((d) => `${d.code} ${d.path} ${d.severity}`)).toEqual(['audio-duration-mismatch res/long.mp3 warning', 'content-type-mismatch res/torn.mp3 error']);
    expect(deep.diagnostics[0]!.message).toContain(`${mp3Ms(40)} ms`);
  });

  it('leaves a package with only a duration mismatch valid', () => {
    const p = TestPack.minimal();
    p.resource('long', 'audio/mpeg', mp3(10), { durationMs: 600_000 });
    const deep = p.openValid().validate('deep');
    expect(deep.result).toBe('valid');
    expect(deep.diagnostics.map((d) => d.severity)).toEqual(['warning']);
  });

  it('keeps the bytes of text resources', () => {
    const bom = concat([0xef, 0xbb, 0xbf], enc('ahoj'));
    const p = TestPack.minimal();
    p.resource('t', 'text/plain', bom);
    expect(p.openValid().readResource('t').bytes).toEqual(bom);
  });
});
