/**
 * QR Code encoder for the squadron link: byte mode, error correction level M, versions 1 to 10
 * (up to 213 bytes), the mask with the lowest penalty. Pure; tested under `node --test`.
 *
 * Written from ISO/IEC 18004. The kit has no QR part yet (change request to D-03); until it lands
 * the S03 dialog draws this matrix.
 */

/** Per version: error-correction codewords per block, and the blocks as [count, data codewords]. */
const LEVEL_M: readonly { ec: number; blocks: readonly [number, number][] }[] = [
  { ec: 10, blocks: [[1, 16]] },
  { ec: 16, blocks: [[1, 28]] },
  { ec: 26, blocks: [[1, 44]] },
  { ec: 18, blocks: [[2, 32]] },
  { ec: 24, blocks: [[2, 43]] },
  { ec: 16, blocks: [[4, 27]] },
  { ec: 18, blocks: [[4, 31]] },
  { ec: 22, blocks: [[2, 38], [2, 39]] },
  { ec: 22, blocks: [[3, 36], [2, 37]] },
  { ec: 26, blocks: [[4, 43], [1, 44]] },
];

const ALIGN: readonly (readonly number[])[] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

export const MAX_BYTES = 213;

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] as number;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : (EXP[(LOG[a] as number) + (LOG[b] as number)] as number);
}

function generator(degree: number): number[] {
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(g.length + 1).fill(0);
    for (let j = 0; j < g.length; j++) {
      next[j] = (next[j] as number) ^ gfMul(g[j] as number, 1);
      next[j + 1] = (next[j + 1] as number) ^ gfMul(g[j] as number, EXP[i] as number);
    }
    g = next;
  }
  return g;
}

function remainder(data: readonly number[], degree: number): number[] {
  const g = generator(degree);
  const rem = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ (rem.shift() as number);
    rem.push(0);
    for (let i = 0; i < degree; i++) rem[i] = (rem[i] as number) ^ gfMul(g[i + 1] as number, factor);
  }
  return rem;
}

function dataCodewords(version: number): number {
  const m = LEVEL_M[version - 1] as (typeof LEVEL_M)[number];
  return m.blocks.reduce((s, [n, d]) => s + n * d, 0);
}

/** The smallest version that holds `length` bytes, or null past version 10. */
export function versionFor(length: number): number | null {
  for (let v = 1; v <= 10; v++) {
    const header = v <= 9 ? 12 : 20;
    if (header + 8 * length <= 8 * dataCodewords(v)) return v;
  }
  return null;
}

function bitsOf(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) push(b, 8);
  const capacity = dataCodewords(version) * 8;
  push(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
  return bits;
}

function codewords(bytes: Uint8Array, version: number): number[] {
  const bits = bitsOf(bytes, version);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  const m = LEVEL_M[version - 1] as (typeof LEVEL_M)[number];
  const dataBlocks: number[][] = [];
  const ecBlocks: number[][] = [];
  let at = 0;
  for (const [count, size] of m.blocks) {
    for (let i = 0; i < count; i++) {
      const block = data.slice(at, at + size);
      at += size;
      dataBlocks.push(block);
      ecBlocks.push(remainder(block, m.ec));
    }
  }
  const out: number[] = [];
  const longest = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < longest; i++) for (const b of dataBlocks) if (i < b.length) out.push(b[i] as number);
  for (let i = 0; i < m.ec; i++) for (const b of ecBlocks) out.push(b[i] as number);
  return out;
}

class Grid {
  readonly size: number;
  readonly dark: boolean[][];
  readonly fixed: boolean[][];
  constructor(version: number) {
    this.size = 17 + 4 * version;
    this.dark = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.fixed = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
  }
  set(x: number, y: number, value: boolean, fixed = true): void {
    (this.dark[y] as boolean[])[x] = value;
    if (fixed) (this.fixed[y] as boolean[])[x] = true;
  }
  get(x: number, y: number): boolean {
    return (this.dark[y] as boolean[])[x] as boolean;
  }
}

function finder(g: Grid, cx: number, cy: number): void {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= g.size || y >= g.size) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      g.set(x, y, d !== 2 && d !== 4);
    }
  }
}

function alignment(g: Grid, cx: number, cy: number): void {
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) g.set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
}

function formatBits(mask: number): number {
  const data = (0b00 << 3) | mask; // level M
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormat(g: Grid, mask: number): void {
  const bits = formatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) !== 0;
  for (let i = 0; i <= 5; i++) g.set(8, i, bit(i));
  g.set(8, 7, bit(6));
  g.set(8, 8, bit(7));
  g.set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) g.set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) g.set(g.size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) g.set(8, g.size - 15 + i, bit(i));
  g.set(8, g.size - 8, true);
}

function drawVersion(g: Grid, version: number): void {
  if (version < 7) return;
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const on = ((bits >>> i) & 1) !== 0;
    const a = g.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    g.set(a, b, on);
    g.set(b, a, on);
  }
}

function maskBit(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0: return (x + y) % 2 === 0;
    case 1: return y % 2 === 0;
    case 2: return x % 3 === 0;
    case 3: return (x + y) % 3 === 0;
    case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
    case 5: return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6: return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default: return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function penalty(g: Grid): number {
  const n = g.size;
  let score = 0;
  const line = (at: (i: number) => boolean): void => {
    let run = 1;
    for (let i = 1; i < n; i++) {
      if (at(i) === at(i - 1)) {
        run++;
      } else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    if (run >= 5) score += 3 + (run - 5);
    for (let i = 0; i + 11 <= n; i++) {
      const w = Array.from({ length: 11 }, (_, k) => (at(i + k) ? "1" : "0")).join("");
      if (w === "10111010000" || w === "00001011101") score += 40;
    }
  };
  for (let y = 0; y < n; y++) line((i) => g.get(i, y));
  for (let x = 0; x < n; x++) line((i) => g.get(x, i));
  for (let y = 0; y + 1 < n; y++) {
    for (let x = 0; x + 1 < n; x++) {
      const c = g.get(x, y);
      if (c === g.get(x + 1, y) && c === g.get(x, y + 1) && c === g.get(x + 1, y + 1)) score += 3;
    }
  }
  let dark = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (g.get(x, y)) dark++;
  const total = n * n;
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

export interface QrOptions {
  /** Force a mask (0 to 7) instead of the lowest penalty. For tests. */
  mask?: number;
}

/** The module matrix of `text` (UTF-8), `true` = dark. Throws past 213 bytes. */
export function qrMatrix(text: string, options: QrOptions = {}): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const version = versionFor(bytes.length);
  if (version === null) throw new RangeError(`A QR code here holds at most ${MAX_BYTES} bytes`);
  const g = new Grid(version);
  const n = g.size;
  for (let i = 0; i < n; i++) {
    g.set(6, i, i % 2 === 0);
    g.set(i, 6, i % 2 === 0);
  }
  finder(g, 3, 3);
  finder(g, n - 4, 3);
  finder(g, 3, n - 4);
  const centres = ALIGN[version - 1] as readonly number[];
  for (const cy of centres) {
    for (const cx of centres) {
      const onFinder = (cx === 6 && cy === 6) || (cx === 6 && cy === n - 7) || (cx === n - 7 && cy === 6);
      if (!onFinder) alignment(g, cx, cy);
    }
  }
  drawFormat(g, 0);
  drawVersion(g, version);

  const data = codewords(bytes, version);
  const bits: boolean[] = [];
  for (const cw of data) for (let i = 7; i >= 0; i--) bits.push(((cw >>> i) & 1) !== 0);
  let k = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let v = 0; v < n; v++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? n - 1 - v : v;
        if (!(g.fixed[y] as boolean[])[x]) {
          g.set(x, y, k < bits.length ? (bits[k] as boolean) : false, false);
          k++;
        }
      }
    }
  }

  const apply = (mask: number): void => {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) if (!(g.fixed[y] as boolean[])[x] && maskBit(mask, x, y)) g.set(x, y, !g.get(x, y), false);
    }
  };
  let best = options.mask ?? 0;
  if (options.mask === undefined) {
    let lowest = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      apply(mask);
      drawFormat(g, mask);
      const p = penalty(g);
      if (p < lowest) {
        lowest = p;
        best = mask;
      }
      apply(mask);
    }
  }
  apply(best);
  drawFormat(g, best);
  return g.dark;
}
