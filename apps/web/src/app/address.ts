/**
 * Solana address checks and the short form used in the shell. Pure; tested under `node --test`.
 */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX: ReadonlyMap<string, number> = new Map([...ALPHABET].map((c, i) => [c, i]));

/** Decodes base58. Returns null on a character outside the alphabet. */
export function decodeBase58(text: string): Uint8Array | null {
  const bytes: number[] = [];
  for (const char of text) {
    const digit = INDEX.get(char);
    if (digit === undefined) return null;
    let carry = digit;
    for (let i = 0; i < bytes.length; i++) {
      carry += (bytes[i] as number) * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const char of text) {
    if (char !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

/** True for a base58 string that decodes to exactly 32 bytes. */
export function isAddress(text: string): boolean {
  if (text.length < 32 || text.length > 44) return false;
  const bytes = decodeBase58(text);
  return bytes !== null && bytes.length === 32;
}

/** `7xKX…gAsU`: the first and last four characters, for labels only. Full keys are shown where they are verified. */
export function shortAddress(address: string): string {
  return address.length <= 10 ? address : `${address.slice(0, 4)}…${address.slice(-4)}`;
}

/**
 * The name a token is shown by: its symbol when the read names one, SOL for native SOL, otherwise
 * the short mint address, so a signer always sees which token moves.
 */
export function assetLabel(asset: { mint: string; symbol?: string | undefined }): string {
  if (asset.symbol) return asset.symbol;
  return asset.mint === "SOL" ? "SOL" : shortAddress(asset.mint);
}
