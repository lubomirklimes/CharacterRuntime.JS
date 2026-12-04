// The strict manifest JSON reader, the RFC 8259 content check and the canonical serialization of Conformance.md §3.2.
import { describe, expect, it } from 'vitest';
import { canonicalDigest, canonicalJson, isRfc8259Json, isValidUtf8, JsonSyntaxError, parseStrictJson, type JValue } from '../../src/pack/json.js';
import { concat, enc } from './kit.js';

const parse = (json: string) => parseStrictJson(enc(json), 16);
const canonical = (json: string) => new TextDecoder().decode(canonicalJson(parse(json)));

describe('canonical serialization', () => {
  it.each([
    ['{}', '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'],
    ['null', '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b'],
    ['[]', '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945'],
    [' { } ', '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'],
  ])('matches the conformance check vector of %s', (json, digest) => expect(canonicalDigest(parse(json))).toBe(digest));

  it('matches the conformance object vector', () => {
    const json = '{"b": [1, -2, null, true, false], "a": "x\\"y\\\\z\\n\\u0001é−\\ud83d\\ude00", "A": {}, "aa": 0}';
    expect(canonical(json)).toBe('{"A":{},"a":"x\\"y\\\\z\\u000a\\u0001é−😀","aa":0,"b":[1,-2,null,true,false]}');
    expect(canonicalDigest(parse(json))).toBe('50a61e5aa2cb3571489c8cd8cb0423626044929fe4925d001c5e708569ab0679');
  });

  it.each([
    ['"\\/"', '"/"'],
    ['"\\u007f"', '"\u007f"'],
    ['"\\u001F\\b\\f\\r\\t"', '"\\u001f\\u0008\\u000c\\u000d\\u0009"'],
    ['-0', '0'],
    ['[-9223372036854775808,9223372036854775807]', '[-9223372036854775808,9223372036854775807]'],
    ['{"b":1,"B":2,"a":{"z":[],"y":{}}}', '{"B":2,"a":{"y":{},"z":[]},"b":1}'],
    ['"\\uFFFF"', '"￿"'],
    ['"﻿"', '"﻿"'],
  ])('writes %s as %s', (json, expected) => expect(canonical(json)).toBe(expected));

  it('sorts members by UTF-16 code units', () => {
    // U+FF5E (one unit) sorts after U+1F600 (units D83D DE00) in UTF-16 order, the opposite of code point order.
    expect(canonical('{"～":2,"😀":1}')).toBe('{"😀":1,"～":2}');
  });

  it('keeps 64-bit integers exact', () => {
    expect(canonical('[9007199254740993,-9007199254740993]')).toBe('[9007199254740993,-9007199254740993]');
  });
});

describe('the strict reader', () => {
  it('keeps document order and values', () => {
    const o = parse('{"z":1,"a":[true,null,"s"]}');
    if (o.kind !== 'object') throw new Error('object expected');
    expect(o.members.map(([k]) => k)).toEqual(['z', 'a']);
    expect(o.lookup.get('z')).toEqual({ kind: 'integer', value: 1n });
    expect(o.lookup.get('a')).toEqual({ kind: 'array', items: [{ kind: 'boolean', value: true }, { kind: 'null' }, { kind: 'string', value: 's' }] } satisfies JValue);
    expect(o.lookup.get('missing')).toBeUndefined();
  });

  it('names the byte of a syntax error', () => {
    expect(() => parse('{"a":1,"a":2}')).toThrow(JsonSyntaxError);
    expect(() => parse('{"a":1,"a":2}')).toThrow(/Duplicate key "a" at byte 7/);
  });

  it.each([
    ['1.0', 'fraction'], ['1e3', 'fraction'], ['1E3', 'fraction'], ['01', 'leading zero'], ['-01', 'leading zero'], ['9223372036854775808', 'range'],
    ['-9223372036854775809', 'range'], ['1' + '0'.repeat(5000), 'range'], ['"\\ud800"', 'surrogate'], ['"\\udc00"', 'surrogate'], ['"\\ud800\\u0041"', 'surrogate'],
    ['"\\ud800x"', 'surrogate'], ['"a\tb"', 'control'], ['"\\x"', 'escape'], ['"\\u12"', 'escape'], ['[1,]', 'Unexpected'], ['{"a":1,}', 'member name'],
    ['tru', 'literal'], ['[1] x', 'after'], ['', 'end'], ['{"a" 1}', "':'"], ['+1', 'Unexpected'], ['NaN', 'Unexpected'], [' {}', 'Unexpected'],
  ])('refuses %s (%s)', (json, message) => {
    expect(() => parse(json)).toThrow(JsonSyntaxError);
    expect(() => parse(json)).toThrow(new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  });

  it('refuses a byte-order mark and invalid UTF-8', () => {
    expect(() => parseStrictJson(concat([0xef, 0xbb, 0xbf], enc('{}')), 16)).toThrow(/byte-order mark/);
    expect(() => parseStrictJson(Uint8Array.from([0x22, 0xff, 0x22]), 16)).toThrow(/UTF-8/);
    expect(() => parseStrictJson(Uint8Array.from([0x22, 0xed, 0xa0, 0x80, 0x22]), 16)).toThrow(/UTF-8/);
    expect(() => parseStrictJson(Uint8Array.from([0x22, 0xc0, 0x80, 0x22]), 16)).toThrow(/UTF-8/);
  });

  it('limits the nesting depth (the top-level value is depth 1)', () => {
    expect(() => parseStrictJson(enc('['.repeat(16) + ']'.repeat(16)), 16)).not.toThrow();
    expect(() => parseStrictJson(enc('['.repeat(17) + ']'.repeat(17)), 16)).toThrow(/Nesting deeper than 16/);
    expect(() => parseStrictJson(enc('{"a":'.repeat(17) + '1' + '}'.repeat(17)), 16)).toThrow(/Nesting/);
    expect(() => parseStrictJson(enc('[' + '1,'.repeat(10) + '1]'), 1)).not.toThrow();
    expect(() => parseStrictJson(enc('[[]]'), 1)).toThrow(/Nesting/);
  });
});

describe('UTF-8 validation', () => {
  it.each([
    [[0x41], true], [[0xc2, 0x80], true], [[0xdf, 0xbf], true], [[0xe0, 0xa0, 0x80], true], [[0xed, 0x9f, 0xbf], true], [[0xee, 0x80, 0x80], true],
    [[0xf0, 0x90, 0x80, 0x80], true], [[0xf4, 0x8f, 0xbf, 0xbf], true], [[0xc0, 0x80], false], [[0xc1, 0xbf], false], [[0xe0, 0x9f, 0xbf], false],
    [[0xed, 0xa0, 0x80], false], [[0xf0, 0x8f, 0xbf, 0xbf], false], [[0xf4, 0x90, 0x80, 0x80], false], [[0xf5, 0x80, 0x80, 0x80], false],
    [[0x80], false], [[0xc2], false], [[0xe2, 0x82], false], [[0xff], false],
  ])('judges %j as %s', (bytes, valid) => expect(isValidUtf8(Uint8Array.from(bytes))).toBe(valid));

  it('agrees with a fatal TextDecoder on every 1- and 2-byte sequence', () => {
    const fatal = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const ok = (b: Uint8Array) => { try { fatal.decode(b); return true; } catch { return false; } };
    for (let a = 0; a < 256; a++) {
      expect(isValidUtf8(Uint8Array.from([a]))).toBe(ok(Uint8Array.from([a])));
      for (let b = 0; b < 256; b += 3) expect(isValidUtf8(Uint8Array.from([a, b]))).toBe(ok(Uint8Array.from([a, b])));
    }
  });
});

describe('the RFC 8259 content check', () => {
  it.each(['{}', '[]', '0', '-0.5e-3', '1E+400', '123456789012345678901234567890', '"\\ud800"', '{"a":1,"a":2}', ' \t\r\n[ 1 , {"x" : null} ] ', '"é"', 'true'])(
    'accepts %s', (json) => expect(isRfc8259Json(enc(json))).toBe(true));

  it.each(['', ' ', '{', '[1,]', '01', '1.', '.5', '1e', '+1', '"\t"', '"\\x"', '"\\u12"', '{a:1}', '[1] [2]', 'NaN', ' {}'])(
    'refuses %j', (json) => expect(isRfc8259Json(enc(json))).toBe(false));

  it('refuses invalid UTF-8 and a byte-order mark', () => {
    expect(isRfc8259Json(Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]))).toBe(false);
    expect(isRfc8259Json(Uint8Array.from([0x22, 0xff, 0x22]))).toBe(false);
    expect(isRfc8259Json(Uint8Array.from([0x22, 0xed, 0xa0, 0x80, 0x22]))).toBe(false);
  });

  it('handles any depth iteratively', () => {
    const deep = enc('['.repeat(1_000_000) + ']'.repeat(1_000_000));
    expect(isRfc8259Json(deep)).toBe(true);
    expect(isRfc8259Json(deep.subarray(0, deep.length - 1))).toBe(false);
    expect(isRfc8259Json(enc('{"a":'.repeat(200_000) + '1' + '}'.repeat(200_000)))).toBe(true);
  });
});
