/** Program control only. No signer, RPC client or transaction submission. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { Clock, fixtureManifest, makeSvm, SQUADS } from "@opensquadron/testkit";

const pin = "dec8d3e0fae58c7c8f2416e5f67c25e673f047afd6dd2bba4a47e0b29a01d34c";
const start = 1_728_001_237n;
const cap = 100n;

function control() {
  const key = (seed: number) => new PublicKey(new Uint8Array(32).fill(seed));
  const member = key(61), destination = key(62), createKey = key(63), grant = key(64);
  const [multisigPda, bump] = sqds.getMultisigPda({ createKey });
  const [vault] = sqds.getVaultPda({ multisigPda, index: 0 });
  const [spendingLimit, limitBump] = sqds.getSpendingLimitPda({ multisigPda, createKey: grant });
  const binary = fixtureManifest.files["programs/" + sqds.PROGRAM_ID.toBase58() + ".so"];
  assert.equal(binary?.sha256, pin);
  assert.equal(binary?.deploySlot, 302582236);
  const svm = makeSvm({ programs: [SQUADS.program] });
  // Exercise the deployed instruction with public test addresses and a zero
  // signature in this private VM. Only the simulated post-state is inspected.
  svm.inner.setSigverify(false);
  const system = { owner: PublicKey.default, executable: false, lamports: 1_000_000_000n, data: Buffer.alloc(0) };
  for (const address of [member, destination, vault]) svm.setAccount(address, system);
  const group = sqds.accounts.Multisig.fromArgs({ createKey, configAuthority: PublicKey.default,
    threshold: 1, timeLock: 0, transactionIndex: 0, staleTransactionIndex: 0, rentCollector: null, bump,
    members: [{ key: member, permissions: { mask: 7 } }] });
  svm.setAccount(multisigPda, { ...system, owner: sqds.PROGRAM_ID, data: group.serialize()[0] });
  const instruction = sqds.instructions.spendingLimitUse({ multisigPda, spendingLimit, member,
    destination, amount: 1, vaultIndex: 0, decimals: 9 });
  const wire = new VersionedTransaction(new TransactionMessage({
    payerKey: member, recentBlockhash: svm.latestBlockhash(), instructions: [instruction],
  }).compileToV0Message()).serialize();
  return (period: sqds.types.Period, elapsed: bigint, remaining: bigint) => {
    type Numeric = typeof group.transactionIndex;
    const data = sqds.accounts.SpendingLimit.fromArgs({
      multisig: multisigPda, createKey: grant, vaultIndex: 0, mint: PublicKey.default, period,
      amount: cap as unknown as Numeric, remainingAmount: remaining as unknown as Numeric,
      lastReset: start as unknown as Numeric, bump: limitBump, members: [member], destinations: [destination],
    }).serialize()[0];
    svm.setAccount(spendingLimit, { ...system, owner: sqds.PROGRAM_ID, data });
    const clock = svm.getClock();
    svm.setClock(new Clock(clock.slot, clock.epochStartTimestamp, clock.epoch, clock.leaderScheduleEpoch, start + elapsed));
    const simulated = svm.inner.simulateVersionedTransaction(wire);
    assert.deepEqual(svm.getAccount(spendingLimit)!.data, data);
    assert.equal(svm.getAccount(vault)!.lamports, system.lamports);
    assert.equal(svm.getAccount(destination)!.lamports, system.lamports);
    if ("err" in simulated) {
      assert.match(simulated.meta().logs().join("\n"), /SpendingLimitExceeded|custom program error: 0x178a/);
      return "exhausted";
    }
    const after = simulated.postAccounts().find(row => spendingLimit.equals(new PublicKey(row.address)));
    assert.ok(after);
    const record = sqds.accounts.SpendingLimit.deserialize(Buffer.from(after.account().data()))[0];
    return [BigInt(record.remainingAmount.toString()), BigInt(record.lastReset.toString())];
  };
}

for (const [label, period, seconds] of [
  ["24 hours", sqds.types.Period.Day, 86_400n],
  ["7 days", sqds.types.Period.Week, 604_800n],
  ["30 days", sqds.types.Period.Month, 2_592_000n],
] as const) {
  test("pinned Squads program – " + label + " rolls strictly after the boundary without carry", () => {
    const run = control();
    assert.equal(run(period, seconds - 1n, 0n), "exhausted");
    assert.equal(run(period, seconds, 0n), "exhausted");
    assert.deepEqual(run(period, seconds, 15n), [14n, start]);
    assert.deepEqual(run(period, seconds + 1n, 0n), [cap - 1n, start + seconds]);
    assert.deepEqual(run(period, seconds * 2n, 15n), [cap - 1n, start + seconds * 2n]);
    assert.deepEqual(run(period, seconds * 47n + 86n, 15n), [cap - 1n, start + seconds * 47n]);
  });
}

test("pinned Squads program – a one-time record never rolls", () => {
  const run = control(), period = sqds.types.Period.OneTime;
  assert.equal(run(period, 9_000_000n, 0n), "exhausted");
  assert.deepEqual(run(period, 9_000_000n, 15n), [14n, start]);
});
