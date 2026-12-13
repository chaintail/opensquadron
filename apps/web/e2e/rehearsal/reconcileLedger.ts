/** Independent raw ledger checks for the request, votes and execution. */
import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type Connection, type MessageV0 } from "@solana/web3.js";
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as sqds from "@sqds/multisig";
import { SQUADS, TOKEN, USDC, shimConnection, tokenAmount } from "@opensquadron/testkit";
import { encodeBase58 } from "../support/wallet.ts";
import { type RehearsalChainFixture } from "./litesvm-rpc.ts";
import { LocalHistory } from "./localHistory.ts";
import { requestLedger } from "./requestLedger.ts";

export const units = 1_000_001n;
export const existing = 2_654_320n;
export type Step = "requested" | "created" | "voted" | "approved" | "executed";

export function reconciliation(chain: RehearsalChainFixture, history: LocalHistory, funded: boolean) {
  const run = requestLedger(chain, { index: 7, prior: funded ? existing : null });
  const { requester, destination, vault, ledger, prior } = run;
  const { svm, voter1, voter2, squad: { multisigPda, vaultPda } } = chain;
  const receiver = requester.multisigPda.toBase58();
  const [seven] = PublicKey.findProgramAddressSync([
    Buffer.from("multisig"), requester.multisigPda.toBuffer(), Buffer.from("vault"), Buffer.of(7),
  ], SQUADS.program);
  assert(vault.equals(seven) && !vault.equals(requester.vaultPda));
  assert(getAssociatedTokenAddressSync(USDC, seven, true).equals(destination));
  assert.equal(new Set([requester.member, voter1, voter2].map(k => k.publicKey.toBase58())).size, 3);
  const [proposal] = sqds.getProposalPda({ multisigPda, transactionIndex: ledger.index });
  const [transaction] = sqds.getTransactionPda({ multisigPda, index: ledger.index });
  const transfer = createTransferCheckedInstruction(ledger.source, USDC, destination, vaultPda, units, 6);
  const native = (key: PublicKey) => svm.getAccount(key)?.lamports ?? 0n;
  const sourceBefore = native(vaultPda);
  const ownerBefore = native(seven);
  const unrelatedBefore = native(requester.vaultPda);
  const rentBefore = native(destination);
  const otherBefore = Buffer.from(svm.getAccount(ledger.other)!.data);
  let frozen: Buffer | undefined;

  function check(step: Step) {
    const landed = step === "executed";
    assert(svm.inner.getSigverify());
    assert.equal(history.signatures().length, ["requested", "created", "voted", "approved", "executed"].indexOf(step));
    assert.equal(tokenAmount(svm, ledger.source), 4_000_000n - (landed ? units : 0n));
    assert.equal(tokenAmount(svm, ledger.other), 8_000_000n);
    assert(otherBefore.equals(svm.getAccount(ledger.other)!.data));
    assert.equal(tokenAmount(svm, destination), landed ? (prior ?? 0n) + units : prior);
    assert.equal(native(seven), ownerBefore);
    assert.equal(native(requester.vaultPda), unrelatedBefore);
    const rent = landed && !funded ? svm.minimumBalanceForRentExemption(165) : 0n;
    assert.equal(native(vaultPda), sourceBefore - rent);
    assert.equal(native(destination), rentBefore + rent);
    if (landed || funded) {
      const account = svm.getAccount(destination)!;
      assert(account.owner.equals(TOKEN) && account.data.subarray(0, 32).equals(USDC.toBuffer()));
      assert(account.data.subarray(32, 64).equals(seven.toBuffer()));
      assert.equal(account.data[108], 1);
    } else assert(!svm.getAccount(destination));
    assert.equal(sqds.accounts.Multisig.deserialize(svm.getAccount(requester.multisigPda)!.data)[0].transactionIndex.toString(), "0");
    if (step === "requested") return run.check(false);
    if (step === "created") {
      run.check(true);
      frozen = Buffer.from(svm.getAccount(transaction)!.data);
    }
    assert(frozen?.equals(svm.getAccount(transaction)!.data), "Stored vault instructions changed after creation");
    const [ms] = sqds.accounts.Multisig.deserialize(svm.getAccount(multisigPda)!.data);
    assert.equal(ms.transactionIndex.toString(), ledger.index.toString());
    assert.equal(ms.threshold, 2);
    assert.equal(ms.timeLock, 60);
    const [p] = sqds.accounts.Proposal.deserialize(svm.getAccount(proposal)!.data);
    assert(p.multisig.equals(multisigPda) && p.transactionIndex.toString() === ledger.index.toString());
    assert.equal(p.status.__kind, landed ? "Executed" : step === "approved" ? "Approved" : "Active");
    const approved = step === "created" ? [] : step === "voted" ? [voter1] : [voter1, voter2];
    assert.deepEqual(p.approved.map(k => k.toBase58()).sort(), approved.map(k => k.publicKey.toBase58()).sort());
    assert.equal(p.rejected.length + p.cancelled.length, 0);
  }

  async function expected(action: "approve" | "execute", member: PublicKey) {
    const params = { multisigPda, transactionIndex: ledger.index, member };
    const ix = action === "execute" ? (await sqds.instructions.vaultTransactionExecute({
      ...params, connection: shimConnection(svm) as Connection,
    })).instruction : sqds.instructions.proposalApprove(params);
    return new TransactionMessage({
      payerKey: member, recentBlockhash: svm.latestBlockhash(),
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units: action === "execute" ? 300_000 : 50_000 }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000n }),
        ...(action === "execute" ? [ComputeBudgetProgram.requestHeapFrame({ bytes: 262_144 })] : []),
        ix,
      ],
    }).compileToV0Message();
  }

  /** Check CPI bytes and both JSON-RPC paths separately against the raw token accounts. */
  async function evidence(signature: string) {
    assert.equal(history.signatures()[3], signature);
    const docs = await Promise.all(chain.endpoints.map(async endpoint => {
      const url = new URL(endpoint);
      assert(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname));
      const reply = await fetch(url, {
        method: "POST", redirect: "error", credentials: "omit", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: 73, jsonrpc: "2.0", method: "getTransaction",
          params: [signature, { encoding: "json", commitment: "finalized", maxSupportedTransactionVersion: 0 }] }),
      });
      assert(reply.ok);
      const { result: row } = await reply.json();
      assert.equal(row.meta.err, null);
      assert.deepEqual(row.transaction.signatures, [signature]);
      const keys: string[] = row.transaction.message.accountKeys;
      assert(!keys.includes(ledger.other.toBase58()));
      const inner = row.meta.innerInstructions.flatMap((group: { instructions: unknown[] }) => group.instructions);
      const matches = inner.filter((ix: { programIdIndex: number; data: string }) =>
        keys[ix.programIdIndex] === TOKEN.toBase58() && ix.data === encodeBase58(transfer.data));
      assert.equal(matches.length, 1);
      assert.deepEqual(matches[0].accounts.map((i: number) => keys[i]), transfer.keys.map(k => k.pubkey.toBase58()));
      for (const [address, owner, before] of [[ledger.source, vaultPda, 4_000_000n], [destination, seven, prior]] as const) {
        const index = keys.indexOf(address.toBase58());
        assert(index >= 0 && keys.lastIndexOf(address.toBase58()) === index);
        for (const [entries, amount] of [[row.meta.preTokenBalances, before],
          [row.meta.postTokenBalances, tokenAmount(svm, address)]] as const) {
          const selected = entries.filter((entry: { accountIndex: number }) => entry.accountIndex === index);
          assert.equal(selected.length, amount === null ? 0 : 1);
          if (amount === null) continue;
          const account = selected[0];
          assert.equal(account.owner, owner.toBase58());
          assert.equal(account.programId, TOKEN.toBase58());
          assert.equal(account.mint, USDC.toBase58());
          assert.equal(account.uiTokenAmount.decimals, 6);
          assert.equal(account.uiTokenAmount.amount, amount.toString());
        }
      }
      return row;
    }));
    assert.deepEqual(docs[0], docs[1]);
    return docs[0].slot as number;
  }
  check("requested");
  return { chain, history, run, receiver, expected, evidence, check };
}

export type Round = ReturnType<typeof reconciliation>;

export function inspectMember(bytes: string, expected: MessageV0, signed: boolean) {
  const raw = Buffer.from(bytes, "base64");
  const tx = VersionedTransaction.deserialize(raw);
  assert(raw.toString("base64") === bytes && raw.equals(tx.serialize()));
  assert(Buffer.from(expected.serialize()).equals(tx.message.serialize()), "Unexpected member transaction");
  assert.equal(tx.signatures.length, 1);
  const signature = tx.signatures[0]!;
  if (signed) assert(ed25519.verify(signature, expected.serialize(), expected.staticAccountKeys[0]!.toBytes(), { zip215: false }));
  else assert(signature.every(byte => !byte));
  return encodeBase58(signature);
}
