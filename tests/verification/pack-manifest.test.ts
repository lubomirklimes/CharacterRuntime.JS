// Adversarial verification of the manifest's JSON rules (CharacterPack.md §5.1, §10.3, §13), the content checks of §8 and the MP3 frame
// walk and duration warning of §8.1, through the public API.
import { describe, expect, it } from 'vitest';
import { CharacterPack } from '../../src/pack/index.js';
import { forgePack, manifestOf, utf8, type PackFile, type PackSpec } from './zip-forge.js';
import { basic, character, packCode, text } from './pack-helpers.js';

const manifestText = (spec: PackSpec) => JSON.stringify(manifestOf(spec));
/** The basic package with its manifest text replaced by `edit(text)`. */
const edited = (edit: (json: string) => string | Uint8Array) => packCode({ ...basic(), manifestText: edit(manifestText(basic())) });

describe('§5.1 manifest JSON', () => {
  it('rejects duplicate members, also when they differ only by escapes', async () => {
    expect(await edited((j) => j.replace('{"characterpack":"1.0"', '{"characterpack":"1.0","characterpack":"1.0"'))).toBe('manifest-syntax');
    expect(await edited((j) => j.replace('"id":"robot"', '"id":"robot","id":"robot"'))).toBe('manifest-syntax');
    expect(await edited((j) => j.replace('"id":"robot"', '"id":"robot","\\u0069d":"robot"'))).toBe('manifest-syntax');
    expect(await edited((j) => j.replace('"name":"Verification"', '"name":{"en":"a","\\u0065n":"b"}'))).toBe('manifest-syntax');
    expect(await edited((j) => j.replace('"name":"Verification"', '"name":{"en":"a","\\ud83d\\ude00":"b","😀":"c"}'))).toBe('manifest-syntax');
    // Keys that differ in case are different JSON members: the unknown one is a member error, not a syntax error.
    expect(await edited((j) => j.replace('"id":"robot"', '"id":"robot","ID":"robot"'))).toBe('manifest-invalid');
    // Localized-text keys must be unique ignoring case.
    expect(await edited((j) => j.replace('"name":"Verification"', '"languages":["en"],"name":{"en":"a","EN":"b"}'))).toBe('manifest-invalid');
  });

  it('rejects numbers with a fraction or exponent, and accepts integers', async () => {
    const size = String(character().data.length);
    for (const n of [`${size}.0`, `${size}e0`, `${size}E0`, `${size}.00`, `${Number(size) / 1000}e3`])
      expect(await edited((j) => j.replace(`"size":${size}`, `"size":${n}`)), n).toBe('manifest-syntax');
    for (const n of [`0${size}`, `+${size}`, `${size}.`, `.5`, `${size}e`]) expect(await edited((j) => j.replace(`"size":${size}`, `"size":${n}`)), n).toBe('manifest-syntax');
    expect(await edited((j) => j.replace(`"size":${size}`, `"size":${size}`))).toBeNull();
  });

  it('rejects unpaired surrogate escapes, invalid UTF-8, a byte-order mark and control characters', async () => {
    for (const s of ['\\ud800', '\\udc00', '\\udc00\\ud800', 'x\\ud83d', '\\ud83dx'])
      expect(await edited((j) => j.replace('"Verification"', `"${s}"`)), s).toBe('manifest-syntax');
    expect(await edited((j) => j.replace('"Verification"', '"\\ud83d\\ude00"'))).toBeNull();
    const bytes = (j: string, insert: number[]) => {
      const b = utf8(j), at = j.indexOf('Verification');
      return Uint8Array.from([...b.subarray(0, at), ...insert, ...b.subarray(at)]);
    };
    for (const bad of [[0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe2, 0x82], [0xf4, 0x90, 0x80, 0x80], [0x80]])
      expect(await edited((j) => bytes(j, bad)), JSON.stringify(bad)).toBe('manifest-syntax');
    expect(await edited((j) => bytes(j, [0xc3, 0xa9]))).toBeNull();
    expect(await edited((j) => Uint8Array.from([0xef, 0xbb, 0xbf, ...utf8(j)]))).toBe('manifest-syntax');
    expect(await edited((j) => j.replace('"Verification"', '"a\tb"'))).toBe('manifest-syntax');
    expect(await edited((j) => j + ' x')).toBe('manifest-syntax');
    expect(await edited((j) => j + '\n \t\r')).toBeNull();
    expect(await edited(() => '')).toBe('manifest-syntax');
    expect(await edited(() => '[]')).not.toBe(null);
  });

  it('limits the nesting depth to 16 and the declared manifest size to 1 MiB', async () => {
    const nested = (depth: number) => (j: string) => j.replace('{"characterpack"', `{"x":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)},"characterpack"`);
    expect(await edited(nested(16))).toBe('manifest-invalid'); // depth 16: valid JSON, an unknown member
    expect(await edited(nested(17))).toBe('manifest-syntax');
    expect(await edited(nested(1000))).toBe('manifest-syntax');
    const padded = (size: number) => (j: string) => j + ' '.repeat(size - utf8(j).length);
    expect(await edited(padded(1024 * 1024))).toBeNull();
    expect(await edited(padded(1024 * 1024 + 1))).toBe('manifest-syntax');
    // The declared size is checked before reading: a forged declaration with small data.
    expect(await packCode({ ...basic(), manifestEntry: { usize: 1024 * 1024 + 1, descriptor: 16 } })).toBe('manifest-syntax');
  });

  it('reports a missing manifest, also one in a folder', async () => {
    const bytes = forgePack(basic()).bytes;
    expect(CharacterPack.open(bytes).error).toBeNull();
    expect(await packCode({ ...basic(), manifestEntry: { name: 'meta/characterpack.json' } })).toBe('missing-manifest');
  });

  it('decodes a manifest of every DEFLATE form and refuses one that does not inflate', async () => {
    expect(await packCode({ ...basic(), manifestEntry: { method: 0 } })).toBeNull();
    expect(await packCode({ ...basic(), manifestEntry: { descriptor: 12 } })).toBeNull();
    expect(await packCode({ ...basic(), manifestEntry: { crc: 1 } })).toBe('decompression');
    expect(await packCode({ ...basic(), manifestEntry: { compressed: Uint8Array.of(0x07, 0x00) } })).toBe('decompression');
  });
});

// ---------------------------------------------------------------- MP3 (§8, §8.1)

const MPEG1 = [0xff, 0xfb, 0x90, 0x64]; // MPEG-1 Layer III, 128 kbit/s, 44,100 Hz: 417 bytes
const MPEG1_48K = [0xff, 0xfb, 0x94, 0x64]; // 48,000 Hz: 384 bytes
const MPEG2 = [0xff, 0xf3, 0x90, 0x64]; // MPEG-2 Layer III, 80 kbit/s, 22,050 Hz: 261 bytes
const MPEG25 = [0xff, 0xe3, 0x90, 0x64];
const frame = (header: number[], length: number) => [...header, ...new Array(length - 4).fill(0)];
const frames = (n: number, header = MPEG1, length = 417) => Array.from({ length: n }, () => frame(header, length)).flat();
const id3v2 = (version: number, size: number, flags = 0) =>
  [0x49, 0x44, 0x33, version, 0, flags, (size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f, ...new Array(size).fill(0)];
const ID3V1 = [0x54, 0x41, 0x47, ...new Array(125).fill(0x20)];
const estimate = (n: number) => Math.floor((n * 1152 * 1000) / 44100);

const mp3 = (data: number[], durationMs: number | undefined = 1000, over: Partial<PackFile> = {}): PackFile =>
  ({ kind: 'resource', id: 'voice', type: 'audio/mpeg', path: 'audio/voice.mp3', data: Uint8Array.from(data), durationMs, ...over });

function read(file: PackFile): string | null {
  const pack = CharacterPack.open(forgePack({ files: [character(), file] }).bytes).pack!;
  try {
    return pack.readResource(file.id).error?.code ?? null;
  } finally {
    pack.close();
  }
}

function deep(file: PackFile): string[] {
  const opened = CharacterPack.open(forgePack({ files: [character(), file] }).bytes);
  expect(opened.error).toBeNull();
  const report = opened.validate('deep', null);
  opened.pack!.close();
  return report.diagnostics.map((d) => `${d.code}@${d.path}`);
}

describe('§8 content checks on read', () => {
  it('needs two matching MP3 frame headers at the start, after at most one ID3v2 tag', () => {
    expect(read(mp3(frames(2)))).toBeNull();
    expect(read(mp3([...frame(MPEG1, 417), ...MPEG1]))).toBeNull();
    expect(read(mp3(frames(2, MPEG2, 261)))).toBeNull();
    for (const [name, data] of [
      ['one frame', frame(MPEG1, 417)], ['a truncated second header', [...frame(MPEG1, 417), ...MPEG1.slice(0, 3)]],
      ['another sample rate', [...frame(MPEG1, 417), ...frame(MPEG1_48K, 384)]], ['another version', [...frame(MPEG1, 417), ...frame(MPEG2, 261)]],
      ['not at offset 0', [0, ...frames(2)]], ['MPEG-2.5', frames(3, MPEG25, 261)], ['layer II', frames(3, [0xff, 0xfd, 0x90, 0x64])],
      ['bit rate index 15', [0xff, 0xfb, 0xf0, 0x00, ...new Array(600).fill(0)]], ['free format', [0xff, 0xfb, 0x00, 0x00, ...new Array(600).fill(0)]],
      ['reserved sample rate', [0xff, 0xfb, 0x9c, 0x00, ...new Array(600).fill(0)]], ['reserved emphasis', frames(3, [0xff, 0xfb, 0x90, 0x02])],
      ['empty', []], ['RIFF', [...utf8('RIFF')]], ['ID3 version 5', [...id3v2(5, 20), ...frames(2)]], ['ID3 version 1', [...id3v2(1, 20), ...frames(2)]],
      ['ID3 footer flag in version 3', [...id3v2(3, 20, 0x10), ...new Array(10).fill(0), ...frames(2)]],
      ['two ID3 tags', [...id3v2(3, 20), ...id3v2(3, 20), ...frames(2)]],
    ] as [string, number[]][]) expect(read(mp3(data)), name).toBe('content-type-mismatch');
    for (const data of [[...id3v2(3, 20), ...frames(2)], [...id3v2(2, 0), ...frames(2)], [...id3v2(4, 200), ...frames(2)],
      [...id3v2(4, 20, 0x10), ...new Array(10).fill(0), ...frames(2)], frames(2, [0xff, 0xfb, 0x90, 0x01]), frames(2, [0xff, 0xfb, 0x90, 0x03])])
      expect(read(mp3(data))).toBeNull();
    const unsynchsafe = [...id3v2(3, 20), ...frames(2)];
    unsynchsafe[9] = 0x80;
    expect(read(mp3(unsynchsafe))).toBe('content-type-mismatch');
  });

  it('checks every other media type', () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
    const resource = (type: string, data: number[] | Uint8Array, path = 'docs/x.bin') =>
      read({ kind: 'resource', id: 'x', type, path, data: Uint8Array.from(data) });
    expect(resource('image/png', png)).toBeNull();
    expect(resource('image/png', png.slice(0, 7))).toBe('content-type-mismatch');
    expect(resource('image/jpeg', [0xff, 0xd8, 0xff, 0xe0])).toBeNull();
    expect(resource('image/jpeg', [0xff, 0xd8, 0xfe])).toBe('content-type-mismatch');
    expect(resource('text/plain', utf8('ahoj 😀'))).toBeNull();
    expect(resource('text/plain', [0x61, 0xed, 0xa0, 0x80])).toBe('content-type-mismatch');
    expect(resource('text/markdown', [0x23, 0xff])).toBe('content-type-mismatch');
    expect(resource('application/json', utf8('{"a":[1,2.5,true,null]}'))).toBeNull();
    expect(resource('application/json', utf8('{"a":1,}'))).toBe('content-type-mismatch');
    expect(resource('application/json', [0xef, 0xbb, 0xbf, ...utf8('{}')])).toBe('content-type-mismatch');
    expect(resource('audio/wav', utf8('RIFF\u0004\u0000\u0000\u0000WAVX'))).toBe('content-type-mismatch');
    // A minimal PCM WAVE: 8 kHz, mono, 16-bit, 4 samples.
    const wav = [...utf8('RIFF'), 44, 0, 0, 0, ...utf8('WAVEfmt '), 16, 0, 0, 0, 1, 0, 1, 0, 0x40, 0x1f, 0, 0, 0x80, 0x3e, 0, 0, 2, 0, 16, 0,
      ...utf8('data'), 8, 0, 0, 0, 1, 0, 2, 0, 3, 0, 4, 0];
    expect(resource('audio/wav', wav)).toBeNull();
  });
});

describe('§8.1 the MP3 frame walk and the duration warning (deep)', () => {
  it('walks frames to the end or to an ID3v1 tag that ends the entry', () => {
    expect(deep(mp3(frames(10), estimate(10)))).toEqual([]);
    expect(deep(mp3([...id3v2(3, 30), ...frames(10), ...ID3V1], estimate(10)))).toEqual([]);
    const vbr = [0xff, 0xfb, 0x50, 0x64]; // 64 kbit/s: 208 bytes
    expect(deep(mp3([...frame(MPEG1, 417), ...frame(vbr, 208), ...frame(MPEG1, 417)], estimate(3)))).toEqual([]);
    expect(deep(mp3([...frame(MPEG1, 417), ...frame([0xff, 0xfb, 0x92, 0x64], 418), ...frame(MPEG1, 417)], estimate(3)))).toEqual([]);
  });

  it('reports a walk that fails as content-type-mismatch at the deep level only', () => {
    const cases: number[][] = [
      [...frames(5), 0], [...frames(5), ...MPEG1], [...frames(5), ...frame(MPEG1, 417).slice(0, 400)],
      [...frames(3), ...frame(MPEG1_48K, 384), ...frames(2)], [...frames(3), ...frame(MPEG2, 261)], [...frames(3), ...new Array(417).fill(0), ...frame(MPEG1, 417)],
      [...frames(3), ...ID3V1, 0], [...frames(3), ...utf8('TAG'), ...new Array(100).fill(0)],
    ];
    for (const data of cases) {
      const file = mp3(data, 1000);
      expect(read(file)).toBeNull(); // the read's content check looks at two headers only
      expect(deep(file)).toEqual(['content-type-mismatch@audio/voice.mp3']);
    }
  });

  it('warns when |estimate − durationMs| > max(500, durationMs ÷ 20), in integer arithmetic', () => {
    const mismatch = (e: number, d: number) => Math.abs(e - d) > Math.max(500, Math.floor(d / 20));
    for (const n of [2, 100, 1000]) {
      const e = estimate(n), data = frames(n);
      // Every duration where the expected outcome changes, with both neighbours.
      const points = new Set<number>([1, e, 600000]);
      for (let d = Math.max(2, e - 3000); d <= Math.min(600000, e + 3000); d++)
        if (mismatch(e, d) !== mismatch(e, d - 1)) for (const x of [d - 1, d, d + 1]) points.add(x);
      expect(points.size).toBeGreaterThan(5);
      for (const d of points)
        expect(deep(mp3(data, d)), `n=${n} estimate=${e} durationMs=${d}`).toEqual(mismatch(e, d) ? ['audio-duration-mismatch@audio/voice.mp3'] : []);
    }
  });

  it('keeps durationMs on audio/mpeg only, within 1 … 600,000', async () => {
    const data = frames(2);
    expect(await packCode({ files: [character(), mp3(data, 1)] })).toBeNull();
    expect(await packCode({ files: [character(), mp3(data, 600000)] })).toBeNull();
    for (const d of [0, -1, 600001]) expect(await packCode({ files: [character(), mp3(data, d)] }), String(d)).toBe('manifest-invalid');
    expect(await packCode({ files: [character(), mp3(data, 1000, { durationMs: undefined })] })).toBe('manifest-invalid');
    expect(await packCode({ files: [character(), text({ durationMs: 10 })] })).toBe('manifest-invalid');
    expect(await packCode({ files: [character(), mp3(data, 1000, { type: 'audio/wav' })] })).toBe('manifest-invalid');
  });

  it('leaves the result valid when only the duration warning is found', () => {
    const opened = CharacterPack.open(forgePack({ files: [character(), mp3(frames(100), 10_000)] }).bytes);
    const report = opened.validate('deep', null);
    opened.pack!.close();
    expect(report.result).toBe('valid');
    expect(report.diagnostics.map((d) => [d.code, d.severity])).toEqual([['audio-duration-mismatch', 'warning']]);
  });
});
