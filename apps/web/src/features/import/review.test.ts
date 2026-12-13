import assert from "node:assert/strict";
import { test } from "node:test";
import { ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { createBank } from "../send/dev/bank.ts";
import { transferMessage } from "./check/transfer.ts";
import { analyse, EndpointMismatchError, planImport, prepareImport, recheckImport, simulateImport } from "./plan.ts";

const CREATE_KEY = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const TO = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const CREATOR = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function fixture(mask = 7) {
  const bank = createBank({
    createKey: CREATE_KEY, threshold: 1, timeLock: 0, members: [{ key: CREATOR, mask }, { key: TO, mask: 6 }], rentCollector: null,
    vaultIndex: 1, vaultLamports: 9_000_000_000n, tokens: [{ mint: USDC, raw: 9_007_199_254_740_999n, decimals: 6 }],
  }, { confirmDelayMs: 0 });
  const { multisig, vault, rpc } = bank;
  const input = { multisig, vaultIndex: 1, creator: CREATOR, reviewedVault: vault };
  const opts = { vault, to: TO, lamports: 123_000_000n };
  const analysis = analyse(transferMessage(opts), multisig, 1);
  return { bank, rpc, multisig, vault, input, opts, analysis };
}

test("nonzero vault, exact checked-token amount and a matching associated account retain recipient ownership", async () => {
  const { input, rpc, vault, multisig, opts, bank } = fixture();
  const mint = new PublicKey(USDC);
  const payer = new PublicKey(vault);
  const owner = new PublicKey(TO);
  const source = getAssociatedTokenAddressSync(mint, payer, true);
  const target = getAssociatedTokenAddressSync(mint, owner, true);
  const extra = [
    createAssociatedTokenAccountIdempotentInstruction(payer, target, owner, mint),
    createTransferCheckedInstruction(source, mint, target, payer, 9_007_199_254_740_993n, 6),
  ];
  const analysis = analyse(transferMessage({ ...opts, omitTransfer: true, extra }), multisig, 1);
  assert.equal(analysis.restriction, null);
  const planned = await planImport(rpc, input, analysis);
  assert.deepEqual(planned.recipients, [{ account: target.toBase58(), owner: TO, createsAccount: true }]);
  assert.equal(planned.analysis.actions.find((a) => a.kind === "transfer")?.amount, "9007199254.740993");
  const check = await simulateImport(rpc, planned, CREATOR);
  assert.equal(check.verdict, "confirmed");
  assert.equal(check.diffs.find((d) => d.account === target.toBase58() && d.asset.mint === USDC)?.after, "9007199254740993");
  const prepared = await prepareImport(rpc, input, planned, true);
  assert.ok(prepared.ok);
  const mintInfo = bank.read(USDC)!;
  mintInfo.data[36] = 4;
  await recheckImport(rpc, input, planned, true, check, prepared.value);
  mintInfo.data[42] = 5;
  mintInfo.data[44] = 9;
  await assert.rejects(prepareImport(rpc, input, planned, true), /decimal precision/);
});

test("unsafe accounts, unmatched token creates, decimals and extensions cannot reach the wallet", async () => {
  const { input, rpc, vault, multisig, opts, bank } = fixture();
  const mint = new PublicKey(USDC);
  const payer = new PublicKey(vault);
  const owner = new PublicKey(TO);
  const source = getAssociatedTokenAddressSync(mint, payer, true);
  const target = getAssociatedTokenAddressSync(mint, owner, true);
  const create = createAssociatedTokenAccountIdempotentInstruction(payer, target, owner, mint);
  const transfer = createTransferCheckedInstruction(source, mint, target, payer, 1n, 6);
  const decode = (...extra: TransactionInstruction[]) => analyse(transferMessage({ ...opts, omitTransfer: true, extra }), multisig, 1);
  assert.ok(decode(create).restriction);
  assert.ok(decode(create, createTransferCheckedInstruction(source, mint, target, payer, 1n, 9)).restriction);
  await assert.rejects(planImport(rpc, input, decode(transfer)), { code: "unsupported" });
  const sourceInfo = bank.read(source.toBase58())!;
  sourceInfo.data[108] = 2;
  await assert.rejects(planImport(rpc, input, decode(create, transfer)), /frozen/);
  sourceInfo.data[108] = 1;
  const info = bank.read(USDC)!;
  info.data = Uint8Array.from([...info.data, 1]);
  await assert.rejects(planImport(rpc, input, decode(create, transfer)), /extension/);
  const badSol = analyse(transferMessage({ ...opts, to: USDC }), multisig, 1);
  await assert.rejects(planImport(rpc, input, badSol), /destination/);
});

test("unknown instructions, bad flags, zero amount, unsafe memo, and malformed or repeated budgets fail closed", async () => {
  const { multisig, vault, opts, input, rpc } = fixture();
  const decode = (extra: TransactionInstruction[]) => analyse(transferMessage({ ...opts, extra }), multisig, 1);
  const memo = (text: string) => new TransactionInstruction({
    programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from(text),
  });
  assert.equal(decode([memo("Invoice 004")]).restriction, null);
  assert.ok(decode([memo("Invoice\u202E004")]).restriction);
  const unknown = decode([new TransactionInstruction({ programId: new PublicKey(CREATOR), keys: [], data: Buffer.from([1]) })]);
  await assert.rejects(planImport(rpc, input, unknown), { code: "unsupported" });
  const budget = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 89 });
  assert.throws(() => decode([budget, budget]), { code: "malformed" });
  budget.data = Buffer.from([3]);
  assert.throws(() => decode([budget]), { code: "malformed" });
  const altered = SystemProgram.transfer({ fromPubkey: new PublicKey(vault), toPubkey: new PublicKey(TO), lamports: 1n });
  altered.keys[1]!.isWritable = false;
  assert.ok(analyse(transferMessage({ ...opts, omitTransfer: true, extra: [altered] }), multisig, 1).restriction);
  assert.ok(analyse(transferMessage({ ...opts, lamports: 0n }), multisig, 1).restriction);
});

test("a stale, reordered or mismatched dual read cannot substantiate a plan", async () => {
  for (const scenario of ["pair", "match", "proof", "hash", "stale", "missing"] as const) {
    const { rpc, input, analysis } = fixture();
    const read = rpc.readVerified;
    rpc.readVerified = async (addresses, options) => {
      const result = await read(addresses, options);
      switch (scenario) {
        case "pair": result.read.endpoints = ["https://a.same.test", "https://b.same.test"]; break;
        case "match": result.read.match = false; break;
        case "proof": result.read.accounts.reverse(); break;
        case "hash": result.read.accounts[1]!.dataHash = "0".repeat(64); break;
        case "stale": result.read.accounts[1]!.slot = 10; break;
        case "missing": result.accounts.pop(); break;
      }
      return result;
    };
    await assert.rejects(planImport(rpc, input, analysis, 100), scenario === "pair" || scenario === "match" ? EndpointMismatchError : { code: "missing" });
  }
});

test("vault derivation and fresh membership are mandatory, approval requires an additional voting role", async () => {
  const { input, rpc, analysis } = fixture(1);
  await assert.rejects(planImport(rpc, { ...input, reviewedVault: TO }, analysis), { code: "vaultMismatch" });
  await assert.rejects(planImport(rpc, { ...input, creator: TO }, analysis), { code: "notMember" });
  const planned = await planImport(rpc, input, analysis);
  await assert.rejects(prepareImport(rpc, input, planned, true), { code: "notMember" });
  assert.ok((await prepareImport(rpc, input, planned, false)).ok);
});

test("every change after review invalidates the proposal, including a changed simulation or prepared bytes", async () => {
  const { input, rpc, analysis, bank, vault } = fixture();
  const planned = await planImport(rpc, input, analysis);
  const check = await simulateImport(rpc, planned, CREATOR);
  const prepared = await prepareImport(rpc, input, planned, false);
  assert.ok(prepared.ok);
  const { value } = prepared;
  await recheckImport(rpc, input, planned, false, check, value);
  const refusal = { code: "changed" };
  await assert.rejects(recheckImport(rpc, input, planned, false, { ...check, verdict: "unconfirmed" }, value), refusal);
  await assert.rejects(recheckImport(rpc, input, planned, false, { ...check, diffs: [] }, value), refusal);
  await assert.rejects(recheckImport(rpc, input, planned, true, check, value), refusal);
  await assert.rejects(recheckImport(rpc, input, planned, false, check, value, {
    endpoints: [] as never, checkBlockhashExpiry: async () => ({ state: "expired", blockHeight: 1, heights: [1, 1], slots: [1, 1], endpoints: ["https://a.test", "https://b.test"] }),
  }), /expired/);
  const altered = structuredClone(value);
  altered.checked.bytes[0] = 255;
  await assert.rejects(recheckImport(rpc, input, planned, false, check, altered), refusal);
  const copy = structuredClone(planned);
  copy.analysis.instructions[0]!.keys[1]!.pubkey = CREATE_KEY;
  await assert.rejects(prepareImport(rpc, input, copy, false), refusal);
  bank.read(vault)!.lamports -= 1n;
  await assert.rejects(prepareImport(rpc, input, planned, false), refusal);
});

test("insufficient SOL reserve and missing balance changes cannot pass the final check", async () => {
  const { input, rpc, multisig, opts } = fixture();
  const analysis = analyse(transferMessage({ ...opts, lamports: 8_999_999_999n }), multisig, 1);
  const planned = await planImport(rpc, input, analysis);
  const check = await simulateImport(rpc, planned, CREATOR);
  assert.equal(check.verdict, "unconfirmed");
  assert.equal(check.reason, "insufficientFunds");
});
