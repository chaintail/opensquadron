/** Local controller only. All writes use disposable LiteSVM keys and the real Squads v4 program. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, TransactionMessage } from "@solana/web3.js";
import type { Connection, TransactionInstruction } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { advance, approve, nextTxPda, sendV0, shimConnection, SQUADS } from "@opensquadron/testkit";
import type { TransactionResult } from "@opensquadron/testkit";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

const { Batch, Multisig, Proposal, VaultBatchTransaction } = sqds.accounts;
const { instructions } = sqds;
// Non-monotonic values exercise ledger ordering, including one-lamport precision on the second page.
const amounts = [12_000_000n, 35_000_000n, 21_000_000n, 48_000_000n, 19_000_000n, 7_000_001n, 25_999_999n];
const vaultStart = 500_000_000n;
const program = SQUADS.program.toBase58();
const system = SystemProgram.programId.toBase58();
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

// Keep the receipt limited to the operation and Anchor code even on failure.
function code(result: TransactionResult) {
  return result.logs.join("\n").match(/Error Code: (\w+)|custom program error: (0x\w+)/)?.[0] ?? "unknown";
}
function succeeded(result: TransactionResult) {
  assert(result.ok, result.label + " failed with " + code(result));
  assert(result.calls.some(c => c.depth === 1 && c.program === program && c.ok));
}

/** Independently derive each address, then compare against the SDK and actual account bytes. */
export async function createBatch(chain: RehearsalChainFixture, phase: "active" | "approved" = "approved") {
  const { svm, squad, voter1, voter2 } = chain;
  const { multisigPda, vaultPda } = squad;
  const { idx, transactionPda, proposalPda } = nextTxPda(squad);
  assert.equal(idx, 2n);
  const creator = voter1.publicKey;
  const prefix = [Buffer.from("multisig"), multisigPda.toBuffer()];
  const index = Buffer.alloc(8);
  index.writeBigUInt64LE(idx);
  const seeds = [...prefix, Buffer.from("transaction"), index];
  const derive = (parts: Buffer[]) => PublicKey.findProgramAddressSync(parts, SQUADS.program);
  const [parent, bump] = derive(seeds);
  const [proposal, proposalBump] = derive([...seeds, Buffer.from("proposal")]);
  const [vault, vaultBump] = derive([...prefix, Buffer.from("vault"), Buffer.of(0)]);
  assert(parent.equals(transactionPda) && proposal.equals(proposalPda) && vault.equals(vaultPda));

  const items = amounts.map((lamports, i) => {
    const ordinal = i + 1;
    const number = Buffer.alloc(4);
    number.writeUInt32LE(ordinal);
    const [address, childBump] = derive([...seeds, Buffer.from("batch_transaction"), number]);
    const [sdk] = sqds.getBatchTransactionPda({ multisigPda, batchIndex: idx, transactionIndex: ordinal });
    assert(address.equals(sdk));
    const recipient = Keypair.generate().publicKey;
    const data = Buffer.alloc(12);
    data.writeUInt32LE(2); // System transfer
    data.writeBigUInt64LE(lamports, 4);
    return { ordinal, lamports, address, recipient, data, childBump };
  });
  assert.equal(new Set(items.map(item => item.recipient.toBase58())).size, items.length);

  function bytes(address: PublicKey) {
    const account = svm.getAccount(address);
    assert(account && !account.executable && account.owner.equals(SQUADS.program));
    return account.data;
  }
  const balance = (address: PublicKey) => svm.getAccount(address)?.lamports ?? 0n;
  function checkFunds(executed: number) {
    let spent = 0n;
    for (const item of items) {
      const received = item.ordinal <= executed ? item.lamports : 0n;
      assert.equal(balance(item.recipient), received, "recipient " + item.ordinal);
      spent += received;
    }
    assert.equal(balance(vault), vaultStart - spent);
    return { spent, remaining: vaultStart - spent };
  }

  const hashes: string[] = [];
  function checkBatch(size: number, executed: number) {
    const raw = bytes(parent);
    const [batch] = Batch.deserialize(raw);
    assert(raw.subarray(0, 8).equals(Buffer.from(sqds.accounts.batchDiscriminator)));
    assert.equal(raw.readUInt32LE(83), size);
    assert.equal(raw.readUInt32LE(87), executed);
    assert(batch.multisig.equals(multisigPda) && batch.creator.equals(creator));
    assert.equal(BigInt(batch.index.toString()), idx);
    assert.deepEqual([batch.bump, batch.vaultIndex, batch.vaultBump], [bump, 0, vaultBump]);
    assert.deepEqual([batch.size, batch.executedTransactionIndex], [size, executed]);
    assert(raw.equals(batch.serialize()[0]));
    for (const { ordinal, address, childBump, recipient, data } of items) {
      if (ordinal > size) {
        assert(!svm.getAccount(address));
        continue;
      }
      const child = bytes(address);
      assert(child.subarray(0, 8).equals(Buffer.from(sqds.accounts.vaultBatchTransactionDiscriminator)));
      const [tx] = VaultBatchTransaction.deserialize(child);
      assert.equal(tx.bump, childBump);
      assert.equal(tx.ephemeralSignerBumps.length, 0);
      const m = tx.message;
      assert.deepEqual([m.numSigners, m.numWritableSigners, m.numWritableNonSigners], [1, 1, 1]);
      assert.deepEqual(m.accountKeys.map(key => key.toBase58()), [chain.vault, recipient.toBase58(), system]);
      assert.equal(m.addressTableLookups.length, 0);
      assert.equal(m.instructions.length, 1);
      const ix = m.instructions[0]!;
      assert.equal(ix.programIdIndex, 2);
      assert.deepEqual([...ix.accountIndexes], [0, 1]);
      assert(data.equals(ix.data));
      assert(child.equals(tx.serialize()[0]));
      const hash = digest(child);
      hashes[ordinal - 1] ??= hash;
      assert.equal(hash, hashes[ordinal - 1], "stored child changed at " + ordinal);
    }
    return checkFunds(executed);
  }
  function checkProposal(status: "Draft" | "Active" | "Approved" | "Executed" | "Cancelled" | "Rejected",
    votes: number, cancellations = 0) {
    const raw = bytes(proposal);
    assert(raw.subarray(0, 8).equals(Buffer.from(sqds.accounts.proposalDiscriminator)));
    const [p] = Proposal.deserialize(raw);
    assert(p.multisig.equals(multisigPda));
    assert.equal(BigInt(p.transactionIndex.toString()), idx);
    assert.equal(p.bump, proposalBump);
    assert.equal(p.status.__kind, status);
    const expected = [creator, voter2.publicKey].slice(0, votes).map(k => k.toBase58()).sort();
    assert.deepEqual(p.approved.map(k => k.toBase58()).sort(), expected);
    const cancelling = [creator, voter2.publicKey].slice(0, cancellations).map(k => k.toBase58()).sort();
    assert.deepEqual(p.cancelled.map(k => k.toBase58()).sort(), cancelling);
    assert.deepEqual(p.rejected.map(k => k.toBase58()), status === "Rejected" ? [creator.toBase58()] : []);
    const encoded = p.serialize()[0];
    assert(raw.subarray(0, encoded.length).equals(encoded));
  }
  function submit(label: string, instruction: TransactionInstruction) {
    const result = sendV0(svm, voter1, [voter1], [instruction], label);
    advance(svm);
    return result;
  }

  checkFunds(0);
  succeeded(submit("batch create", instructions.batchCreate({ multisigPda, creator, batchIndex: idx, vaultIndex: 0 })));
  squad.index = idx;
  const [ms] = Multisig.deserialize(bytes(multisigPda));
  assert.equal(BigInt(ms.transactionIndex.toString()), idx);
  assert.equal(ms.threshold, 2);
  assert.equal(ms.timeLock, 60);
  checkBatch(0, 0);
  succeeded(submit("draft", instructions.proposalCreate({ multisigPda, transactionIndex: idx, creator, isDraft: true })));
  for (const { ordinal, recipient, lamports } of items) {
    const tx = new TransactionMessage({
      payerKey: vault, recentBlockhash: svm.latestBlockhash(),
      instructions: [SystemProgram.transfer({ fromPubkey: vault, toPubkey: recipient, lamports })],
    });
    succeeded(submit("add " + ordinal, instructions.batchAddTransaction({
      multisigPda, member: creator, batchIndex: idx, transactionIndex: ordinal,
      vaultIndex: 0, ephemeralSigners: 0, transactionMessage: tx,
    })));
    checkProposal("Draft", 0);
    checkBatch(ordinal, 0);
  }
  succeeded(submit("activate", instructions.proposalActivate({ multisigPda, transactionIndex: idx, member: creator })));
  checkProposal("Active", 0);
  if (phase === "approved") {
    succeeded(approve(svm, squad, idx, voter1));
    checkProposal("Active", 1);
    checkBatch(items.length, 0);
    succeeded(approve(svm, squad, idx, voter2));
  }
  const approvedAt = svm.getClock().unixTimestamp;
  let executed = 0;
  let cancellations = 0;
  let rejected = false;
  function check() {
    const status = phase === "active" ? (rejected ? "Rejected" : "Active")
      : cancellations === 2 ? "Cancelled" : executed === items.length ? "Executed" : "Approved";
    checkProposal(status, phase === "active" ? 0 : 2, cancellations);
    const funds = checkBatch(items.length, executed);
    return { status, executed, ...funds, parentHash: digest(bytes(parent)), childHashes: [...hashes] };
  }
  function checkLandedVote(vote: "reject" | "cancel") {
    if (vote === "reject") {
      assert(phase === "active" && !rejected);
      rejected = true;
    } else {
      assert(phase === "approved" && cancellations < 2);
      cancellations++;
    }
    return check();
  }
  async function execution(ordinal: number, member = creator) {
    const { instruction, lookupTableAccounts } = await instructions.batchExecuteTransaction({
      connection: shimConnection(svm) as Connection, multisigPda,
      member, batchIndex: idx, transactionIndex: ordinal,
    });
    assert.equal(lookupTableAccounts.length, 0);
    return instruction;
  }
  async function execute(ordinal: number) {
    return submit("execute " + ordinal, await execution(ordinal));
  }
  if (phase === "approved") {
    const approved = check();
    advance(svm, { secs: 59n });
    const early = await execute(1);
    assert(!early.ok && /TimeLockNotReleased|0x1785/.test(code(early)), code(early));
    assert.deepEqual(check(), approved);
    advance(svm, { secs: 1n });
    const wrong = await execute(2);
    assert(!wrong.ok && /ConstraintSeeds|InvalidTransactionIndex|0x7d6|0x1779/.test(code(wrong)), code(wrong));
    assert.deepEqual(check(), approved);
  }

  function settled(result: TransactionResult) {
    succeeded(result);
    assert.equal(result.calls.filter(c => c.parent === program && c.program === system && c.depth === 2 && c.ok).length, 1);
    executed++;
    return check();
  }
  /** A separate executor acts while the member is reviewing. Preserve slot and blockhash so
   * only the changed parent bytes can distinguish this vote from the original review. */
  async function prepareConcurrentExecution() {
    const ordinal = executed + 1;
    const next = await execution(ordinal, voter2.publicKey);
    return () => {
      assert(ordinal === executed + 1 && check().status === "Approved");
      const hash = svm.latestBlockhash();
      const slot = svm.getClock().slot;
      const state = settled(sendV0(svm, voter2, [voter2], [next], "concurrent execution"));
      assert.equal(svm.latestBlockhash(), hash);
      assert.equal(svm.getClock().slot, slot);
      return state;
    };
  }
  async function advanceTo(target: number) {
    assert(Number.isSafeInteger(target) && target >= executed && target <= items.length);
    while (executed < target) {
      if (!executed) assert.equal(svm.getClock().unixTimestamp - approvedAt, 60n);
      settled(await execute(executed + 1));
    }
    return check();
  }
  async function cancelRemaining() {
    assert(executed > 0 && executed < items.length && cancellations === 0);
    const before = check();
    for (const signer of [voter1, voter2]) {
      const instruction = instructions.proposalCancel({ multisigPda, transactionIndex: idx, member: signer.publicKey });
      succeeded(sendV0(svm, signer, [signer], [instruction], "cancel"));
      advance(svm);
      cancellations++;
      assert.deepEqual(check(), { ...before, status: cancellations === 2 ? "Cancelled" : "Approved" });
    }
    const blocked = await execute(executed + 1);
    assert(!blocked.ok && /InvalidProposalStatus|0x1778/.test(code(blocked)), code(blocked));
    return check();
  }
  return { idx, parent, proposal, items, check, advanceTo, cancelRemaining, prepareConcurrentExecution, checkLandedVote };
}

export type BatchLedger = Awaited<ReturnType<typeof createBatch>>;
