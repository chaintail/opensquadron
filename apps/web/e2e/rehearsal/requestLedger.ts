/** A real second Squads vault on the same throwaway ledger. No app URI or amount helpers. */
import assert from "node:assert/strict";
import { SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { getVaultPda } from "@sqds/multisig";
import { fundVaultUsdc, setupMultisig, USDC } from "@opensquadron/testkit";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";
import { sourceLedger } from "./sourceLedger.ts";

export type Asset = "USDC" | "SOL";

export function requestLedger(chain: RehearsalChainFixture, receiving?: { index: number; prior: bigint | null }) {
  const { svm, squad } = chain;
  const requester = setupMultisig(svm);
  const prior = receiving?.prior ?? null;
  const vault = receiving ? getVaultPda({ multisigPda: requester.multisigPda, index: receiving.index })[0] : requester.vaultPda;
  assert(!vault.equals(squad.vaultPda));
  assert(!requester.member.publicKey.equals(chain.voter1.publicKey));
  svm.airdrop(vault, 20_000_000n);
  if (prior !== null) fundVaultUsdc(svm, { ...requester, vaultPda: vault }, prior);
  const ledger = sourceLedger(chain, vault, prior);
  const owner = vault.toBase58();
  const destination = getAssociatedTokenAddressSync(USDC, vault, true);
  const balances = () => [vault, squad.vaultPda].map(key => svm.getAccount(key)!.lamports);
  const before = balances();
  const expected = {
    SOL: SystemProgram.transfer({ fromPubkey: squad.vaultPda, toPubkey: vault, lamports: 1n }),
    USDC: createTransferCheckedInstruction(ledger.source, USDC, destination, squad.vaultPda, 1_000_001n, 6),
  };
  function amount(asset: Asset) { return asset === "USDC" ? "1.000001" : "0.000000001"; }
  function request(asset: Asset) {
    return "solana:" + owner + "?amount=" + amount(asset) + (asset === "USDC" ? "&spl-token=" + USDC.toBase58() : "");
  }
  // Compare the transfer in the reviewed inner simulation to a fixed SDK vector, including
  // all raw units and accounts. The signed token proposal is separately pinned in sourceLedger.
  function matchesSimulation(wire: string, asset: Asset) {
    const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
    const message = TransactionMessage.decompile(tx.message);
    const instruction = expected[asset];
    const matches = message.instructions.filter(ix => ix.programId.equals(instruction.programId));
    const ix = matches[0];
    return message.payerKey.equals(chain.voter1.publicKey) && matches.length === 1 && !!ix &&
      Buffer.from(ix.data).equals(instruction.data) && ix.keys.length === instruction.keys.length &&
      ix.keys.every((meta, i) => meta.pubkey.equals(instruction.keys[i]!.pubkey));
  }
  function check(proposed: boolean) {
    ledger.check(proposed);
    assert.deepEqual(balances(), before);
    if (prior === null) assert(!svm.getAccount(destination), "Proposal creation must not create the token account");
  }
  return { ledger, requester, owner, destination, amount, request, matchesSimulation, check, prior, vault };
}

export type RequestLedger = ReturnType<typeof requestLedger>;
