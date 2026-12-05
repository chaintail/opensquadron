/**
 * Strict RFC 8032 Ed25519 signature verification in pure TypeScript (no Node built-ins or WebCrypto
 * dependency, so it works identically in every browser context and under `node --test`).
 *
 * Enforces canonical S < L, canonical y < p for A and R, rejects x = 0 with sign bit 1, rejects
 * low-order/identity public keys (8*A == identity), and checks the exact cofactorless equation
 * [S]B == R + [k]A in projective coordinates.
 */

const MASK64 = 0xffff_ffff_ffff_ffffn;

const SHA512_IV: readonly bigint[] = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];

const SHA512_K: readonly bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

/** FIPS 180-4 SHA-512 over arbitrary byte arrays. */
export function sha512(input: Uint8Array): Uint8Array {
  const len = input.length;
  const padLen = ((112 - ((len + 1) % 128)) + 128) % 128;
  const padded = new Uint8Array(len + 1 + padLen + 16);
  padded.set(input, 0);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const bitLen = BigInt(len) * 8n;
  view.setBigUint64(padded.length - 16, bitLen >> 64n, false);
  view.setBigUint64(padded.length - 8, bitLen & MASK64, false);

  let h0 = SHA512_IV[0]!;
  let h1 = SHA512_IV[1]!;
  let h2 = SHA512_IV[2]!;
  let h3 = SHA512_IV[3]!;
  let h4 = SHA512_IV[4]!;
  let h5 = SHA512_IV[5]!;
  let h6 = SHA512_IV[6]!;
  let h7 = SHA512_IV[7]!;

  const w = new Array<bigint>(80);
  for (let offset = 0; offset < padded.length; offset += 128) {
    for (let i = 0; i < 16; i++) w[i] = view.getBigUint64(offset + i * 8, false);
    for (let i = 16; i < 80; i++) {
      const s0 = rotr64(w[i - 15]!, 1n) ^ rotr64(w[i - 15]!, 8n) ^ (w[i - 15]! >> 7n);
      const s1 = rotr64(w[i - 2]!, 19n) ^ rotr64(w[i - 2]!, 61n) ^ (w[i - 2]! >> 6n);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) & MASK64;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 80; i++) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const temp1 = (h + S1 + ch + SHA512_K[i]! + w[i]!) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }

    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i++) outView.setBigUint64(i * 8, hs[i]!, false);
  return out;
}

const P = (1n << 255n) - 19n;
const L = (1n << 252n) + 27742317777372353535851937790883648493n;

function mod(a: bigint, m = P): bigint {
  const r = a % m;
  return r >= 0n ? r : r + m;
}

function modPow(base: bigint, exp: bigint, m = P): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function modInv(a: bigint, m = P): bigint {
  return modPow(a, m - 2n, m);
}

const D = mod(-121665n * modInv(121666n, P), P);
const SQRT_M1 = modPow(2n, (P - 1n) / 4n, P);

interface ExtPoint {
  X: bigint;
  Y: bigint;
  Z: bigint;
  T: bigint;
}

const IDENTITY: ExtPoint = { X: 0n, Y: 1n, Z: 1n, T: 0n };

/** Unified complete addition on twisted Edwards curve a = -1 (also valid for doubling). */
function addPoint(p1: ExtPoint, p2: ExtPoint): ExtPoint {
  const A = mod((p1.Y - p1.X) * (p2.Y - p2.X));
  const B = mod((p1.Y + p1.X) * (p2.Y + p2.X));
  const C = mod(2n * D * p1.T * p2.T);
  const D_ = mod(2n * p1.Z * p2.Z);
  const E = mod(B - A);
  const F = mod(D_ - C);
  const G = mod(D_ + C);
  const H = mod(B + A);
  return { X: mod(E * F), Y: mod(G * H), Z: mod(F * G), T: mod(E * H) };
}

function scalarMul(point: ExtPoint, scalar: bigint): ExtPoint {
  let acc = IDENTITY;
  let addend = point;
  let k = scalar;
  while (k > 0n) {
    if ((k & 1n) === 1n) acc = addPoint(acc, addend);
    addend = addPoint(addend, addend);
    k >>= 1n;
  }
  return acc;
}

function isIdentity(p: ExtPoint): boolean {
  return mod(p.X) === 0n && mod(p.Y - p.Z) === 0n;
}

function equalPoint(a: ExtPoint, b: ExtPoint): boolean {
  return mod(a.X * b.Z - b.X * a.Z) === 0n && mod(a.Y * b.Z - b.Y * a.Z) === 0n;
}

function decodePoint(bytes: Uint8Array): ExtPoint | null {
  if (bytes.length !== 32) return null;
  const sign = (bytes[31]! >> 7) & 1;
  let y = 0n;
  for (let i = 31; i >= 0; i--) {
    y = (y << 8n) | BigInt(i === 31 ? bytes[i]! & 0x7f : bytes[i]!);
  }
  if (y >= P) return null;
  const y2 = mod(y * y);
  const u = mod(y2 - 1n);
  const v = mod(D * y2 + 1n);
  const v3 = mod(mod(v * v) * v);
  const v7 = mod(mod(v3 * v3) * v);
  let x = mod(mod(u * v3) * modPow(mod(u * v7), (P - 5n) / 8n, P));
  const vx2 = mod(v * mod(x * x));
  if (vx2 !== u) {
    if (vx2 === mod(-u)) x = mod(x * SQRT_M1);
    else return null;
  }
  if (x === 0n && sign === 1) return null;
  if (Number(x & 1n) !== sign) x = mod(-x);
  return { X: x, Y: y, Z: 1n, T: mod(x * y) };
}

function leToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) out = (out << 8n) | BigInt(bytes[i]!);
  return out;
}

const BASE_POINT: ExtPoint = (() => {
  const by = mod(4n * modInv(5n, P));
  const encoded = new Uint8Array(32);
  let v = by;
  for (let i = 0; i < 32; i++) {
    encoded[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  const p = decodePoint(encoded);
  if (!p) throw new Error("Failed to derive Ed25519 base point");
  return p;
})();

/**
 * Verifies a 64-byte Ed25519 signature against `message` and a 32-byte `publicKey`.
 * Rejects non-canonical encodings, malleated S >= L, and low-order/identity public keys.
 */
export function verifyEd25519(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64 || publicKey.length !== 32) return false;
  const rBytes = signature.subarray(0, 32);
  const sBytes = signature.subarray(32, 64);
  const s = leToBigInt(sBytes);
  if (s >= L) return false;
  const aPoint = decodePoint(publicKey);
  if (!aPoint) return false;
  // Reject identity and all 8 low-order torsion points.
  const a2 = addPoint(aPoint, aPoint);
  const a4 = addPoint(a2, a2);
  const a8 = addPoint(a4, a4);
  if (isIdentity(a8)) return false;
  const rPoint = decodePoint(rBytes);
  if (!rPoint) return false;

  const hInput = new Uint8Array(64 + message.length);
  hInput.set(rBytes, 0);
  hInput.set(publicKey, 32);
  hInput.set(message, 64);
  const k = leToBigInt(sha512(hInput)) % L;

  const lhs = scalarMul(BASE_POINT, s);
  const rhs = addPoint(rPoint, scalarMul(aPoint, k));
  return equalPoint(lhs, rhs);
}
