import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import { createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import type { Rpc, SimulationResult } from "@opensquadron/contracts";
import { sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { createBank } from "../send/dev/bank.ts";
import { TREASURER as creator } from "../send/check/constants.ts";
import { native, first, second, mint, mixedPayments } from "./check/payments.ts";
import vector from "./check/site-payments.json" with { type: "json" };
import { toBase64, transferMessage } from "./check/transfer.ts";
import { checkRequest } from "./request.ts";
import { analyse, carriedActions, planImport, prepareImport, recheckImport, simulateImport } from "./plan.ts";
import { accountDeposit, assetLabel, creationAccounts, paymentSummary } from "./payments.ts";

const { createKey, multisig, vault, vaultIndex } = vector;
const input = { multisig, vaultIndex, creator, reviewedVault: vault };
const request = { multisig, vaultIndex, vaultAddress: vault, origin: "https://payments.example" };
const token = { mint, decimals: 6, raw: 9_007_199_254_740_999n };
const bank = (existing = false) => createBank({
  createKey, threshold: 1, timeLock: 60, members: [{ key: creator, mask: 7 }], rentCollector: null,
  vaultIndex, vaultLamports: 7_000_000_000n, tokens: [token, ...(existing ? [{ ...token, raw: 5n, owner: first }] : [])],
});

function altered(rpc: Rpc, change: (entries: NonNullable<SimulationResult["accounts"]>) => void): Rpc {
  return { ...rpc, simulate: async (wire, options) => {
    const result = await rpc.simulate(wire, options);
    if (result.accounts) change(result.accounts);
    return result;
  } };
}

for (const version of ["legacy", "v0"] as const) {
  test(`${version} interoperable site packet preserves four ordered SOL payments, repeated address and compact bytes`, async () => {
    const { rpc, sent } = bank();
    const wire = vector[version];
    const checked = checkRequest({ ...request, transaction: wire.transaction }, "mainnet-beta");
    assert.ok(checked.ok);
    assert.equal(sha256Hex(checked.pasted.bytes), wire.transactionSha256);
    const analysis = analyse(checked.pasted.message, multisig, vaultIndex);
    assert.equal(analysis.payloadHash, wire.compactSha256);
    const planned = await planImport(rpc, input, analysis);
    const summary = paymentSummary(analysis, planned.recipients);
    assert.equal(summary.ownerCount, 3);
    assert.equal(summary.duplicates, 1);
    assert.equal(summary.byAction.get(3)?.repeated, 1);
    assert.equal(summary.byAction.get(3)?.ownerSubtotal, "0.246913578");
    assert.deepEqual(summary.totals.map(t => [t.amount, t.mint, t.decimals]), [["0.746913586", "SOL", 9]]);
    assert.equal(summary.totals[0]?.amount, vector.total);
    assert.deepEqual([...summary.byAction.values()].map(p => [p.recipient?.owner, p.action.amount]),
      vector.payments.map(p => [p.recipient, p.amount]));
    const check = await simulateImport(rpc, planned, creator);
    assert.equal(check.verdict, "confirmed");
    const made = await prepareImport(rpc, input, planned, false);
    assert.ok(made.ok);
    assert.deepEqual(carriedActions(made.value, planned)?.actions, analysis.actions);
    assert.equal(made.value.wireHash, sha256Hex(made.value.checked.bytes));
    assert.equal(made.value.intent.action, "vault.create");
    await recheckImport(rpc, input, planned, false, check, made.value);
    assert.equal(sent.length, 0);
  });

  test(`${version} mixed SOL and token requests verify repeat credits, two rents and the reviewed proposal deposit`, async () => {
    const { rpc } = bank();
    const { message, targets } = mixedPayments(vault, version);
    const analysis = analyse(message, multisig, vaultIndex);
    assert.equal(analysis.restriction, null);
    assert.equal(paymentSummary(analysis).ownerCount, null);
    const planned = await planImport(rpc, input, analysis);
    const summary = paymentSummary(analysis, planned.recipients);
    assert.equal(summary.ownerCount, 3);
    assert.equal(summary.duplicates, 0);
    assert.equal(summary.byAction.get(5)?.sameOwner, 2);
    assert.equal(summary.byAction.get(5)?.ownerSubtotal, "1.000002");
    assert.deepEqual(summary.totals.map(t => [t.mint, t.decimals, t.amount]), [
      ["SOL", 9, "0.123456789"], [mint, 6, "4.000001"],
    ]);
    assert.deepEqual(planned.recipients.map(t => t.owner), [native, first, second, first]);
    assert.deepEqual(creationAccounts(planned.recipients), targets);
    const check = await simulateImport(rpc, planned, creator);
    assert.equal(check.verdict, "confirmed");
    assert.deepEqual(targets.map(account => accountDeposit(check, account)), ["0.00203928", "0.00203928"]);
    assert.equal(check.diffs.find(d => d.account === vault)?.after, "6872464651");
    const made = await prepareImport(rpc, input, planned, false);
    assert.ok(made.ok);
    assert.equal(made.value.proposalRent, "0.0037");
    await recheckImport(rpc, input, planned, false, check, made.value);
  });
}

test("one request is one unsigned packet, never two concatenated, signed, or independent requests", () => {
  const bytes = Buffer.from(vector.v0.transaction, "base64");
  const signed = VersionedTransaction.deserialize(bytes);
  signed.signatures[0]![0] = 1;
  for (const transaction of [
    toBase64(Buffer.concat([bytes, bytes])), vector.legacy.transaction + "\n" + vector.v0.transaction,
    [vector.legacy.transaction, vector.v0.transaction] as unknown as string, toBase64(signed.serialize()),
  ]) {
    assert.equal(checkRequest({ ...request, transaction }, "mainnet-beta").ok, false);
  }
});

test("five recipients have no artificial cutoff and share one reviewed proposal", async () => {
  const { rpc } = bank();
  const extra = [4, 5, 6, 7].map(i => SystemProgram.transfer({
    fromPubkey: new PublicKey(vault), toPubkey: new PublicKey(vaultPda(multisig, i)), lamports: 100_000_000n,
  }));
  const analysis = analyse(transferMessage({ vault, to: native, lamports: 1n, extra }), multisig, vaultIndex);
  const planned = await planImport(rpc, input, analysis);
  assert.equal(paymentSummary(analysis, planned.recipients).ownerCount, 5);
  assert.equal((await simulateImport(rpc, planned, creator)).verdict, "confirmed");
  assert.ok((await prepareImport(rpc, input, planned, false)).ok);
});

test("SOL credits, new ATA funding, token owners, and token balances must all match in a single simulation", async () => {
  const { rpc } = bank();
  const { message, targets } = mixedPayments(vault);
  const planned = await planImport(rpc, input, analyse(message, multisig, vaultIndex));
  for (const address of [native, targets[0]!, targets[1]!, vault]) {
    const fake = altered(rpc, accounts => {
      const target = accounts.find(a => a?.address === address)!;
      target.lamports = (BigInt(target.lamports) - 1n).toString();
    });
    assert.equal((await simulateImport(fake, planned, creator)).verdict, "contradicted", address);
  }
  for (const offset of [32, 64]) {
    const fake = altered(rpc, accounts => {
      const dest = accounts.find(a => a?.address === targets[1])!;
      const data = Buffer.from(dest.dataB64, "base64");
      data[offset] = data[offset]! ^ 1;
      dest.dataB64 = data.toString("base64");
    });
    assert.equal((await simulateImport(fake, planned, creator)).verdict, "contradicted");
  }
});

test("disguised labels and owner aliases never combine two mint identities or lose precision", () => {
  const { message } = mixedPayments(vault);
  const analysis = analyse(message, multisig, vaultIndex);
  const unknownMint = vaultPda(multisig, 30);
  const one = analysis.actions[2]!;
  const two = analysis.actions[4]!;
  assert.ok(one.kind === "transfer" && two.kind === "transfer");
  one.asset.symbol = "SOL";
  one.amount = "9007199254.740993";
  two.asset = { symbol: "USDC", mint: unknownMint, decimals: 6 };
  const summary = paymentSummary(analysis);
  assert.deepEqual(summary.totals.map(t => [t.label, t.amount]), [
    ["SOL", "0.123456789"], ["USDC", "9007199254.740994"], ["unverified token", "2.999999"],
  ]);
  assert.equal(assetLabel(mint, 9), "unverified token");
  assert.equal(assetLabel("So11111111111111111111111111111111111111112", 9), "Wrapped SOL");
});

test("an existing token account with the same address and balance but a changed owner blocks release", async () => {
  const { rpc, read, sent } = bank(true);
  const payer = new PublicKey(vault);
  const asset = new PublicKey(mint);
  const source = getAssociatedTokenAddressSync(asset, payer, true);
  const dest = getAssociatedTokenAddressSync(asset, new PublicKey(first), true);
  const ix = createTransferCheckedInstruction(source, asset, dest, payer, 9_007_199_254_740_993n, 6);
  const analysis = analyse(transferMessage({ vault, to: first, lamports: 1n, extra: [ix] }), multisig, vaultIndex);
  const planned = await planImport(rpc, input, analysis);
  const summary = paymentSummary(analysis, planned.recipients);
  assert.equal(summary.ownerCount, 1);
  assert.equal(summary.byAction.get(1)?.sameOwner, 1);
  const check = await simulateImport(rpc, planned, creator);
  assert.equal(check.verdict, "confirmed");
  const made = await prepareImport(rpc, input, planned, false);
  assert.ok(made.ok);
  read(dest.toBase58())!.data.set(new PublicKey(second).toBytes(), 32);
  await assert.rejects(recheckImport(rpc, input, planned, false, check, made.value), { code: "changed" });
  await assert.rejects(prepareImport(rpc, input, planned, false), { code: "changed" });
  assert.equal(sent.length, 0);
});

test("the wallet handoff requires the same charges, checked wire and every recipient", async () => {
  const { rpc, sent } = bank();
  const { message } = mixedPayments(vault);
  const planned = await planImport(rpc, input, analyse(message, multisig, vaultIndex));
  const check = await simulateImport(rpc, planned, creator);
  const made = await prepareImport(rpc, input, planned, false);
  assert.ok(made.ok);
  const verify = (client: Rpc, value = made.value) => recheckImport(client, input, planned, false, check, value);
  await assert.rejects(verify(rpc, { ...made.value, wireHash: "0".repeat(64) }), { code: "changed" });
  await assert.rejects(verify(altered(rpc, entries => {
    if (entries.length === 2) entries[1]!.lamports = "2345678";
  })), /proposal rent changed/);
  planned.recipients.reverse();
  await assert.rejects(verify(rpc), { code: "changed" });
  assert.equal(sent.length, 0);
});
