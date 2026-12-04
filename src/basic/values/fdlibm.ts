// Translated from CharacterRuntime.NET (MIT).
//
// A faithful TypeScript translation of parts of fdlibm 5.3 (netlib, https://www.netlib.org/fdlibm/): s_sin.c, s_cos.c, s_tan.c,
// k_sin.c, k_cos.c, k_tan.c, e_rem_pio2.c (the paths without __kernel_rem_pio2: high word <= 0x413921fb, |x| < 1,647,100), s_atan.c,
// e_log.c, e_exp.c, e_pow.c, s_scalbn.c, s_copysign.c, s_fabs.c. The original notices, preserved as their licence requires:
//
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================
// (s_sin.c, s_cos.c, s_tan.c, k_sin.c, k_cos.c, e_rem_pio2.c, s_atan.c, e_log.c, s_scalbn.c, s_copysign.c, s_fabs.c)
//
// ====================================================
// Copyright (C) 2004 by Sun Microsystems, Inc. All rights reserved.
//
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================
// (e_exp.c, e_pow.c; k_tan.c: "Copyright 2004 Sun Microsystems, Inc.  All Rights Reserved." with the same permission)
//
// Translation rules (CharacterScript.md §6.9, §11.4, decision D-14): every operation is an IEEE 754 binary64 operation with round to
// nearest in the order the C source states it (JavaScript numbers are binary64 and ECMAScript forbids contraction and extended
// precision), or exact manipulation of the high and low 32-bit words through a Float64Array aliased by Int32Array/Uint32Array views,
// with the word order chosen by the platform's endianness. The high word is a signed 32-bit integer (C int), the low word unsigned
// (C unsigned); 32-bit integer arithmetic wraps with `| 0` where C would wrap, and C's unsigned shifts use `>>>`. Never Math.sin, cos,
// tan, atan, log, exp or pow; Math.sqrt (IEEE correctly rounded, like fdlibm's own sqrt) is the only platform function.
// vectors/MathVectors.json of the conformance repository (made from the original C sources) is reproduced bit for bit by the tests.

// ── word access (fdlibm.h __HI / __LO) ─────────────────────────────────────────────────────────────────────────────────────────

const f64 = new Float64Array(1);
const i32 = new Int32Array(f64.buffer);
const u32 = new Uint32Array(f64.buffer);
const LITTLE_ENDIAN = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const HI = LITTLE_ENDIAN ? 1 : 0;
const LO = LITTLE_ENDIAN ? 0 : 1;

/** The high word of a double as a signed 32-bit integer. */
function hi(x: number): number {
  f64[0] = x;
  return i32[HI]!;
}

/** The low word of a double as an unsigned 32-bit integer. */
function lo(x: number): number {
  f64[0] = x;
  return u32[LO]!;
}

function withHi(x: number, h: number): number {
  f64[0] = x;
  i32[HI] = h;
  return f64[0]!;
}

function withLo(x: number, l: number): number {
  f64[0] = x;
  u32[LO] = l;
  return f64[0]!;
}

function fromWords(h: number, l: number): number {
  i32[HI] = h;
  u32[LO] = l;
  return f64[0]!;
}

function fabs(x: number): number {
  return withHi(x, hi(x) & 0x7fffffff);
}

function copysign(x: number, y: number): number {
  return withHi(x, (hi(x) & 0x7fffffff) | (hi(y) & 0x80000000));
}

/** C's (int) conversion of a double on the values fdlibm converts (always within the 32-bit range); others give −2^31. Never −0. */
function toInt32(x: number): number {
  return x > -2147483649.0 && x < 2147483648.0 ? Math.trunc(x) | 0 : -2147483648;
}

// ── s_sin.c, s_cos.c, s_tan.c ──────────────────────────────────────────────────────────────────────────────────────────────────

export function sin(x: number): number {
  const ix = hi(x) & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelSin(x, 0.0, 0);
  if (ix >= 0x7ff00000) return x - x;
  const n = remPio2(x);
  if (n === null) return NaN;
  switch (n & 3) {
    case 0: return kernelSin(remY0, remY1, 1);
    case 1: return kernelCos(remY0, remY1);
    case 2: return -kernelSin(remY0, remY1, 1);
    default: return -kernelCos(remY0, remY1);
  }
}

export function cos(x: number): number {
  const ix = hi(x) & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelCos(x, 0.0);
  if (ix >= 0x7ff00000) return x - x;
  const n = remPio2(x);
  if (n === null) return NaN;
  switch (n & 3) {
    case 0: return kernelCos(remY0, remY1);
    case 1: return -kernelSin(remY0, remY1, 1);
    case 2: return -kernelCos(remY0, remY1);
    default: return kernelSin(remY0, remY1, 1);
  }
}

export function tan(x: number): number {
  const ix = hi(x) & 0x7fffffff;
  if (ix <= 0x3fe921fb) return kernelTan(x, 0.0, 1);
  if (ix >= 0x7ff00000) return x - x;
  const n = remPio2(x);
  if (n === null) return NaN;
  return kernelTan(remY0, remY1, (1 - ((n & 1) << 1)) | 0);
}

// ── k_sin.c ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const half = 5.00000000000000000000e-01;
const S1 = -1.66666666666666324348e-01, S2 = 8.33333333332248946124e-03, S3 = -1.98412698298579493134e-04,
  S4 = 2.75573137070700676789e-06, S5 = -2.50507602534068634195e-08, S6 = 1.58969099521155010221e-10;

function kernelSin(x: number, y: number, iy: number): number {
  const ix = hi(x) & 0x7fffffff;
  if (ix < 0x3e400000) { if (toInt32(x) === 0) return x; }
  const z = x * x;
  const v = z * x;
  const r = S2 + z * (S3 + z * (S4 + z * (S5 + z * S6)));
  if (iy === 0) return x + v * (S1 + z * r);
  return x - ((z * (half * y - v * r) - y) - v * S1);
}

// ── k_cos.c ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const one = 1.00000000000000000000e+00;
const C1 = 4.16666666666666019037e-02, C2 = -1.38888888888741095749e-03, C3 = 2.48015872894767294178e-05,
  C4 = -2.75573143513906633035e-07, C5 = 2.08757232129817482790e-09, C6 = -1.13596475577881948265e-11;

function kernelCos(x: number, y: number): number {
  const ix = hi(x) & 0x7fffffff;
  if (ix < 0x3e400000) { if (toInt32(x) === 0) return one; }
  const z = x * x;
  const r = z * (C1 + z * (C2 + z * (C3 + z * (C4 + z * (C5 + z * C6)))));
  if (ix < 0x3fd33333) return one - (0.5 * z - (z * r - x * y));
  const qx = ix > 0x3fe90000 ? 0.28125 : fromWords((ix - 0x00200000) | 0, 0);
  const hz = 0.5 * z - qx;
  const a = one - qx;
  return a - (hz - (z * r - x * y));
}

// ── k_tan.c ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const T: readonly number[] = [
  3.33333333333334091986e-01, 1.33333333333201242699e-01, 5.39682539762260521377e-02, 2.18694882948595424599e-02,
  8.86323982359930005737e-03, 3.59207910759131235356e-03, 1.45620945432529025516e-03, 5.88041240820264096874e-04,
  2.46463134818469906812e-04, 7.81794442939557092300e-05, 7.14072491382608190305e-05, -1.85586374855275456654e-05,
  2.59073051863633712884e-05,
];
const pio4 = 7.85398163397448278999e-01, pio4lo = 3.06161699786838301793e-17;

function kernelTan(xIn: number, yIn: number, iy: number): number {
  let x = xIn, y = yIn;
  let z: number, r: number, v: number, w: number, s: number;
  const hx = hi(x);
  const ix = hx & 0x7fffffff;
  if (ix < 0x3e300000) {
    if (toInt32(x) === 0) {
      if (((ix | lo(x)) | ((iy + 1) | 0)) === 0) return one / fabs(x);
      if (iy === 1) return x;
      w = x + y;
      z = w;
      z = withLo(z, 0);
      v = y - (z - x);
      const a0 = -one / w;
      let t0 = a0;
      t0 = withLo(t0, 0);
      s = one + t0 * z;
      return t0 + a0 * (s + t0 * v);
    }
  }
  if (ix >= 0x3fe59428) {
    if (hx < 0) { x = -x; y = -y; }
    z = pio4 - x;
    w = pio4lo - y;
    x = z + w;
    y = 0.0;
  }
  z = x * x;
  w = z * z;
  r = T[1]! + w * (T[3]! + w * (T[5]! + w * (T[7]! + w * (T[9]! + w * T[11]!))));
  v = z * (T[2]! + w * (T[4]! + w * (T[6]! + w * (T[8]! + w * (T[10]! + w * T[12]!)))));
  s = z * x;
  r = y + z * (s * (r + v) + y);
  r += T[0]! * s;
  w = x + r;
  if (ix >= 0x3fe59428) {
    v = iy;
    return ((1 - ((hx >> 30) & 2)) | 0) * (v - 2.0 * (x - (w * w / (w + v) - r)));
  }
  if (iy === 1) return w;
  z = w;
  z = withLo(z, 0);
  v = r - (z - x);
  const a = -1.0 / w;
  let t = a;
  t = withLo(t, 0);
  s = 1.0 + t * z;
  return t + a * (s + t * v);
}

// ── e_rem_pio2.c (high word <= 0x413921fb: |x| < 1,647,100, about 2^20·π/2; fdlibm 5.3's comment says 2^19·(π/2)) ──────────────

const npio2hw: readonly number[] = [
  0x3ff921fb, 0x400921fb, 0x4012d97c, 0x401921fb, 0x401f6a7a, 0x4022d97c, 0x4025fdbb, 0x402921fb, 0x402c463a, 0x402f6a7a,
  0x4031475c, 0x4032d97c, 0x40346b9c, 0x4035fdbb, 0x40378fdb, 0x403921fb, 0x403ab41b, 0x403c463a, 0x403dd85a, 0x403f6a7a,
  0x40407e4c, 0x4041475c, 0x4042106c, 0x4042d97c, 0x4043a28c, 0x40446b9c, 0x404534ac, 0x4045fdbb, 0x4046c6cb, 0x40478fdb,
  0x404858eb, 0x404921fb,
];
const invpio2 = 6.36619772367581382433e-01, pio2_1 = 1.57079632673412561417e+00, pio2_1t = 6.07710050650619224932e-11,
  pio2_2 = 6.07710050630396597660e-11, pio2_2t = 2.02226624879595063154e-21, pio2_3 = 2.02226624871116645580e-21,
  pio2_3t = 8.47842766036889956997e-32;

/** The reduced argument of the last remPio2 call (fdlibm's y[0], y[1]). */
let remY0 = 0, remY1 = 0;

/**
 * __ieee754_rem_pio2 for |x| < 1,647,100 (the "medium size" test `ix <= 0x413921fb`): x − n·π/2 = remY0 + remY1, returning n. null
 * for larger arguments, which need __kernel_rem_pio2 (not part of the language; the callers limit arguments to 500,000).
 */
function remPio2(x: number): number | null {
  let z: number, w: number, t: number, r: number, fn: number;
  let y0: number, y1: number;
  const hx = hi(x);
  const ix = hx & 0x7fffffff;
  if (ix <= 0x3fe921fb) { remY0 = x; remY1 = 0; return 0; }
  if (ix < 0x4002d97c) {
    if (hx > 0) {
      z = x - pio2_1;
      if (ix !== 0x3ff921fb) { y0 = z - pio2_1t; y1 = (z - y0) - pio2_1t; }
      else { z -= pio2_2; y0 = z - pio2_2t; y1 = (z - y0) - pio2_2t; }
      remY0 = y0; remY1 = y1;
      return 1;
    }
    z = x + pio2_1;
    if (ix !== 0x3ff921fb) { y0 = z + pio2_1t; y1 = (z - y0) + pio2_1t; }
    else { z += pio2_2; y0 = z + pio2_2t; y1 = (z - y0) + pio2_2t; }
    remY0 = y0; remY1 = y1;
    return -1;
  }
  if (ix > 0x413921fb) return null;
  t = fabs(x);
  const n = toInt32(t * invpio2 + half);
  fn = n;
  r = t - fn * pio2_1;
  w = fn * pio2_1t;
  if (n >= 1 && n < 32 && ix !== npio2hw[n - 1]) {
    y0 = r - w;
  } else {
    const j = ix >> 20;
    y0 = r - w;
    let i = (j - ((hi(y0) >> 20) & 0x7ff)) | 0;
    if (i > 16) {
      t = r;
      w = fn * pio2_2;
      r = t - w;
      w = fn * pio2_2t - ((t - r) - w);
      y0 = r - w;
      i = (j - ((hi(y0) >> 20) & 0x7ff)) | 0;
      if (i > 49) {
        t = r;
        w = fn * pio2_3;
        r = t - w;
        w = fn * pio2_3t - ((t - r) - w);
        y0 = r - w;
      }
    }
  }
  y1 = (r - y0) - w;
  if (hx < 0) { remY0 = -y0; remY1 = -y1; return (0 - n) | 0; }
  remY0 = y0; remY1 = y1;
  return n;
}

// ── s_atan.c ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const atanhi: readonly number[] = [4.63647609000806093515e-01, 7.85398163397448278999e-01, 9.82793723247329054082e-01, 1.57079632679489655800e+00];
const atanlo: readonly number[] = [2.26987774529616870924e-17, 3.06161699786838301793e-17, 1.39033110312309984516e-17, 6.12323399573676603587e-17];
const aT: readonly number[] = [
  3.33333333333329318027e-01, -1.99999999998764832476e-01, 1.42857142725034663711e-01, -1.11111104054623557880e-01,
  9.09088713343650656196e-02, -7.69187620504482999495e-02, 6.66107313738753120669e-02, -5.83357013379057348645e-02,
  4.97687799461593236017e-02, -3.65315727442169155270e-02, 1.62858201153657823623e-02,
];
const huge = 1.0e300;

export function atan(xIn: number): number {
  let x = xIn;
  let id: number;
  const hx = hi(x);
  const ix = hx & 0x7fffffff;
  if (ix >= 0x44100000) {
    if (ix > 0x7ff00000 || (ix === 0x7ff00000 && lo(x) !== 0)) return x + x;
    return hx > 0 ? atanhi[3]! + atanlo[3]! : -atanhi[3]! - atanlo[3]!;
  }
  if (ix < 0x3fdc0000) {
    if (ix < 0x3e200000) { if (huge + x > one) return x; }
    id = -1;
  } else {
    x = fabs(x);
    if (ix < 0x3ff30000) {
      if (ix < 0x3fe60000) { id = 0; x = (2.0 * x - one) / (2.0 + x); }
      else { id = 1; x = (x - one) / (x + one); }
    } else {
      if (ix < 0x40038000) { id = 2; x = (x - 1.5) / (one + 1.5 * x); }
      else { id = 3; x = -1.0 / x; }
    }
  }
  let z = x * x;
  const w = z * z;
  const s1 = z * (aT[0]! + w * (aT[2]! + w * (aT[4]! + w * (aT[6]! + w * (aT[8]! + w * aT[10]!)))));
  const s2 = w * (aT[1]! + w * (aT[3]! + w * (aT[5]! + w * (aT[7]! + w * aT[9]!))));
  if (id < 0) return x - x * (s1 + s2);
  z = atanhi[id]! - ((x * (s1 + s2) - atanlo[id]!) - x);
  return hx < 0 ? -z : z;
}

// ── e_log.c ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const ln2_hi = 6.93147180369123816490e-01, ln2_lo = 1.90821492927058770002e-10, two54 = 1.80143985094819840000e+16,
  Lg1 = 6.666666666666735130e-01, Lg2 = 3.999999999940941908e-01, Lg3 = 2.857142874366239149e-01, Lg4 = 2.222219843214978396e-01,
  Lg5 = 1.818357216161805012e-01, Lg6 = 1.531383769920937332e-01, Lg7 = 1.479819860511658591e-01;
const zero = 0.0;

export function log(xIn: number): number {
  let x = xIn;
  let hfsq: number, f: number, s: number, z: number, R: number, w: number, t1: number, t2: number, dk: number;
  let k: number, hx: number, i: number, j: number;
  hx = hi(x);
  const lx = lo(x);
  k = 0;
  if (hx < 0x00100000) {
    if (((hx & 0x7fffffff) | lx) === 0) return -two54 / zero;
    if (hx < 0) return (x - x) / zero;
    k = (k - 54) | 0;
    x *= two54;
    hx = hi(x);
  }
  if (hx >= 0x7ff00000) return x + x;
  k = (k + ((hx >> 20) - 1023)) | 0;
  hx &= 0x000fffff;
  i = ((hx + 0x95f64) | 0) & 0x100000;
  x = withHi(x, hx | (i ^ 0x3ff00000));
  k = (k + (i >> 20)) | 0;
  f = x - 1.0;
  if ((0x000fffff & ((2 + hx) | 0)) < 3) {
    if (f === zero) {
      if (k === 0) return zero;
      dk = k;
      return dk * ln2_hi + dk * ln2_lo;
    }
    R = f * f * (0.5 - 0.33333333333333333 * f);
    if (k === 0) return f - R;
    dk = k;
    return dk * ln2_hi - ((R - dk * ln2_lo) - f);
  }
  s = f / (2.0 + f);
  dk = k;
  z = s * s;
  i = (hx - 0x6147a) | 0;
  w = z * z;
  j = (0x6b851 - hx) | 0;
  t1 = w * (Lg2 + w * (Lg4 + w * Lg6));
  t2 = z * (Lg1 + w * (Lg3 + w * (Lg5 + w * Lg7)));
  i |= j;
  R = t2 + t1;
  if (i > 0) {
    hfsq = 0.5 * f * f;
    if (k === 0) return f - (hfsq - s * (hfsq + R));
    return dk * ln2_hi - ((hfsq - (s * (hfsq + R) + dk * ln2_lo)) - f);
  }
  if (k === 0) return f - s * (f - R);
  return dk * ln2_hi - ((s * (f - R) - dk * ln2_lo) - f);
}

// ── e_exp.c ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const halF: readonly number[] = [0.5, -0.5];
const ln2HI: readonly number[] = [6.93147180369123816490e-01, -6.93147180369123816490e-01];
const ln2LO: readonly number[] = [1.90821492927058770002e-10, -1.90821492927058770002e-10];
const twom1000 = 9.33263618503218878990e-302, o_threshold = 7.09782712893383973096e+02, u_threshold = -7.45133219101941108420e+02,
  invln2 = 1.44269504088896338700e+00, P1 = 1.66666666666666019037e-01, P2 = -2.77777777770155933842e-03,
  P3 = 6.61375632143793436117e-05, P4 = -1.65339022054652515390e-06, P5 = 4.13813679705723846039e-08;

export function exp(xIn: number): number {
  let x = xIn;
  let y: number, hi_ = 0.0, lo_ = 0.0, c: number, t: number;
  let k = 0;
  let hx = hi(x) >>> 0;                                                  // C: unsigned hx
  const xsb = (hx >>> 31) & 1;
  hx &= 0x7fffffff;
  if (hx >= 0x40862e42) {
    if (hx >= 0x7ff00000) {
      if (((hx & 0xfffff) | lo(x)) !== 0) return x + x;
      return xsb === 0 ? x : 0.0;
    }
    if (x > o_threshold) return huge * huge;
    if (x < u_threshold) return twom1000 * twom1000;
  }
  if (hx > 0x3fd62e42) {
    if (hx < 0x3ff0a2b2) {
      hi_ = x - ln2HI[xsb]!;
      lo_ = ln2LO[xsb]!;
      k = (1 - xsb - xsb) | 0;
    } else {
      k = toInt32(invln2 * x + halF[xsb]!);
      t = k;
      hi_ = x - t * ln2HI[0]!;
      lo_ = t * ln2LO[0]!;
    }
    x = hi_ - lo_;
  } else if (hx < 0x3e300000) {
    if (huge + x > one) return one + x;
  } else {
    k = 0;
  }
  t = x * x;
  c = x - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  if (k === 0) return one - ((x * c) / (c - 2.0) - x);
  y = one - ((lo_ - (x * c) / (2.0 - c)) - hi_);
  if (k >= -1021) return withHi(y, (hi(y) + (k << 20)) | 0);
  y = withHi(y, (hi(y) + (((k + 1000) | 0) << 20)) | 0);
  return y * twom1000;
}

// ── e_pow.c ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const bp: readonly number[] = [1.0, 1.5];
const dp_h: readonly number[] = [0.0, 5.84962487220764160156e-01];
const dp_l: readonly number[] = [0.0, 1.35003920212974897128e-08];
const two = 2.0, two53 = 9007199254740992.0, tiny = 1.0e-300,
  L1 = 5.99999999999994648725e-01, L2 = 4.28571428578550184252e-01, L3 = 3.33333329818377432918e-01,
  L4 = 2.72728123808534006489e-01, L5 = 2.30660745775561754067e-01, L6 = 2.06975017800338417784e-01,
  lg2 = 6.93147180559945286227e-01, lg2_h = 6.93147182464599609375e-01, lg2_l = -1.90465429995776804525e-09,
  ovt = 8.0085662595372944372e-0017, cp = 9.61796693925975554329e-01, cp_h = 9.61796700954437255859e-01,
  cp_l = -7.02846165095275826516e-09, ivln2 = 1.44269504088896338700e+00, ivln2_h = 1.44269502162933349609e+00,
  ivln2_l = 1.92596299112661746887e-08;

export function pow(x: number, y: number): number {
  let z: number, ax: number, z_h: number, z_l: number, p_h: number, p_l: number;
  let y1: number, t1: number, t2: number, r: number, s: number, t: number, u: number, v: number, w: number;
  let i: number, j: number, k: number, yisint: number, n: number;
  let ix: number;

  const hx = hi(x), lx = lo(x);
  const hy = hi(y), ly = lo(y);
  ix = hx & 0x7fffffff;
  const iy = hy & 0x7fffffff;

  if ((iy | ly) === 0) return one;

  if (ix > 0x7ff00000 || (ix === 0x7ff00000 && lx !== 0) || iy > 0x7ff00000 || (iy === 0x7ff00000 && ly !== 0)) return x + y;

  yisint = 0;
  if (hx < 0) {
    if (iy >= 0x43400000) {
      yisint = 2;
    } else if (iy >= 0x3ff00000) {
      k = ((iy >> 20) - 0x3ff) | 0;
      if (k > 20) {
        j = (ly >>> (52 - k)) | 0;
        if (((j << (52 - k)) >>> 0) === ly) yisint = 2 - (j & 1);
      } else if (ly === 0) {
        j = iy >> (20 - k);
        if (((j << (20 - k)) | 0) === iy) yisint = 2 - (j & 1);
      }
    }
  }

  if (ly === 0) {
    if (iy === 0x7ff00000) {
      if ((((ix - 0x3ff00000) | 0) | lx) === 0) return y - y;
      if (ix >= 0x3ff00000) return hy >= 0 ? y : zero;
      return hy < 0 ? -y : zero;
    }
    if (iy === 0x3ff00000) return hy < 0 ? one / x : x;
    if (hy === 0x40000000) return x * x;
    if (hy === 0x3fe00000) {
      if (hx >= 0) return Math.sqrt(x);
    }
  }

  ax = fabs(x);
  if (lx === 0) {
    if (ix === 0x7ff00000 || ix === 0 || ix === 0x3ff00000) {
      z = ax;
      if (hy < 0) z = one / z;
      if (hx < 0) {
        if ((((ix - 0x3ff00000) | 0) | yisint) === 0) z = (z - z) / (z - z);
        else if (yisint === 1) z = -z;
      }
      return z;
    }
  }

  n = ((hx >> 31) + 1) | 0;

  if ((n | yisint) === 0) return (x - x) / (x - x);

  s = one;
  if ((n | ((yisint - 1) | 0)) === 0) s = -one;

  if (iy > 0x41e00000) {
    if (iy > 0x43f00000) {
      if (ix <= 0x3fefffff) return hy < 0 ? huge * huge : tiny * tiny;
      if (ix >= 0x3ff00000) return hy > 0 ? huge * huge : tiny * tiny;
    }
    if (ix < 0x3fefffff) return hy < 0 ? s * huge * huge : s * tiny * tiny;
    if (ix > 0x3ff00000) return hy > 0 ? s * huge * huge : s * tiny * tiny;
    t = ax - one;
    w = (t * t) * (0.5 - t * (0.3333333333333333333333 - t * 0.25));
    u = ivln2_h * t;
    v = t * ivln2_l - w * ivln2;
    t1 = u + v;
    t1 = withLo(t1, 0);
    t2 = v - (t1 - u);
  } else {
    let ss: number, s2: number, s_h: number, s_l: number, t_h: number, t_l: number;
    n = 0;
    if (ix < 0x00100000) { ax *= two53; n = (n - 53) | 0; ix = hi(ax); }
    n = (n + ((ix >> 20) - 0x3ff)) | 0;
    j = ix & 0x000fffff;
    ix = j | 0x3ff00000;
    if (j <= 0x3988e) k = 0;
    else if (j < 0xbb67a) k = 1;
    else { k = 0; n = (n + 1) | 0; ix = (ix - 0x00100000) | 0; }
    ax = withHi(ax, ix);

    u = ax - bp[k]!;
    v = one / (ax + bp[k]!);
    ss = u * v;
    s_h = ss;
    s_h = withLo(s_h, 0);
    t_h = fromWords((((ix >> 1) | 0x20000000) + 0x00080000 + (k << 18)) | 0, 0);
    t_l = ax - (t_h - bp[k]!);
    s_l = v * ((u - s_h * t_h) - s_h * t_l);
    s2 = ss * ss;
    r = s2 * s2 * (L1 + s2 * (L2 + s2 * (L3 + s2 * (L4 + s2 * (L5 + s2 * L6)))));
    r += s_l * (s_h + ss);
    s2 = s_h * s_h;
    t_h = 3.0 + s2 + r;
    t_h = withLo(t_h, 0);
    t_l = r - ((t_h - 3.0) - s2);
    u = s_h * t_h;
    v = s_l * t_h + t_l * ss;
    p_h = u + v;
    p_h = withLo(p_h, 0);
    p_l = v - (p_h - u);
    z_h = cp_h * p_h;
    z_l = cp_l * p_h + p_l * cp + dp_l[k]!;
    t = n;
    t1 = ((z_h + z_l) + dp_h[k]!) + t;
    t1 = withLo(t1, 0);
    t2 = z_l - (((t1 - t) - dp_h[k]!) - z_h);
  }

  y1 = y;
  y1 = withLo(y1, 0);
  p_l = (y - y1) * t1 + y * t2;
  p_h = y1 * t1;
  z = p_l + p_h;
  j = hi(z);
  i = lo(z) | 0;
  if (j >= 0x40900000) {
    if ((((j - 0x40900000) | 0) | i) !== 0) return s * huge * huge;
    if (p_l + ovt > z - p_h) return s * huge * huge;
  } else if ((j & 0x7fffffff) >= 0x4090cc00) {
    if ((((j - (0xc090cc00 | 0)) | 0) | i) !== 0) return s * tiny * tiny;
    if (p_l <= z - p_h) return s * tiny * tiny;
  }

  i = j & 0x7fffffff;
  k = ((i >> 20) - 0x3ff) | 0;
  n = 0;
  if (i > 0x3fe00000) {
    n = (j + (0x00100000 >> (k + 1))) | 0;
    k = (((n & 0x7fffffff) >> 20) - 0x3ff) | 0;
    t = fromWords(n & ~(0x000fffff >> k), 0);
    n = ((n & 0x000fffff) | 0x00100000) >> (20 - k);
    if (j < 0) n = (0 - n) | 0;
    p_h -= t;
  }
  t = p_l + p_h;
  t = withLo(t, 0);
  u = t * lg2_h;
  v = (p_l - (t - p_h)) * lg2 + t * lg2_l;
  z = u + v;
  w = v - (z - u);
  t = z * z;
  t1 = z - t * (P1 + t * (P2 + t * (P3 + t * (P4 + t * P5))));
  r = (z * t1) / (t1 - two) - (w + z * w);
  z = one - (r - z);
  j = hi(z);
  j = (j + (n << 20)) | 0;
  if ((j >> 20) <= 0) z = scalbn(z, n);
  else z = withHi(z, (hi(z) + (n << 20)) | 0);
  return s * z;
}

// ── s_scalbn.c ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const twom54 = 5.55111512312578270212e-17;

function scalbn(xIn: number, n: number): number {
  let x = xIn;
  let k: number, hx: number;
  hx = hi(x);
  const lx = lo(x) | 0;
  k = (hx & 0x7ff00000) >> 20;
  if (k === 0) {
    if ((lx | (hx & 0x7fffffff)) === 0) return x;
    x *= two54;
    hx = hi(x);
    k = (((hx & 0x7ff00000) >> 20) - 54) | 0;
    if (n < -50000) return tiny * x;
  }
  if (k === 0x7ff) return x + x;
  k = (k + n) | 0;
  if (k > 0x7fe) return huge * copysign(huge, x);
  if (k > 0) return withHi(x, (hx & 0x800fffff) | (k << 20));
  if (k <= -54) {
    if (n > 50000) return huge * copysign(huge, x);
    return tiny * copysign(tiny, x);
  }
  k = (k + 54) | 0;
  x = withHi(x, (hx & 0x800fffff) | (k << 20));
  return x * twom54;
}
