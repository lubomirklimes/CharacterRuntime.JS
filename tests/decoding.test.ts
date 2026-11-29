import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  AgentRandom, CharacterResources, CharacterSource, ScriptedRandom, WaveAudio, aLawToPcm, checkMouth, floatToPcm, mouthRefusal, muLawToPcm,
  splitMix64, type CharacterRuntimeError,
} from '../src/index.js';
import { buildAcs, solid, wave } from './helpers/acs-builder.js';
import { conformancePath } from './helpers/inputs.js';
import { mp3Wave } from './helpers/mp3.js';

const RED = 1, GREEN = 2, BLUE = 3;
const palette = [0x000000, 0xff0000, 0x00ff00, 0x0000ff];

function pixel(rgba: Uint8ClampedArray, width: number, x: number, y: number): number[] {
  const at = (y * width + x) * 4;
  return [...rgba.subarray(at, at + 4)];
}

describe('frame composition', () => {
  const source = CharacterSource.fromBytes(buildAcs({
    width: 4, height: 4, palette, transparent: 0,
    images: [solid(2, 2, RED), solid(2, 2, GREEN), { width: 1, height: 1, pixels: [9] }, { width: 2, height: 2, pixels: [0, BLUE, BLUE, 0] }],
    animations: [{
      name: 'Layers',
      frames: [
        { layers: [[0, 0, 0], [1, 1, 1]] }, // layer 0 (red) in front of layer 1 (green)
        { layers: [[1, 3, 3]] }, // clipped at the canvas edge
        { layers: [[0, 0, 0], [2, 0, 0], [1, 2, 2]] }, // the undecodable middle layer stops painting: only green is drawn
        { layers: [] },
        { layers: [[3, 0, 0], [0, 0, 0]], mouths: [[0, 0, 3, 2, 2], [1, 1, 3, 2, 2]] },
      ],
    }],
  }));
  const resources = new CharacterResources(source);

  it('paints the last layer first so that layer 0 is in front', () => {
    const f = resources.composeFrame(0, 0);
    expect(pixel(f.pixels, 4, 1, 1)).toEqual([255, 0, 0, 255]);
    expect(pixel(f.pixels, 4, 2, 2)).toEqual([0, 255, 0, 255]);
    expect(pixel(f.pixels, 4, 3, 3)).toEqual([0, 0, 0, 0]);
  });

  it('clips layers to the canvas', () => {
    const f = resources.composeFrame(0, 1);
    expect(pixel(f.pixels, 4, 3, 3)).toEqual([0, 255, 0, 255]);
    expect(f.pixels.length).toBe(64);
  });

  it('stops painting at the first undecodable layer from the back', () => {
    const f = resources.composeFrame(0, 2);
    expect(pixel(f.pixels, 4, 2, 2)).toEqual([0, 255, 0, 255]);
    expect(pixel(f.pixels, 4, 0, 0)).toEqual([0, 0, 0, 0]);
  });

  it('composes a frame without layers as a transparent canvas', () => {
    expect(resources.composeFrame(0, 3).pixels.every((v) => v === 0)).toBe(true);
  });

  it('paints a mouth overlay last and omits layer 0 when Replace is 1', () => {
    const closed = resources.composeMouthFrame(0, 4, 0);
    expect(pixel(closed.pixels, 4, 1, 0)).toEqual([0, 0, 255, 255]); // layer 0 (blue pattern) in front of red
    expect(pixel(closed.pixels, 4, 0, 0)).toEqual([255, 0, 0, 255]); // its transparent pixel shows layer 1
    expect(pixel(closed.pixels, 4, 3, 2)).toEqual([0, 0, 255, 255]); // the overlay at (2, 2)
    const replaced = resources.composeMouthFrame(0, 4, 1);
    expect(pixel(replaced.pixels, 4, 1, 0)).toEqual([255, 0, 0, 255]); // layer 0 is not painted
  });

  it('applies the mouth refusal rules in their normative order', () => {
    const records = source.character.animations[0]!.frames[4]!.mouths;
    expect(mouthRefusal(checkMouth(records, 7, 2, 4))).toBe('mouth-shape');
    expect(mouthRefusal(checkMouth(records, 0, 0, 4))).toBe('mouth-no-layers');
    expect(mouthRefusal(checkMouth(records, 2, 2, 4))).toBe('mouth-shape-missing');
    expect(mouthRefusal(checkMouth([...records, records[0]!], 0, 2, 4))).toBe('mouth-shape-duplicate');
    expect(mouthRefusal(checkMouth(records, 0, 2, 3))).toBe('mouth-image-out-of-range');
    expect(mouthRefusal(checkMouth([{ ...records[0]!, replace: 2 }], 0, 2, 4))).toBe('mouth-replace-flag');
    expect(mouthRefusal(checkMouth(records, 0, 2, 4))).toBeNull();
  });

  it('shares one composed frame between identical layer sets and bounds its caches', () => {
    const images = Array.from({ length: 8 }, (_, i) => solid(32, 32, 1 + (i % 3)));
    const big = CharacterSource.fromBytes(buildAcs({ width: 32, height: 32, palette, images, animations: [{ name: 'A', frames: images.map((_, i) => ({ layers: [[i, 0, 0]] })) }, { name: 'B', frames: [{ layers: [[0, 0, 0]] }] }] }));
    const bounded = new CharacterResources(big, { frameCacheBytes: 32 * 32 * 4 * 3, imageCacheBytes: 32 * 32 * 2 });
    expect(bounded.composeFrame(0, 0)).toBe(bounded.composeFrame(1, 0));
    for (let i = 0; i < 8; i++) bounded.composeFrame(0, i);
    const stats = bounded.statistics;
    expect(stats.frames.bytes).toBeLessThanOrEqual(stats.frames.budgetBytes);
    expect(stats.images.bytes).toBeLessThanOrEqual(stats.images.budgetBytes);
    expect(stats.frames.evictions).toBeGreaterThan(0);
    bounded.dispose();
    expect(bounded.statistics.frames.entries).toBe(0);
    expect(bounded.statistics.images.entries).toBe(0);
  });
});

describe('audio decoding', () => {
  it('widens 8-bit PCM and keeps 16-bit PCM', () => {
    const eight = WaveAudio.read(wave({ tag: 1, channels: 1, rate: 8000, bits: 8 }, [0, 128, 255]));
    expect([...eight.samples()!]).toEqual([-32768, 0, 32512]);
    expect(eight.durationMs).toBeCloseTo(0.375, 10);
    const sixteen = WaveAudio.read(wave({ tag: 1, channels: 2, rate: 8000, bits: 16 }, [1, 0, 0xff, 0xff]));
    expect([...sixteen.samples()!]).toEqual([1, -1]);
    expect(sixteen.frames).toBe(1);
  });

  it('expands G.711 codes exactly', () => {
    expect([muLawToPcm(0x00), muLawToPcm(0x80), muLawToPcm(0xff), muLawToPcm(0x7f)]).toEqual([-32124, 32124, 0, 0]);
    expect([aLawToPcm(0xd5), aLawToPcm(0x55), aLawToPcm(0x2a), aLawToPcm(0xaa)]).toEqual([8, -8, -32256, 32256]);
  });

  it('rounds float samples half to even and clips them', () => {
    expect([floatToPcm(0.5 / 32768), floatToPcm(1.5 / 32768), floatToPcm(-0.5 / 32768), floatToPcm(2), floatToPcm(-2), floatToPcm(Number.NaN)].map((v) => v + 0)).toEqual([0, 2, 0, 32767, -32768, 0]);
  });

  it('decodes IMA ADPCM blocks and ignores a trailing partial block', () => {
    const block = [0x10, 0x00, 0, 0, 0x77, 0x77, 0x77, 0x77];
    const ima = wave({ tag: 0x11, channels: 1, rate: 8000, bits: 4, align: 8, byteRate: 4000, extra: [9, 0] }, [...block, 1, 2, 3]);
    const decoded = WaveAudio.read(ima).samples()!;
    expect(decoded.length).toBe(9);
    expect(decoded[0]).toBe(16);
    expect([...decoded].every((v, i) => i === 0 || v > decoded[i - 1]!)).toBe(true);
  });

  it('recognizes MPEG Layer-3 in WAVE by its frame headers and keeps the stream for the platform', () => {
    const wave = WaveAudio.read(mp3Wave());
    expect([wave.sourceCodec, wave.playableFormat, wave.sampleRate, wave.channels, wave.bitsPerSample]).toEqual([0x55, 'mpeg-layer3', 22050, 1, 0]);
    expect(wave.durationMs).toBeCloseTo((9 * 576 * 1000) / 22050, 6); // nine 576-sample MPEG-2 frames
    const stream = wave.mpegStream!;
    expect([stream[0], stream[1] & 0xe0]).toEqual([0xff, 0xe0]); // starts with a frame sync
    expect(wave.samples()).toBeNull();
    expect(wave.toWav()).toBeNull();
  });

  it('refuses malformed MPEG Layer-3 data', () => {
    const codeOf = (bytes: Uint8Array) => { try { WaveAudio.read(bytes); return 'none'; } catch (e) { return (e as CharacterRuntimeError).code; } };
    const good = mp3Wave();
    const dataAt = good.length - 936;
    const junk = good.slice();
    junk.fill(0x11, dataAt);
    expect(codeOf(junk)).toBe('invalid-argument'); // no frame header
    const rate = good.slice();
    rate[24] = 0x44; rate[25] = 0xac; // the format chunk claims 44,100 Hz, the frames say 22,050 Hz
    expect(codeOf(rate)).toBe('invalid-argument');
    const truncated = good.slice(0, dataAt + 50);
    truncated[4] = (truncated.length - 8) & 0xff; truncated[5] = (truncated.length - 8) >> 8;
    truncated[dataAt - 4] = 50; truncated[dataAt - 3] = 0;
    expect(codeOf(truncated)).toBe('invalid-argument'); // only a partial frame
  });

  it('refuses unsupported and malformed sounds with distinct codes', () => {
    const codeOf = (bytes: Uint8Array) => { try { WaveAudio.read(bytes); return 'none'; } catch (e) { return (e as CharacterRuntimeError).code; } };
    expect(codeOf(Uint8Array.from([1, 2, 3]))).toBe('not-supported');
    expect(codeOf(wave({ tag: 0xfffe, channels: 1, rate: 8000, bits: 16 }, [0, 0]))).toBe('not-supported');
    expect(codeOf(wave({ tag: 1, channels: 1, rate: 8000, bits: 24 }, [0, 0, 0]))).toBe('invalid-argument');
    const truncated = wave({ tag: 1, channels: 1, rate: 8000, bits: 8 }, [1, 2]);
    expect(codeOf(truncated.subarray(0, truncated.length - 1))).toBe('invalid-argument');
  });
});

describe('random generator', () => {
  const vectors = JSON.parse(readFileSync(conformancePath('vectors/RandomVectors.json'), 'utf8')) as {
    random: { splitmix64FromZero: string[]; seeds: { seed: string; state: number[]; nextUInt32: number[]; nextPercent: number[] }[] };
  };

  it('reproduces SplitMix64 from state 0', () => {
    let state = 0n;
    const values = vectors.random.splitmix64FromZero.map(() => { const r = splitMix64(state); state = r.state; return r.value.toString(); });
    expect(values).toEqual(vectors.random.splitmix64FromZero);
  });

  it('reproduces the published xoshiro128** vectors', () => {
    for (const v of vectors.random.seeds) {
      const words = new AgentRandom(BigInt(v.seed));
      expect([...words.state]).toEqual(v.state);
      expect(v.nextUInt32.map(() => words.nextUint32())).toEqual(v.nextUInt32);
      const percent = new AgentRandom(BigInt(v.seed));
      expect(v.nextPercent.map(() => percent.nextPercent())).toEqual(v.nextPercent);
    }
  });

  it('draws bounded integers from scripted percent samples by rejection', () => {
    const scripted = new ScriptedRandom([99, 98, 42]);
    expect(scripted.nextInt(3)).toBe(2); // 99 is rejected (≥ 99), 98 mod 3 = 2
    expect(scripted.drawn).toBe(2);
    expect(() => new ScriptedRandom([]).nextPercent()).toThrow();
  });
});
