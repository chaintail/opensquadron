import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { accounts } from "@sqds/multisig";
import { describe } from "@opensquadron/decode";
import { decodeMultisig, decodeSquadsAccount, proposalPda, spendingLimitPda, transactionPda } from "@opensquadron/squads";
import { lookupFixture, context, LIVE_INDEX as index, LIVE_MULTISIG as multisig, testSource } from "./testsupport/source.ts";

const transaction = transactionPda(multisig, index);
const proposal = proposalPda(multisig, index);

function actualLookup(lastExtendedSlot = 99) {
  const source = testSource();
  const { key, template, table } = lookupFixture(lastExtendedSlot);
  const data = Buffer.from(template.dataB64, "base64");
  data.writeBigUInt64LE(BigInt(index), 72);
  source.store.set(transaction, { ...template, address: transaction, dataB64: data.toString("base64") });
  source.store.set(key, table);
  return { ...source, key, read: () => source.provider.read("useProposal", { multisig, index }, context()) };
}

test("a stored program loaded by table stays tied to the exact proposal and current receipt", async () => {
  const { key, read, verifiedCalls } = actualLookup();
  const view = await read();
  assert.equal(view.kind, "vault");
  assert.ok(view.actions.length || view.flags.length);
  assert.deepEqual(view.read.accounts.map(row => row.address), [multisig, proposal, transaction, key]);
  assert.ok(verifiedCalls.some(c => c.includes(key) && c.includes(proposal) && c.includes(transaction) && c.includes(multisig)));
});

test("a lookup with a missing extension slot on either host cannot populate the preview", async () => {
  const source = actualLookup(100);
  await assert.rejects(source.read(), /slot|context/i);
  assert.equal(source.verifiedCalls.filter(c => c.includes(source.key)).length, 2);
});

test("a config display cannot pair the original review receipt with replacement actions", async () => {
  const source = testSource();
  const ms = decodeMultisig(source.store.get(multisig)!);
  const template = source.store.get(transaction)!;
  const write = (seconds: number) => {
    const config = accounts.ConfigTransaction.fromArgs({
      multisig: new PublicKey(multisig), creator: ms.members[0]!.key, index: BigInt(index) as never, bump: 255,
      actions: [{ __kind: "SetTimeLock", newTimeLock: seconds }],
    });
    source.store.set(transaction, { ...template, dataB64: config.serialize()[0].toString("base64") });
  };
  write(60);
  const original = source.rpc.readVerified.bind(source.rpc);
  source.rpc.readVerified = async (...args) => {
    const observed = await original(...args);
    if (args[0].includes(transaction)) write(3600);
    return observed;
  };
  await assert.rejects(source.provider.read("useProposal", { multisig, index }, context()), /context changed/i);
});

test("a plain vault message needs no extra lookup or discovery round trip", async () => {
  const source = testSource();
  const view = await source.provider.read("useProposal", { multisig, index }, context());
  assert.equal(view.kind, "vault");
  assert.equal(source.verifiedCalls.filter(keys => keys.includes(transaction)).length, 1);
});

function configRecord() {
  const source = testSource();
  const m = source.store.get(multisig)!;
  const p = source.store.get(proposal)!;
  const tx = source.store.get(transaction)!;
  const group = decodeMultisig(m);
  const stored = decodeSquadsAccount(p, "Proposal");
  const creator = group.members[1]!.key;
  const oldMember = new PublicKey(Uint8Array.from({ length: 32 }, () => 21));
  const revoked = spendingLimitPda(multisig, oldMember.toBase58());
  tx.dataB64 = accounts.ConfigTransaction.fromArgs({
    multisig: new PublicKey(multisig), creator, index: stored.transactionIndex, bump: 255,
    actions: [
      { __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(revoked) },
      { __kind: "RemoveMember", oldMember },
      { __kind: "ChangeThreshold", newThreshold: 1 },
    ],
  }).serialize()[0].toString("base64");
  const update = (status: "Approved" | "Executed" | "Rejected" | "Cancelled", stale = false) => {
    p.dataB64 = accounts.Proposal.fromArgs({ ...stored, status: { __kind: status, timestamp: 1796385590 } })
      .serialize()[0].toString("base64");
    m.dataB64 = accounts.Multisig.fromArgs({
      ...group, staleTransactionIndex: stale ? stored.transactionIndex : 0, threshold: 1,
      members: [group.members[0]!, { key: creator, permissions: { mask: 1 } }],
    }).serialize()[0].toString("base64");
  };
  return {
    ...source, update, revoked, oldMember,
    read: () => source.provider.read("useProposal", { multisig, index }, context()),
    list: () => source.provider.read("useProposals", { multisig }, context()),
  };
}

test("one verified decision yields the same original settings in the list and detail after account closure", async () => {
  const source = configRecord();
  assert.equal(source.store.has(source.revoked), false);
  for (const status of ["Executed", "Cancelled", "Rejected", "Approved"] as const) {
    source.update(status, status === "Approved");
    const view = await source.read();
    assert.equal(view.status, status.toLowerCase());
    assert.deepEqual(view.read.accounts.map(row => row.address), [multisig, proposal, transaction]);
    assert.equal(view.executableAt, undefined);
    assert.deepEqual(view.flags, []);
    assert.deepEqual(view.actions.map(a => describe(a).lines), [[source.revoked], [source.oldMember.toBase58()], ["1 approval"]]);
    const [row] = await source.list();
    assert.deepEqual(row?.actions, view.actions);
    assert.equal(row?.stale, status === "Approved");
  }
  source.update("Approved");
  const current = await source.read();
  assert.ok(current.executableAt);
  assert.ok(current.flags.some(flag => flag.code === "AGENT_CONFIG_PROPOSAL"));
  assert.match(describe(current.actions[0]!).lines.join(" "), /No change: .*action fails/);
});

test("a status transition during verification cannot turn a projection into a clean historical record", async () => {
  const source = configRecord();
  source.update("Approved");
  const read = source.rpc.readVerified.bind(source.rpc);
  source.rpc.readVerified = async (...args) => {
    const result = await read(...args);
    if (args[0].includes(transaction)) source.update("Executed");
    return result;
  };
  await assert.rejects(source.read(), /context changed/i);
  source.mismatch();
  await assert.rejects(source.read());
});
