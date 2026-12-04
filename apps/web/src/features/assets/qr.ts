/**
 * QR code encoder for the receive sheet: byte mode, error correction level M, versions 1 to 6
 * (up to 106 bytes), which holds any Solana address. Bridged here until the kit carries a QR part
 * (change request to D-03). Pure; tested against matrices from an independent encoder.
 */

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

const mul = (a: number, b: number): number => (a === 0 || b === 0 ? 0 : (EXP[(LOG[a] as number) + (LOG[b] as number)] as number));

function generator(degree: number): number[] {
  let g = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(g.length + 1).fill(0);
    g.forEach((c, j) => {
      next[j] = (next[j] as number) ^ c;
      next[j + 1] = (next[j + 1] as number) ^ mul(c, EXP[i] as number);
    });
    g = next;
  }
  return g;
}

function remainder(data: number[], degree: number): number[] {
  const g = generator(degree);
  const r = new Array<number>(degree).fill(0);
  for (const d of data) {
    const factor = d ^ (r.shift() as number);
    r.push(0);
    for (let i = 0; i < degree; i++) r[i] = (r[i] as number) ^ mul(g[i + 1] as number, factor);
  }
  return r;
}

/** Level M: error-correction codewords per block, blocks, data codewords per block. */
const VERSIONS: { ec: number; blocks: number; data: number; align: number[] }[] = [
  { ec: 10, blocks: 1, data: 16, align: [] },
  { ec: 16, blocks: 1, data: 28, align: [6, 18] },
  { ec: 26, blocks: 1, data: 44, align: [6, 22] },
  { ec: 18, blocks: 2, data: 32, align: [6, 26] },
  { ec: 24, blocks: 2, data: 43, align: [6, 30] },
  { ec: 16, blocks: 4, data: 27, align: [6, 34] },
];

function bits(value: number, length: number, out: number[]): void {
  for (let i = length - 1; i >= 0; i--) out.push((value >>> i) & 1);
}

function codewords(bytes: Uint8Array, v: { ec: number; blocks: number; data: number }): number[] {
  const capacity = v.blocks * v.data;
  const b: number[] = [];
  bits(0b0100, 4, b);
  bits(bytes.length, 8, b);
  for (const x of bytes) bits(x, 8, b);
  bits(0, Math.min(4, capacity * 8 - b.length), b);
  while (b.length % 8) b.push(0);
  const words: number[] = [];
  for (let i = 0; i < b.length; i += 8) words.push(parseInt(b.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; words.length < capacity; pad ^= 0xec ^ 0x11) words.push(pad);
  const blocks: number[][] = [];
  for (let i = 0; i < v.blocks; i++) blocks.push(words.slice(i * v.data, (i + 1) * v.data));
  const ecs = blocks.map((d) => remainder(d, v.ec));
  const out: number[] = [];
  for (let i = 0; i < v.data; i++) for (const d of blocks) out.push(d[i] as number);
  for (let i = 0; i < v.ec; i++) for (const e of ecs) out.push(e[i] as number);
  return out;
}

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function formatBits(mask: number): number {
  const data = (0b00 << 3) | mask; // level M
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function penalty(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  const runs = (line: boolean[]) => {
    let s = 0;
    let run = 1;
    for (let i = 1; i < n; i++) {
      if (line[i] === line[i - 1]) run++;
      else {
        if (run >= 5) s += run - 2;
        run = 1;
      }
    }
    if (run >= 5) s += run - 2;
    const str = line.map((x) => (x ? "1" : "0")).join("");
    for (const pat of ["10111010000", "00001011101"]) {
      for (let i = str.indexOf(pat); i !== -1; i = str.indexOf(pat, i + 1)) s += 40;
    }
    return s;
  };
  for (let i = 0; i < n; i++) {
    score += runs(m[i] as boolean[]);
    score += runs(m.map((row) => row[i] as boolean));
  }
  for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
    const x = m[r]?.[c];
    if (x === m[r]?.[c + 1] && x === m[r + 1]?.[c] && x === m[r + 1]?.[c + 1]) score += 3;
  }
  const dark = m.flat().filter(Boolean).length;
  score += Math.floor(Math.abs((dark * 20) / (n * n) - 10)) * 10;
  return score;
}

/** Rows of modules, true for dark. Throws when the text does not fit version 6. */
export function qrMatrix(text: string, forceMask?: number): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const vi = VERSIONS.findIndex((v) => v.blocks * v.data - 2 >= bytes.length);
  const v = VERSIONS[vi];
  if (!v) throw new RangeError("Text is too long for the receive code");
  const n = 21 + 4 * vi;
  const cells: (boolean | null)[][] = Array.from({ length: n }, () => new Array<boolean | null>(n).fill(null));
  const set = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && c >= 0 && r < n && c < n) (cells[r] as (boolean | null)[])[c] = dark;
  };
  const finder = (r0: number, c0: number) => {
    for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) {
      const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
      set(r0 + r, c0 + c, r >= 0 && r <= 6 && c >= 0 && c <= 6 && ring !== 2);
    }
  };
  finder(0, 0);
  finder(0, n - 7);
  finder(n - 7, 0);
  for (let i = 8; i < n - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const r of v.align) for (const c of v.align) {
    if ((r === 6 && c === 6) || (r === 6 && c === (v.align[v.align.length - 1] as number)) || (c === 6 && r === (v.align[v.align.length - 1] as number))) continue;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
  }
  set(n - 8, 8, true); // the fixed dark module
  const reserved = cells.map((row) => row.map((x) => x !== null));
  for (let i = 0; i < 9; i++) {
    (reserved[8] as boolean[])[i] = true;
    (reserved[i] as boolean[])[8] = true;
  }
  for (let i = 0; i < 8; i++) {
    (reserved[8] as boolean[])[n - 1 - i] = true;
    (reserved[n - 1 - i] as boolean[])[8] = true;
  }

  const data: number[] = [];
  for (const w of codewords(bytes, v)) bits(w, 8, data);
  const place = (mask: number): boolean[][] => {
    const m = cells.map((row) => row.map((x) => x === true));
    let i = 0;
    let up = true;
    for (let c = n - 1; c > 0; c -= 2) {
      if (c === 6) c--;
      for (let k = 0; k < n; k++) {
        const r = up ? n - 1 - k : k;
        for (const cc of [c, c - 1]) {
          if ((reserved[r] as boolean[])[cc]) continue;
          const bit = (data[i++] ?? 0) === 1;
          (m[r] as boolean[])[cc] = bit !== (MASKS[mask] as (r: number, c: number) => boolean)(r, cc);
        }
      }
      up = !up;
    }
    const f = formatBits(mask);
    const bit = (k: number) => ((f >>> k) & 1) === 1;
    for (let k = 0; k < 15; k++) {
      const a = k < 6 ? [k, 8] : k < 8 ? [k + 1, 8] : k === 8 ? [8, 7] : [8, 14 - k];
      const b = k < 8 ? [8, n - 1 - k] : [n - 15 + k, 8];
      (m[a[0] as number] as boolean[])[a[1] as number] = bit(k);
      (m[b[0] as number] as boolean[])[b[1] as number] = bit(k);
    }
    return m;
  };
  if (forceMask !== undefined) return place(forceMask);
  let best = place(0);
  let bestScore = penalty(best);
  for (let mask = 1; mask < 8; mask++) {
    const m = place(mask);
    const s = penalty(m);
    if (s < bestScore) {
      best = m;
      bestScore = s;
    }
  }
  return best;
}
