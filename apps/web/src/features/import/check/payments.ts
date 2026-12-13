/** Unsigned, ordered local examples. The direct transfer and both token accounts share a vault payer. */
import { PublicKey } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { transferMessage } from "./transfer.ts";
import vector from "./site-payments.json" with { type: "json" };

export const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const [native, first, second] = vector.payments.map(p => p.recipient) as [string, string, string, string];

export function mixedPayments(vault: string, version: "legacy" | "v0" = "v0") {
  const payer = new PublicKey(vault);
  const asset = new PublicKey(mint);
  const source = getAssociatedTokenAddressSync(asset, payer, true);
  const targets = [first, second].map(key => getAssociatedTokenAddressSync(asset, new PublicKey(key), true));
  const create = (i: number, owner: string) => createAssociatedTokenAccountIdempotentInstruction(payer, targets[i]!, new PublicKey(owner), asset);
  const pay = (i: number, raw: bigint) => createTransferCheckedInstruction(source, asset, targets[i]!, payer, raw, 6);
  const message = transferMessage({
    vault, version, to: native, lamports: 123_456_789n,
    extra: [create(0, first), pay(0, 1_000_001n), create(1, second), pay(1, 2_999_999n), pay(0, 1n)],
  });
  return { message, source: source.toBase58(), targets: targets.map(t => t.toBase58()) };
}
