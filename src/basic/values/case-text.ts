// The simple case mapping of whole strings (CharacterScript.md §11.1 UCase$/LCase$) on UTF-16 code units.
//
// The mapping is exactly UnicodeCaseMapping.toUpper / toLower applied to every scalar (never String.prototype.toUpperCase): the tables
// below are filled from those functions when first needed (the BMP and plane 1, where all supplementary mappings of Unicode 15.1 are,
// at once; the blocks of planes 2–16 when a string uses them). In Unicode 15.1 every simple mapping keeps a BMP scalar in the BMP
// (and off the surrogate range) and a supplementary scalar in its block of 1,024 scalars that share a high surrogate, so a string's
// mapping has the same UTF-16 length and the same scalar length; the tables check that when they are built.
//
// The loops take care of V8's on-stack replacement as scalar-scan.ts describes: they return their loop variable directly.

import { decode } from './code-units.js';
import { toLower, toUpper } from './unicode-case-mapping.js';

/**
 * One direction of the mapping: the BMP code units, and the low surrogates of the supplementary blocks by high surrogate (null: no
 * scalar of the block changes; undefined: not built yet).
 */
interface CaseTables {
  readonly map: (scalar: number) => number;
  readonly bmp: Uint16Array;
  readonly blocks: (Uint16Array | null | undefined)[];
}

type Blocks = CaseTables['blocks'];

/** The high surrogates of plane 1, whose blocks are built with the BMP. */
const planeOneBlocks = 0x40;

let upperTables: CaseTables | undefined;
let lowerTables: CaseTables | undefined;

function tables(upper: boolean): CaseTables {
  if (upper) return upperTables ??= build(toUpper);
  return lowerTables ??= build(toLower);
}

function build(map: (scalar: number) => number): CaseTables {
  const bmp = new Uint16Array(0x10000);
  for (let c = 0; c < 0x10000; c++) {
    const m = map(c);
    const surrogate = c >= 0xd800 && c <= 0xdfff;
    if (m < 0 || m > 0xffff || (surrogate ? m !== c : m >= 0xd800 && m <= 0xdfff)) throw new Error(`Case mapping of U+${c.toString(16)} leaves the BMP.`);
    bmp[c] = m;
  }
  const blocks: Blocks = [];
  for (let h = 0; h < 0x400; h++) blocks.push(h < planeOneBlocks ? buildBlock(map, h) : undefined);
  return { map, bmp, blocks };
}

function buildBlock(map: (scalar: number) => number, h: number): Uint16Array | null {
  const base = 0x10000 + (h << 10);
  let block: Uint16Array | null = null;
  for (let l = 0; l < 0x400; l++) {
    const m = map(base + l);
    if (m === base + l) continue;
    if (m < base || m >= base + 0x400) throw new Error(`Case mapping of U+${(base + l).toString(16)} leaves its surrogate block.`);
    block ??= identityBlock();
    block[l] = 0xdc00 + (m - base);
  }
  return block;
}

/** The block of the high surrogate `c`, built when first used. */
function blockOf(t: CaseTables, c: number): Uint16Array | null {
  const h = c - 0xd800;
  let block = t.blocks[h];
  if (block === undefined) t.blocks[h] = block = buildBlock(t.map, h);
  return block;
}

function identityBlock(): Uint16Array {
  const block = new Uint16Array(0x400);
  for (let l = 0; l < 0x400; l++) block[l] = 0xdc00 + l;
  return block;
}

/** The simple upper (`upper`) or lower case mapping of every scalar of a well-formed string; the same string when nothing changes. */
export function mapCase(s: string, upper: boolean): string {
  const t = tables(upper);
  const first = firstChange(s, t);
  if (first >= s.length) return s;
  const out = new Uint16Array(s.length - first);
  mapUnits(s, first, out, t);
  return s.slice(0, first) + decode(out);
}

/** The offset of the first scalar that the mapping changes (s.length when none does). */
function firstChange(s: string, t: CaseTables): number {
  const bmp = t.bmp, blocks = t.blocks;
  let i = 0;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c & 0xfc00) === 0xd800) {
      let block = blocks[c - 0xd800];
      if (block === undefined) block = blockOf(t, c);
      const low = s.charCodeAt(i + 1);
      if (block !== null && block[low - 0xdc00] !== low) break;
      i++;
    } else if (bmp[c] !== c) {
      break;
    }
  }
  return i;
}

/** Writes the mapped code units of s from `from` (a scalar boundary) into `out` (of length s.length − from). */
function mapUnits(s: string, from: number, out: Uint16Array, t: CaseTables): number {
  const bmp = t.bmp, blocks = t.blocks;
  let i = from;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c & 0xfc00) === 0xd800) {
      let block = blocks[c - 0xd800];
      if (block === undefined) block = blockOf(t, c);
      const low = s.charCodeAt(i + 1);
      out[i - from] = c;
      out[i + 1 - from] = block === null ? low : block[low - 0xdc00]!;
      i++;
    } else {
      out[i - from] = bmp[c]!;
    }
  }
  return i;
}
