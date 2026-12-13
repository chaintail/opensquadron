/** Independent Squads SDK vectors for a narrow, disposable limit lifecycle. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

export const cap = "0.025000001";
export const raw = 25_000_001n;
export type Change = "add" | "remove";
export type Step = "create" | "first" | "second" | "execute";
type Grant = Extract<sqds.types.ConfigAction, { __kind: "AddSpendingLimit" }>;

export function limitLedger(chain: RehearsalChainFixture) {
  const { svm, squad, recipient } = chain;
  const { vaultPda, multisigPda } = squad;
  const creator = chain.voter1.publicKey, spender = chain.voter2.publicKey;
  const first = BigInt(chain.proposalIndex);
  const index = (change: Change) => first + (change === "add" ? 1n : 2n);
  const member = (step: Step) => step === "create" || step === "first" ? creator : spender;
  const funds = () => [vaultPda, recipient].map(key => svm.getAccount(key)?.lamports ?? 0n);
  const initialFunds = funds();
  const multisig = () => sqds.accounts.Multisig.deserialize(svm.getAccount(multisigPda)!.data)[0];
  const roster = () => multisig().members.map(m => [m.key.toBase58(), m.permissions.mask]);
  const initialRoster = roster();
  let seed: PublicKey | undefined;
  let activated: bigint | undefined;

  function address(createKey = seed) {
    assert(createKey && !createKey.equals(PublicKey.default), "Missing public allowance seed");
    return sqds.getSpendingLimitPda({ multisigPda, createKey })[0];
  }
  function grant(createKey: PublicKey): Grant {
    return { __kind: "AddSpendingLimit", createKey, vaultIndex: 0, mint: PublicKey.default,
      amount: raw as unknown as Grant["amount"], period: sqds.types.Period.Week,
      members: [spender], destinations: [recipient] };
  }
  function pdas(change: Change) {
    const [transaction, bump] = sqds.getTransactionPda({ multisigPda, index: index(change) });
    const [proposal] = sqds.getProposalPda({ multisigPda, transactionIndex: index(change) });
    return { transaction, bump, proposal };
  }
  function expected(change: Change, step: Step, createKey = seed) {
    const transactionIndex = index(change), actor = member(step);
    const base = { multisigPda, transactionIndex };
    assert(createKey);
    const spendingLimit = address(createKey);
    const action: sqds.types.ConfigAction = change === "add" ? grant(createKey) : { __kind: "RemoveSpendingLimit", spendingLimit };
    const purpose = step === "create" ? [
      sqds.instructions.configTransactionCreate({ ...base, creator, actions: [action] }),
      sqds.instructions.proposalCreate({ ...base, creator }),
    ] : step === "execute" ? [
      sqds.instructions.configTransactionExecute({ ...base, member: actor, rentPayer: actor, spendingLimits: [spendingLimit] }),
    ] : [sqds.instructions.proposalApprove({ ...base, member: actor })];
    const units = step === "create" ? 100_000 : step === "execute" ? 300_000 : 50_000;
    return new TransactionMessage({
      payerKey: actor, recentBlockhash: svm.latestBlockhash(),
      instructions: [
        ComputeBudgetProgram.setComputeUnitLimit({ units }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000n }),
        ...(step === "execute" ? [ComputeBudgetProgram.requestHeapFrame({ bytes: 262_144 })] : []),
        ...purpose,
      ],
    }).compileToV0Message();
  }
  function packet(wire: string) {
    const bytes = Buffer.from(wire, "base64");
    const tx = VersionedTransaction.deserialize(bytes);
    assert(bytes.equals(tx.serialize()) && bytes.toString("base64") === wire && tx.signatures.length === 1);
    return tx;
  }
  function inspect(change: Change, step: Step, wire: string) {
    const unsigned = packet(wire);
    assert(unsigned.signatures[0]!.every(b => b === 0));
    let key = seed;
    // The form chooses this fresh public seed. No supplied payment or permission
    // terms enter the independently compiled transaction.
    if (change === "add" && step === "create") {
      const ix = TransactionMessage.decompile(unsigned.message).instructions[2]!;
      const [data] = sqds.generated.configTransactionCreateStruct.deserialize(ix.data);
      const first = data.args.actions[0];
      assert(first?.__kind === "AddSpendingLimit");
      key = first.createKey;
      assert(!svm.getAccount(address(key)));
    }
    const message = expected(change, step, key).serialize();
    assert(Buffer.from(message).equals(unsigned.message.serialize()), "Unexpected limit proposal, vote or execution");
    seed = key;
    return (provided: string) => {
      const signed = packet(provided);
      assert(Buffer.from(message).equals(signed.message.serialize()));
      assert(ed25519.verify(signed.signatures[0]!, message, member(step).toBytes(), { zip215: false }));
      return createHash("sha256").update(signed.serialize()).digest("hex");
    };
  }
  function checkLimit(active: boolean) {
    assert(svm.inner.getSigverify());
    assert.deepEqual(funds(), initialFunds, "A configuration change must not transfer vault funds");
    assert.deepEqual(roster(), initialRoster);
    assert.equal(multisig().threshold, 2);
    assert.equal(multisig().timeLock, 60);
    const limits = svm.inner.getProgramAccounts(sqds.PROGRAM_ID.toBytes()).filter(row => {
      const info = row.account();
      return info.lamports() > 0n && Buffer.from(info.data()).subarray(0, 8).equals(Buffer.from(sqds.generated.spendingLimitDiscriminator));
    });
    assert.equal(limits.length, active ? 1 : 0);
    if (!active) {
      if (seed) assert(!svm.getAccount(address()));
      return;
    }
    assert(seed && activated !== undefined);
    const info = svm.getAccount(address())!;
    assert(info.owner.equals(sqds.PROGRAM_ID) && !info.executable && info.lamports > 0n);
    const [limit] = sqds.accounts.SpendingLimit.deserialize(info.data);
    assert(limit.multisig.equals(multisigPda));
    assert.equal(limit.bump, sqds.getSpendingLimitPda({ multisigPda, createKey: seed })[1]);
    checkGrant(limit);
    assert.equal(limit.remainingAmount.toString(), raw.toString());
    assert.equal(limit.lastReset.toString(), activated.toString());
  }
  function checkGrant(action: Grant | sqds.accounts.SpendingLimit) {
    assert(seed && action.createKey.equals(seed));
    assert.equal(action.vaultIndex, 0);
    assert(action.mint.equals(PublicKey.default));
    assert.equal(action.period, sqds.types.Period.Week);
    assert.equal(action.amount.toString(), raw.toString());
    assert.deepEqual(action.members.map(k => k.toBase58()), [spender.toBase58()]);
    assert.deepEqual(action.destinations.map(k => k.toBase58()), [recipient.toBase58()]);
  }
  function check(change: Change, step: Step) {
    const { transaction, bump, proposal } = pdas(change);
    const ti = svm.getAccount(transaction)!, pi = svm.getAccount(proposal)!;
    assert(ti.owner.equals(sqds.PROGRAM_ID) && pi.owner.equals(sqds.PROGRAM_ID));
    const [t] = sqds.accounts.ConfigTransaction.deserialize(ti.data);
    const [p] = sqds.accounts.Proposal.deserialize(pi.data);
    const idx = String(index(change));
    assert.equal(multisig().transactionIndex.toString(), idx);
    assert(t.multisig.equals(multisigPda) && t.creator.equals(creator) && p.multisig.equals(multisigPda));
    assert.equal(t.index.toString(), idx);
    assert.equal(p.transactionIndex.toString(), idx);
    assert.equal(t.bump, bump);
    assert.equal(t.actions.length, 1);
    const action = t.actions[0]!;
    if (change === "add") {
      assert(action.__kind === "AddSpendingLimit");
      checkGrant(action);
    } else {
      assert(action.__kind === "RemoveSpendingLimit" && action.spendingLimit.equals(address()));
    }
    const approvals = step === "create" ? [] : step === "first" ? [creator] : [creator, spender];
    assert.deepEqual(p.approved.map(k => k.toBase58()).sort(), approvals.map(k => k.toBase58()).sort());
    assert.equal(p.rejected.length + p.cancelled.length, 0);
    assert.equal(p.status.__kind, step === "execute" ? "Executed" : step === "second" ? "Approved" : "Active");
    if (change === "add" && p.status.__kind === "Executed") activated = BigInt(p.status.timestamp.toString());
    checkLimit(change === "add" ? step === "execute" : step !== "execute");
    return p;
  }
  function unchanged() {
    assert.equal(multisig().transactionIndex.toString(), String(first));
    const { transaction, proposal } = pdas("add");
    assert(!svm.getAccount(transaction) && !svm.getAccount(proposal));
    checkLimit(false);
  }
  unchanged();
  return { chain, creator, spender, recipient, address, index, member, pdas, inspect, expected, check, checkLimit, unchanged };
}

export type LimitLedger = ReturnType<typeof limitLedger>;
