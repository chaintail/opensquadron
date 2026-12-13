/** Encoded account history for a read-only production preview. No history is sent or signed. */
import assert from "node:assert/strict";
import BN from "bn.js";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { SQUADS } from "@opensquadron/testkit";
import { encodeBase58 } from "../support/wallet.ts";
import { supplyMarketAccounts } from "./creationLedger.ts";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

const { Multisig, VaultTransaction, ConfigTransaction, Proposal } = sqds.accounts;
export const head = 1_001;
export const gap = 50;
export const payment = 10_000_000n;
export const balance = 500_000_000n;
export const proposalFilter = encodeBase58(Uint8Array.from(sqds.accounts.proposalDiscriminator));

export function treasury(chain: RehearsalChainFixture, unproposed = false) {
  const { svm, voter1, voter2, squad: { multisigPda, vaultPda } } = chain;
  const ms = multisigPda.toBase58();
  const account = (key: PublicKey) => {
    const a = svm.getAccount(key);
    assert(a && a.owner.equals(SQUADS.program) && !a.executable);
    return a;
  };
  function store(address: PublicKey, bytes: Buffer, size = bytes.length) {
    const data = Buffer.alloc(size);
    assert.equal(bytes.copy(data), bytes.length);
    svm.setAccount(address, { owner: SQUADS.program, executable: false, data, lamports: svm.minimumBalanceForRentExemption(size) });
  }
  const record = account(multisigPda);
  const [original] = Multisig.deserialize(record.data);
  assert.equal(original.threshold, 2);
  assert.equal(original.timeLock, 60);
  assert.equal(original.transactionIndex.toString(), "1");
  const createKey = chain.recipient;
  const [other, bump] = sqds.getMultisigPda({ createKey });
  store(other, Multisig.fromArgs({ ...original, createKey, bump, transactionIndex: 0 }).serialize()[0], record.data.length);
  const first = sqds.getTransactionPda({ multisigPda, index: 1n })[0];
  const [source] = VaultTransaction.deserialize(account(first).data);
  const subject = sqds.getProposalPda({ multisigPda, transactionIndex: 1n })[0];
  const template = account(subject);
  const [initial] = Proposal.deserialize(template.data);
  assert.equal(initial.status.__kind, "Active");
  const latest = unproposed ? head - gap : head;
  const now = svm.getClock().unixTimestamp;
  const approved = [voter1.publicKey, voter2.publicKey].sort((a, b) => a.toBuffer().compare(b.toBuffer()));
  const proposals = new Map<string, number>();
  const omitted = new Set<string>();
  const transactions = new Map<string, number>();
  // Index 1 was approved before the index-2 threshold change. A vault approval survives it.
  // Every later executed transaction has the single vote then required and 120 s between executions.
  for (let i = 1; i <= head; i++) {
    const index = BigInt(i);
    const [tx, txBump] = sqds.getTransactionPda({ multisigPda, index });
    transactions.set(tx.toBase58(), i);
    if (i === 2) {
      store(tx, ConfigTransaction.fromArgs({
        multisig: multisigPda, creator: voter1.publicKey, index: i, bump: txBump,
        actions: [{ __kind: "ChangeThreshold", newThreshold: 1 }],
      }).serialize()[0]);
    } else if (i !== 1) {
      store(tx, VaultTransaction.fromArgs({ ...source, index: i, bump: txBump }).serialize()[0]);
    }
    const [proposal, proposalBump] = sqds.getProposalPda({ multisigPda, transactionIndex: index });
    if (i > latest) {
      // VaultTransactionCreate and ProposalCreate are distinct operations.
      omitted.add(proposal.toBase58());
      continue;
    }
    proposals.set(proposal.toBase58(), i);
    const timestamp = new BN((now - BigInt((head - i + 1) * 120)).toString());
    store(proposal, Proposal.fromArgs({
      ...initial, transactionIndex: i, bump: proposalBump,
      status: i === 1 ? { __kind: "Approved", timestamp } :
        i === latest ? { __kind: "Active", timestamp } : { __kind: "Executed", timestamp },
      approved: i === latest ? [] : i <= 2 ? approved : [voter1.publicKey],
    }).serialize()[0], template.data.length);
  }
  const executedPayments = BigInt(latest - 3);
  svm.setAccount(chain.recipient, {
    owner: SystemProgram.programId, executable: false, data: Buffer.alloc(0), lamports: executedPayments * payment,
  });
  store(multisigPda, Multisig.fromArgs({
    ...original, threshold: 1, transactionIndex: head, staleTransactionIndex: 2,
  }).serialize()[0], record.data.length);
  supplyMarketAccounts(chain);
  function check() {
    const [current] = Multisig.deserialize(account(multisigPda).data);
    assert.equal(current.transactionIndex.toString(), String(head));
    assert.equal(current.staleTransactionIndex.toString(), "2");
    assert.equal(current.threshold, 1);
    assert.equal(current.members.length, 3);
    assert.equal(svm.getAccount(vaultPda)?.lamports, balance);
    assert.equal(svm.getAccount(chain.recipient)?.lamports, executedPayments * payment);
    assert.equal(transactions.size, head);
    assert.equal(proposals.size, latest);
    for (const [address, i] of proposals) {
      const [p] = Proposal.deserialize(account(new PublicKey(address)).data);
      assert(p.multisig.equals(multisigPda));
      assert.equal(p.transactionIndex.toString(), String(i));
      assert.equal(p.status.__kind, i === 1 ? "Approved" : i === latest ? "Active" : "Executed");
      assert.equal(p.approved.length, i === latest ? 0 : i <= 2 ? 2 : 1);
    }
    const change = sqds.getTransactionPda({ multisigPda, index: 2n })[0];
    assert.deepEqual(ConfigTransaction.deserialize(account(change).data)[0].actions, [{ __kind: "ChangeThreshold", newThreshold: 1 }]);
    const [old] = VaultTransaction.deserialize(account(first).data);
    const { accountKeys, instructions } = old.message;
    assert.equal(old.vaultIndex, 0);
    assert.equal(instructions.length, 1);
    const ix = instructions[0]!;
    assert(accountKeys[ix.programIdIndex]!.equals(SystemProgram.programId));
    assert.deepEqual(Array.from(ix.accountIndexes, n => accountKeys[n]!.toBase58()), [chain.vault, chain.recipient.toBase58()]);
    const wire = Buffer.from(ix.data);
    assert.equal(wire.length, 12);
    assert.equal(wire.readUInt32LE(), 2);
    assert.equal(wire.readBigUInt64LE(4), payment);
  }
  check();
  return { chain, ms, other: other.toBase58(), now: Number(now) * 1_000, transactions, proposals, omitted, latest, check };
}
export type Treasury = ReturnType<typeof treasury>;

/** Exercise the listing independently of the application and its RPC counters. */
export async function checkSources(t: Treasury) {
  for (const endpoint of t.chain.endpoints) {
    const target = new URL(endpoint);
    assert.equal(target.protocol, "http:");
    assert(["localhost", "127.0.0.1"].includes(target.hostname));
    const response = await fetch(target, {
      method: "POST", redirect: "error", credentials: "omit", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "getProgramAccounts", id: 1, params: [
        SQUADS.program.toBase58(), { encoding: "base64", filters: [
          { memcmp: { offset: 0, bytes: proposalFilter } }, { memcmp: { offset: 8, bytes: t.ms } },
        ] },
      ] }),
    });
    assert(response.ok);
    const { result } = await response.json();
    const unseen = new Set(t.proposals.keys());
    assert.equal(result.length, t.latest);
    for (const { pubkey, account } of result) {
      assert(unseen.delete(pubkey));
      assert.equal(account.owner, SQUADS.program.toBase58());
      const expected = t.chain.svm.getAccount(new PublicKey(pubkey))!;
      assert.equal(account.data[0], expected.data.toString("base64"));
    }
    assert.equal(unseen.size, 0);
  }
}
