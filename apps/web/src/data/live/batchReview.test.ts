import { test } from "node:test";
import assert from "node:assert/strict";
import * as sdk from "@sqds/multisig";
import { PublicKey } from "@solana/web3.js";
import { decodeSquadsAccount, proposalPda, transactionPda } from "@opensquadron/squads";
import { batchPage, batchVersion } from "../api/batch.ts";
import { context, lookupFixture, LIVE_INDEX as index, LIVE_MULTISIG as multisig, testSource } from "./testsupport/source.ts";

function setup(size = 7, executed = 3) {
  const data = testSource();
  const multisigPda = new PublicKey(multisig);
  const address = transactionPda(multisig, index);
  const tx = data.store.get(address)!;
  const vault = decodeSquadsAccount(tx, "VaultTransaction");
  const vaultIndex = vault.vaultIndex;
  const batchIndex = BigInt(index);
  const [parent, bump] = sdk.getTransactionPda({ multisigPda, index: batchIndex });
  const [, vaultBump] = sdk.getVaultPda({ multisigPda, index: vaultIndex });
  const args = { multisig: multisigPda, creator: vault.creator, index: vault.index, vaultIndex, vaultBump, bump,
    size, executedTransactionIndex: executed };
  const update = (patch: Partial<typeof args>) => data.store.set(address, { ...tx,
    dataB64: sdk.accounts.Batch.fromArgs({ ...args, ...patch }).serialize()[0].toString("base64") });
  update({});
  const item = (transactionIndex: number) => sdk.getBatchTransactionPda({ multisigPda, batchIndex, transactionIndex })[0].toBase58();
  for (let i = 1; i <= size; i++) {
    const [, childBump] = sdk.getBatchTransactionPda({ multisigPda, batchIndex, transactionIndex: i });
    const [, signer] = sdk.getEphemeralSignerPda({ transactionPda: parent, ephemeralSignerIndex: 0 });
    data.store.set(item(i), { ...tx, address: item(i), dataB64: sdk.accounts.VaultBatchTransaction.fromArgs({
      bump: childBump, ephemeralSignerBumps: Uint8Array.of(signer), message: vault.message,
    }).serialize()[0].toString("base64") });
  }
  return { ...data, update, item, load: () => data.provider.read("useProposal", { multisig, index }, context()) };
}

test("batch detail decodes ordered transfer pages with paired parent, item and vault evidence", async () => {
  const data = setup();
  const p = await data.load();
  assert.equal(p.kind, "batch");
  assert.equal(p.actions.length, 0);
  assert.equal(data.verifiedCalls.flat().includes(data.item(1)), false);
  const first = await batchPage(data.provider, p, 1, context().signal);
  assert.equal(first.size, 7);
  assert.equal(first.executed, 3);
  assert.equal(first.vaultIndex, p.vaultIndex);
  assert.deepEqual(first.items.map(r => r.ordinal), [1, 2, 3, 4, 5]);
  assert.equal(first.items[0]?.address, data.item(1));
  assert.ok(first.items.every(row => row.actions[0]?.kind === "transfer" && row.innerMessageB64));
  assert.equal(data.verifiedCalls.flat().includes(data.item(6)), false);
  const second = await batchPage(data.provider, p, 6, context().signal);
  assert.deepEqual(second.items.map(r => r.ordinal), [6, 7]);
  assert.ok(data.verifiedCalls.every(keys => keys.length <= 10));
  data.update({ executedTransactionIndex: 4 });
  await assert.rejects(batchPage(data.provider, p, 6, context().signal), /changed/);
});

test("missing, invalid or conflicting item evidence cannot become an empty or partially trusted page", async () => {
  const data = setup();
  const p = await data.load();
  const row = data.store.get(data.item(4))!;
  const page = () => batchPage(data.provider, p, 1, context().signal);
  data.store.delete(row.address);
  await assert.rejects(page(), { code: "NOT_FOUND" });
  data.store.set(row.address, { ...row, owner: multisig });
  await assert.rejects(page());
  data.store.set(row.address, { ...row, dataB64: "AAAA" });
  await assert.rejects(page());
  const bytes = Buffer.from(row.dataB64, "base64");
  bytes[8] = bytes[8]! ^ 1;
  data.store.set(row.address, { ...row, dataB64: bytes.toString("base64") });
  await assert.rejects(page());
  data.store.set(row.address, row);
  await assert.rejects(batchPage(data.provider, p, 11, context().signal));
  data.mismatch();
  await assert.rejects(page());
});

test("impossible progress, vault or batch bumps and a changed header are refused", async () => {
  for (const patch of [{ executedTransactionIndex: 10 }, { vaultBump: 0 }, { bump: 0 }]) {
    const data = setup();
    data.update(patch);
    const p = await data.load();
    await assert.rejects(batchPage(data.provider, p, 1, context().signal), { code: "INVALID_DATA" });
  }
  const data = setup();
  const p = await data.load();
  const verified = data.rpc.readVerified.bind(data.rpc);
  data.rpc.readVerified = async (...args) => {
    if (args[0].includes(data.item(1))) data.update({ executedTransactionIndex: 4 });
    return verified(...args);
  };
  await assert.rejects(batchPage(data.provider, p, 1, context().signal), /changed/);
});

test("empty drafts and fully executed batches retain the exact member count and final ordinal", async () => {
  for (const size of [0, 5, 6]) {
    const data = setup(size, size);
    const address = proposalPda(multisig, index);
    const info = data.store.get(address)!;
    const raw = decodeSquadsAccount(info, "Proposal");
    const record = sdk.accounts.Proposal.fromArgs({ ...raw, status: size === 0
      ? { __kind: "Draft", timestamp: 1796385590 } : { __kind: "Executed", timestamp: 1796385590 } });
    data.store.set(address, { ...info, dataB64: record.serialize()[0].toString("base64") });
    const parent = await data.load();
    const first = size > 5 ? 6 : 1;
    const page = await batchPage(data.provider, parent, first, context().signal);
    assert.equal(page.size, size);
    assert.equal(page.executed, size);
    assert.equal(page.items.length, size > 5 ? 1 : size);
    assert.equal(page.items.at(-1)?.ordinal ?? 0, size);
  }
});

test("a rejected receipt and a wrong ephemeral signer bump cannot be presented as decoded transfers", async () => {
  const data = setup();
  const p = await data.load();
  const row = data.store.get(data.item(1))!;
  const decoded = decodeSquadsAccount(row, "VaultBatchTransaction");
  const altered = sdk.accounts.VaultBatchTransaction.fromArgs({ ...decoded,
    ephemeralSignerBumps: Uint8Array.of(decoded.ephemeralSignerBumps[0]! ^ 1) });
  data.store.set(row.address, { ...row, dataB64: altered.serialize()[0].toString("base64") });
  await assert.rejects(batchPage(data.provider, p, 1, context().signal), { code: "INVALID_DATA" });
  data.store.set(row.address, row);
  data.wrongHash();
  await assert.rejects(batchPage(data.provider, p, 1, context().signal));
});

test("a mixed batch binds shared lookup keys and every child to the page and progress being reviewed", async () => {
  const data = setup();
  const { key, template, table } = lookupFixture();
  const { message } = decodeSquadsAccount(template, "VaultTransaction");
  data.store.set(key, table);
  for (const i of [1, 4]) {
    const info = data.store.get(data.item(i))!;
    const child = decodeSquadsAccount(info, "VaultBatchTransaction");
    info.dataB64 = sdk.accounts.VaultBatchTransaction.fromArgs({ ...child, message }).serialize()[0].toString("base64");
  }
  const view = await data.load();
  const first = await batchPage(data.provider, view, 1, context().signal);
  const expected = [multisig, view.pdas.proposal, view.pdas.transaction, ...first.items.map(item => item.address), key];
  assert.deepEqual(first.read.accounts.map(row => row.address), expected);
  assert.deepEqual(data.verifiedCalls.filter(keys => keys.includes(key)), [expected]);
  assert.equal(first.items[1]?.actions[0]?.kind, "transfer");
  const read = data.rpc.readVerified.bind(data.rpc);
  data.rpc.readVerified = async (...args) => {
    if (args[0].includes(key)) data.update({ executedTransactionIndex: 4 });
    return read(...args);
  };
  await assert.rejects(batchPage(data.provider, view, 1, context().signal), /context changed/i);
});

test("the selected batch and its child page require the same pair of verified providers", async () => {
  const data = setup();
  const view = await data.load();
  const read = data.rpc.readVerified.bind(data.rpc);
  data.rpc.readVerified = async (...args) => {
    const value = await read(...args);
    if (args[0].includes(data.item(1))) value.read.endpoints[1] = "https://another.test";
    return value;
  };
  await assert.rejects(batchPage(data.provider, view, 1, context().signal), { code: "ENDPOINT_MISMATCH" });
});
test("only an absent child carries the matching public parent version and no endpoint details", async () => {
  const data = setup();
  const read = data.rpc.readVerified.bind(data.rpc);
  data.rpc.readVerified = async (...args) => {
    const result = await read(...args);
    result.read.endpoints = ["https://rpc-a.test/private?key=opaque-a", "https://rpc-b.test/private?key=opaque-b"];
    return result;
  };
  const p = await data.load();
  const before = batchVersion(p);
  assert.ok(before);
  data.store.delete(data.item(6));
  const page = () => batchPage(data.provider, p, 6, context().signal);
  const missing = (version: string) => (error: unknown) => {
    assert.ok(error instanceof Error && "code" in error && error.code === "NOT_FOUND");
    assert.ok("batchVersion" in error && error.batchVersion === version);
    assert.equal(Object.prototype.propertyIsEnumerable.call(error, "batchVersion"), false);
    assert.doesNotMatch([error.message, JSON.stringify(error), String(error.batchVersion)].join(" "), /rpc-|https|private|opaque/);
    return true;
  };
  await assert.rejects(page(), missing(before));
  data.update({ executedTransactionIndex: 4 });
  const after = batchVersion(await data.load());
  assert.ok(after && before !== after);
  // An item failure arrives before batchPage can compare its returned header.
  // It must never vouch for the old proposal still on screen.
  await assert.rejects(page(), missing(after));
  data.store.delete(p.pdas.proposal);
  await assert.rejects(page(), error => error instanceof Error && !("batchVersion" in error));
});

test("a missing child with an old absence receipt or changed parent evidence has no voting marker", async () => {
  for (const problem of ["old", "changed", "duplicate"] as const) {
    const data = setup();
    const p = await data.load();
    const key = data.item(6);
    data.store.delete(key);
    const read = data.rpc.readVerified.bind(data.rpc);
    data.rpc.readVerified = async (...args) => {
      if (problem === "changed" && args[0].includes(key)) data.update({ executedTransactionIndex: 4 });
      const result = await read(...args);
      if (args[0].includes(key)) {
        const receipt = result.read.accounts.find(a => a.address === key)!;
        if (problem === "old") receipt.slot--;
        if (problem === "duplicate") result.read.accounts.push({ ...receipt });
      }
      return result;
    };
    await assert.rejects(batchPage(data.provider, p, 6, context().signal), error =>
      error instanceof Error && "code" in error && error.code === "INVALID_DATA" && !("batchVersion" in error));
  }
});
