/** Disposable LiteSVM proof. Only the controller holds signing keys. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ComputeBudgetProgram, Keypair, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction,
  getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as sqds from "@sqds/multisig";
import { fundVaultUsdc, tokenAmount, TOKEN, USDC } from "@opensquadron/testkit";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";
import { supplyMarketAccounts } from "./creationLedger.ts";

export const initial = 4_000_000n;
const separate = 8_000_000n;

export function sourceLedger(chain: RehearsalChainFixture, requestVault?: PublicKey, prior: bigint | null = null) {
  assert(prior === null || !!requestVault);
  const { svm, squad, voter1 } = chain;
  assert(svm.inner.getSigverify());
  const { multisigPda, vaultPda } = squad;
  const creator = voter1.publicKey;
  const source = fundVaultUsdc(svm, squad, initial);
  assert(source.equals(getAssociatedTokenAddressSync(USDC, vaultPda, true)));
  const other = Keypair.generate().publicKey;
  const account = svm.getAccount(source)!;
  assert(account.owner.equals(TOKEN) && account.data[108] === 1);
  assert(account.data.subarray(32, 64).equals(vaultPda.toBuffer()));
  assert(!svm.getAccount(other));
  // Same mint, authority and program. A larger balance exists outside the associated account.
  const data = Buffer.from(account.data);
  data.writeBigUInt64LE(separate, 64);
  svm.setAccount(other, { ...account, data });
  supplyMarketAccounts(chain);
  const index = BigInt(chain.proposalIndex) + 1n;
  const [transaction] = sqds.getTransactionPda({ multisigPda, index });
  const [proposal] = sqds.getProposalPda({ multisigPda, transactionIndex: index });
  const recipients = requestVault ? [
    { key: requestVault, amount: "1.000001", raw: 1_000_001n },
  ] : [
    { key: chain.recipient, amount: "2", raw: 2_000_000n },
    { key: Keypair.generate().publicKey, amount: "1.000001", raw: 1_000_001n },
  ];
  // Rebuild the complete expected inner and outer messages independently of the app.
  const transfers = recipients.flatMap(({ key, raw }) => {
    const destination = getAssociatedTokenAddressSync(USDC, key, !!requestVault);
    return [
      ...(prior === null ? [createAssociatedTokenAccountIdempotentInstruction(vaultPda, destination, key, USDC)] : []),
      createTransferCheckedInstruction(source, USDC, destination, vaultPda, raw, 6),
    ];
  });
  const transactionMessage = new TransactionMessage({
    payerKey: vaultPda, recentBlockhash: PublicKey.default.toBase58(), instructions: transfers,
  });
  const expected = new TransactionMessage({
    payerKey: creator, recentBlockhash: svm.latestBlockhash(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000n }),
      sqds.instructions.vaultTransactionCreate({ multisigPda, transactionIndex: index, creator, rentPayer: creator,
        vaultIndex: 0, ephemeralSigners: 0, transactionMessage, addressLookupTableAccounts: [] }),
      sqds.instructions.proposalCreate({ multisigPda, transactionIndex: index, creator, rentPayer: creator }),
    ],
  }).compileToV0Message();
  function inspect(base64: string, signed = false) {
    const bytes = Buffer.from(base64, "base64");
    const tx = VersionedTransaction.deserialize(bytes);
    assert(bytes.toString("base64") === base64 && bytes.equals(tx.serialize()), "Noncanonical packet");
    assert(Buffer.from(expected.serialize()).equals(tx.message.serialize()), "Unexpected payment proposal");
    assert.equal(tx.signatures.length, 1);
    if (signed) assert(ed25519.verify(tx.signatures[0]!, expected.serialize(), creator.toBytes(), { zip215: false }));
    else assert(tx.signatures[0]!.every(byte => byte === 0), "Expected an unsigned packet");
    return createHash("sha256").update(bytes).digest("hex");
  }
  function check(created: boolean, expectedBalance = initial) {
    assert(svm.inner.getSigverify());
    assert.equal(tokenAmount(svm, source), expectedBalance);
    assert.equal(tokenAmount(svm, other), separate);
    for (const { key } of recipients) assert.equal(tokenAmount(svm, getAssociatedTokenAddressSync(USDC, key, !!requestVault)), prior);
    const [ms] = sqds.accounts.Multisig.deserialize(svm.getAccount(multisigPda)!.data);
    assert.equal(ms.transactionIndex.toString(), String(created ? index : index - 1n));
    if (!created) {
      assert(!svm.getAccount(proposal) && !svm.getAccount(transaction));
      return;
    }
    const [p] = sqds.accounts.Proposal.deserialize(svm.getAccount(proposal)!.data);
    assert.equal(p.status.__kind, "Active");
    assert.equal(p.approved.length + p.rejected.length + p.cancelled.length, 0);
    const [tx] = sqds.accounts.VaultTransaction.deserialize(svm.getAccount(transaction)!.data);
    assert(tx.creator.equals(creator) && tx.multisig.equals(multisigPda) && tx.vaultIndex === 0);
    const { accountKeys, instructions, addressTableLookups } = tx.message;
    assert(!accountKeys.some(key => key.equals(other)));
    assert.equal(addressTableLookups.length, 0);
    assert.equal(instructions.length, transfers.length);
    for (const [i, ix] of instructions.entries()) {
      assert(accountKeys[ix.programIdIndex]!.equals(transfers[i]!.programId));
      assert(Buffer.from(ix.data).equals(transfers[i]!.data));
      assert.deepEqual(Array.from(ix.accountIndexes, j => accountKeys[j]!.toBase58()),
        transfers[i]!.keys.map(k => k.pubkey.toBase58()));
    }
  }
  check(false);
  return { chain, source, other, index, recipients, expected, inspect, check };
}

export type SourceLedger = ReturnType<typeof sourceLedger>;
