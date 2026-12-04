// A synchronous raw DEFLATE decoder (RFC 1951) with the exact outcome rules of CharacterPack.md §10.2 step 1: the output is bounded by
// the declared size (inflation stops before producing more), the stream must end exactly at the last compressed byte (trailing data
// and truncation are detected from the exact bit position, not inferred), and every stream zlib's `inflate` (window bits −15) refuses is
// refused: block type 3, stored-length check, HLIT/HDIST above 29, bad code-length repeats, over-subscribed and incomplete codes (with
// zlib's exceptions), no end-of-block code, symbols 286/287 and 30/31, distances beyond the output produced so far.

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577];
const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
/** Order of the code-length code lengths in a dynamic block header. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const MAX_BITS = 15;
/** Bits resolved by one table lookup; longer codes are decoded canonically bit by bit. */
const ROOT_BITS = 9;

/** First size of the output buffer; it doubles (capped at the declared size) only as output arrives (CharacterPack.md §13). */
export const INITIAL_OUTPUT_BYTES = 64 * 1024;

/** A failure of the stream; the message says which rule it breaks. */
class InflateFailure extends Error {}

const TRUNCATED = 'The DEFLATE stream is truncated: the input ends before the final block ends.';

/**
 * A canonical Huffman code: `count[len]` codes of each length and the symbols in canonical order (RFC 1951 §3.2.2), plus a lookup table
 * of the first {@link ROOT_BITS} bits whose entries are `symbol << 4 | length` (0 = a longer code or no code: decoded canonically).
 */
interface Huffman {
  readonly count: Uint16Array;
  readonly symbol: Uint16Array;
  readonly table: Uint16Array;
  /** No codes at all (only allowed for a distance code). */
  readonly empty: boolean;
}

type CodeKind = 'code-lengths' | 'literals' | 'distances';

function buildHuffman(lengths: ArrayLike<number>, n: number, kind: CodeKind): Huffman {
  const count = new Uint16Array(MAX_BITS + 1);
  for (let s = 0; s < n; s++) count[lengths[s]!]!++;
  count[0] = 0;
  let max = 0;
  for (let len = MAX_BITS; len > 0; len--) if (count[len]! > 0) { max = len; break; }
  let left = 1;
  for (let len = 1; len <= MAX_BITS; len++) {
    left = left * 2 - count[len]!;
    if (left < 0) throw new InflateFailure(`The DEFLATE ${kind} code is over-subscribed.`);
  }
  if (max === 0) {
    // zlib accepts a distance code without codes (any distance then fails); every other empty code is refused.
    if (kind !== 'distances') throw new InflateFailure(`The DEFLATE ${kind} code has no codes.`);
  } else if (left > 0 && (kind === 'code-lengths' || max !== 1)) {
    throw new InflateFailure(`The DEFLATE ${kind} code is incomplete.`);
  }
  const offsets = new Uint16Array(MAX_BITS + 2);
  for (let len = 1; len <= MAX_BITS; len++) offsets[len + 1] = offsets[len]! + count[len]!;
  const symbol = new Uint16Array(n);
  for (let s = 0; s < n; s++) {
    const len = lengths[s]!;
    if (len !== 0) symbol[offsets[len]!++] = s;
  }
  // The lookup table: canonical codes in order of length, then symbol; each code of length <= ROOT_BITS fills every entry whose low
  // bits are the code reversed (the stream packs Huffman codes most significant bit first into a least significant bit first stream).
  const table = new Uint16Array(1 << ROOT_BITS);
  let code = 0, index = 0;
  for (let len = 1; len <= ROOT_BITS; len++) {
    for (let k = 0; k < count[len]!; k++) {
      const s = symbol[index++]!;
      let reversed = 0;
      for (let b = 0; b < len; b++) reversed |= ((code >>> b) & 1) << (len - 1 - b);
      for (let fill = reversed; fill < 1 << ROOT_BITS; fill += 1 << len) table[fill] = (s << 4) | len;
      code++;
    }
    code <<= 1;
  }
  return { count, symbol, table, empty: max === 0 };
}

const FIXED_LITERALS = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return buildHuffman(lengths, 288, 'literals');
})();
const FIXED_DISTANCES = buildHuffman(new Uint8Array(32).fill(5), 32, 'distances');

/** The decoder state of one stream. */
class Inflater {
  private pos = 0;
  private bitBuffer = 0;
  private bitCount = 0;
  private out: Uint8Array;
  private produced = 0;

  constructor(private readonly input: Uint8Array, private readonly limit: number) {
    this.out = new Uint8Array(Math.min(limit, INITIAL_OUTPUT_BYTES));
  }

  /** Decodes the whole stream; returns the output (exactly `produced` bytes) or throws {@link InflateFailure}. */
  run(): Uint8Array {
    let final = 0;
    do {
      final = this.bits(1);
      const type = this.bits(2);
      if (type === 0) this.stored();
      else if (type === 1) this.codes(FIXED_LITERALS, FIXED_DISTANCES);
      else if (type === 2) this.dynamic();
      else throw new InflateFailure('The DEFLATE stream has a block of the reserved type 3.');
    } while (!final);
    // The stream ends with the byte that holds its last bit; the unused high bits of that byte are padding. Bytes loaded into the bit
    // buffer beyond it are unconsumed input.
    const consumed = this.pos - (this.bitCount >>> 3);
    if (consumed < this.input.length) throw new InflateFailure('The final DEFLATE block ends before the last compressed byte (trailing data inside the entry).');
    return this.out.length === this.produced ? this.out : this.out.slice(0, this.produced);
  }

  /** Loads whole bytes while at least one more fits (at most 32 bits in the buffer). */
  private refill(): void {
    const input = this.input;
    while (this.bitCount <= 24 && this.pos < input.length) {
      this.bitBuffer |= input[this.pos++]! << this.bitCount;
      this.bitCount += 8;
    }
  }

  /** The next `n` bits (n <= 16), least significant first; truncation when the input has fewer. */
  private bits(n: number): number {
    if (this.bitCount < n) {
      this.refill();
      if (this.bitCount < n) throw new InflateFailure(TRUNCATED);
    }
    const value = this.bitBuffer & ((1 << n) - 1);
    this.bitBuffer >>>= n;
    this.bitCount -= n;
    return value;
  }

  /** One symbol of `h`. The lookup uses zero bits past the end of the input; a code is accepted only if all its bits are real. */
  private decode(h: Huffman): number {
    if (this.bitCount < MAX_BITS) this.refill();
    const entry = h.table[this.bitBuffer & ((1 << ROOT_BITS) - 1)]!;
    const len = entry & 15;
    if (len !== 0) {
      if (len > this.bitCount) throw new InflateFailure(TRUNCATED);
      this.bitBuffer >>>= len;
      this.bitCount -= len;
      return entry >>> 4;
    }
    // Canonical decoding one bit at a time (a code longer than the table, or a bit pattern no code has).
    let code = 0, first = 0, index = 0;
    for (let l = 1; l <= MAX_BITS; l++) {
      code |= this.bits(1);
      const count = h.count[l]!;
      if (code - first < count) return h.symbol[index + code - first]!;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new InflateFailure('The DEFLATE stream has a bit sequence that is no code of the block.');
  }

  private reserve(n: number): void {
    const needed = this.produced + n;
    if (needed > this.limit) throw new InflateFailure('Inflation would exceed the declared uncompressed size.');
    if (needed > this.out.length) {
      let size = Math.max(this.out.length * 2, 1024);
      while (size < needed) size *= 2;
      const grown = new Uint8Array(Math.min(size, this.limit));
      grown.set(this.out.subarray(0, this.produced));
      this.out = grown;
    }
  }

  private stored(): void {
    // Discard the bits up to the byte boundary, then LEN and NLEN.
    this.bits(this.bitCount & 7);
    const length = this.bits(16);
    const check = this.bits(16);
    if ((length ^ 0xffff) !== check) throw new InflateFailure('A stored DEFLATE block has an NLEN that is not the complement of LEN.');
    if (length === 0) return;
    // Whole bytes still in the bit buffer come first, then the input.
    this.reserve(length);
    let remaining = length;
    while (remaining > 0 && this.bitCount >= 8) {
      this.out[this.produced++] = this.bits(8);
      remaining--;
    }
    if (remaining > this.input.length - this.pos) throw new InflateFailure(TRUNCATED);
    this.out.set(this.input.subarray(this.pos, this.pos + remaining), this.produced);
    this.pos += remaining;
    this.produced += remaining;
  }

  private dynamic(): void {
    const nlen = this.bits(5) + 257, ndist = this.bits(5) + 1, ncode = this.bits(4) + 4;
    if (nlen > 286 || ndist > 30) throw new InflateFailure('A dynamic DEFLATE block declares more than 286 literal/length or 30 distance codes.');
    const codeLengths = new Uint8Array(19);
    for (let i = 0; i < ncode; i++) codeLengths[CODE_LENGTH_ORDER[i]!] = this.bits(3);
    const lengthCode = buildHuffman(codeLengths, 19, 'code-lengths');
    const lengths = new Uint8Array(nlen + ndist);
    let have = 0;
    while (have < nlen + ndist) {
      const symbol = this.decode(lengthCode);
      if (symbol < 16) {
        lengths[have++] = symbol;
        continue;
      }
      let value = 0, repeat: number;
      if (symbol === 16) {
        if (have === 0) throw new InflateFailure('A code-length repeat has no previous length.');
        value = lengths[have - 1]!;
        repeat = 3 + this.bits(2);
      } else if (symbol === 17) repeat = 3 + this.bits(3);
      else repeat = 11 + this.bits(7);
      if (have + repeat > nlen + ndist) throw new InflateFailure('A code-length repeat runs past the declared number of code lengths.');
      lengths.fill(value, have, have + repeat);
      have += repeat;
    }
    if (lengths[256] === 0) throw new InflateFailure('The dynamic DEFLATE block has no code for the end-of-block symbol.');
    this.codes(buildHuffman(lengths, nlen, 'literals'), buildHuffman(lengths.subarray(nlen), ndist, 'distances'));
  }

  private codes(literals: Huffman, distances: Huffman): void {
    const table = literals.table, input = this.input, n = input.length;
    for (;;) {
      // Fast path: runs of literals with short codes, with the decoder state in locals. Anything else (a length or end-of-block code
      // is taken here too; a long code, a bit pattern without a code, the end of the input or a full buffer) goes the general way.
      let buffer = this.bitBuffer, count = this.bitCount, pos = this.pos, produced = this.produced, symbol = -1;
      const out = this.out, room = out.length;
      while (produced < room) {
        if (count < ROOT_BITS) while (count <= 24 && pos < n) {
          buffer |= input[pos++]! << count;
          count += 8;
        }
        const entry = table[buffer & ((1 << ROOT_BITS) - 1)]!;
        const len = entry & 15;
        if (len === 0 || len > count) break;
        buffer >>>= len;
        count -= len;
        if (entry >>> 4 >= 256) {
          symbol = entry >>> 4;
          break;
        }
        out[produced++] = entry >>> 4;
      }
      this.bitBuffer = buffer;
      this.bitCount = count;
      this.pos = pos;
      this.produced = produced;
      if (symbol < 0) symbol = this.decode(literals);
      if (symbol < 256) {
        if (this.produced === this.out.length) this.reserve(1);
        this.out[this.produced++] = symbol;
        continue;
      }
      if (symbol === 256) return;
      if (symbol > 285) throw new InflateFailure('The DEFLATE stream uses the invalid literal/length symbol ' + symbol + '.');
      const length = LENGTH_BASE[symbol - 257]! + this.bits(LENGTH_EXTRA[symbol - 257]!);
      if (distances.empty) throw new InflateFailure('The DEFLATE block has a length but no distance codes.');
      const d = this.decode(distances);
      if (d > 29) throw new InflateFailure('The DEFLATE stream uses the invalid distance symbol ' + d + '.');
      const distance = DISTANCE_BASE[d]! + this.bits(DISTANCE_EXTRA[d]!);
      if (distance > this.produced) throw new InflateFailure('A DEFLATE distance reaches before the start of the output.');
      this.reserve(length);
      const target = this.out;
      let to = this.produced, from = to - distance;
      // Short copies byte by byte (also the overlapping ones); long non-overlapping ones in one call.
      if (length > 32 && distance >= length) target.copyWithin(to, from, from + length);
      else for (const end = to + length; to < end;) target[to++] = target[from++]!;
      this.produced += length;
    }
  }
}

/**
 * Inflates exactly the compressed bytes of one entry into at most `declaredSize` bytes. Returns the output, or the reason the stream is
 * refused: malformed, truncated (the input ends before the stream does), trailing data (whole bytes after the byte holding the stream's
 * last bit), more output than declared (stopped before producing it) or less. Zero compressed bytes are a truncated stream.
 */
export function inflateRaw(input: Uint8Array, declaredSize: number): { output: Uint8Array; problem: null } | { output: null; problem: string } {
  try {
    const output = new Inflater(input, declaredSize).run();
    if (output.length !== declaredSize) return { output: null, problem: 'The inflated size is smaller than the declared uncompressed size.' };
    return { output, problem: null };
  } catch (e) {
    if (e instanceof InflateFailure) return { output: null, problem: e.message };
    throw e;
  }
}
