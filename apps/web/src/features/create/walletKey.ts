import { ed25519 } from "@noble/curves/ed25519.js";
import { decodeBase58, isAddress } from "../../app/address.ts";

// This flow adds human wallet signers. A program address or a small-order point cannot
// fill that role. Cache public keys only, since the live preview reads a row several times.
const signers = new Map<string, boolean>();
export function isWalletKey(text: string): boolean {
  if (!isAddress(text)) return false;
  const known = signers.get(text);
  if (known !== undefined) return known;
  let valid = false;
  try {
    const point = ed25519.Point.fromBytes(decodeBase58(text)!);
    valid = !point.isSmallOrder() && point.isTorsionFree();
  } catch { /* Off-curve address. */ }
  if (signers.size >= 64) signers.clear();
  signers.set(text, valid);
  return valid;
}
