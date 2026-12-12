import { ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { signingLookupTable } from "@opensquadron/solana";
import { JUPITER_AGGREGATOR_PROGRAM_ID } from "@opensquadron/swap";
import { SOL, USDC } from "../model.ts";
import { loadQuote, verified } from "../quote.ts";
import type { SiteRequest } from "../site.ts";
import { fixture } from "./fixture.ts";

export const holdings = [{ asset: USDC, raw: "12230000000" }, { asset: SOL, raw: "7000000000" }];

export interface PacketOptions {
  routed?: boolean;
  sample?: Parameters<typeof fixture>[3];
  reverse?: boolean;
  legacy?: boolean;
  budget?: boolean;
  out?: bigint;
  edit?: (instructions: TransactionInstruction[]) => void;
}

// Local anonymous samples. The fixture site has no access to a member key.
export async function packet(options: PacketOptions = {}) {
  const bank = fixture(options.routed, undefined, options.reverse, options.sample);
  const { rpc, input, client, vault, multisig } = bank;
  const { built } = await loadQuote(rpc, input, client);
  const ids = built.plan.lookupTables;
  const lookup = ids.length && !options.legacy ? await verified(rpc, ids) : null;
  const tables = lookup ? ids.map((id, i) => signingLookupTable(lookup.accounts[i], id)) : [];
  const instructions = built.plan.instructions.map(ix => new TransactionInstruction({
    programId: new PublicKey(ix.programId), data: Buffer.from(ix.dataB64, "base64"),
    keys: ix.keys.map(k => ({ ...k, pubkey: new PublicKey(k.pubkey) })),
  }));
  if (options.out !== undefined) instructions.find(i => i.programId.toBase58() === JUPITER_AGGREGATOR_PROGRAM_ID)!
    .data.writeBigUInt64LE(options.out, options.routed ? 17 : 16);
  if (options.budget) instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 500_000 }));
  options.edit?.(instructions);
  const message = new TransactionMessage({ payerKey: new PublicKey(vault), instructions, recentBlockhash: multisig });
  const tx = new VersionedTransaction(options.legacy ? message.compileToLegacyMessage() : message.compileToV0Message(tables));
  const transaction = Buffer.from(tx.serialize()).toString("base64");
  const grant = { current: true };
  const request: SiteRequest = { multisig, vaultIndex: 0, vaultAddress: vault, origin: "https://trade.example",
    transaction, receivedAt: Date.now(), isCurrent: () => grant.current };
  return { bank, request, tx, built, grant };
}
