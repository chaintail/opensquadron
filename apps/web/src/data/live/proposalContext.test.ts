import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { accounts } from "@sqds/multisig";
import { decodeMultisig, proposalPda, transactionPda } from "@opensquadron/squads";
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
