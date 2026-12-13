import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@opensquadron/contracts";
import type { Policy } from "@opensquadron/contracts/agentic";
import { preparePolicy } from "@opensquadron/policy";
import { createFixtureData, FIXTURE_USDC } from "../../data/fixture/index.ts";
import { base58Encode, DEFAULT_POLICY, signedPolicy } from "./model.ts";
import { displayAsset, displayAssets, heldAssets, priceLine } from "./assets.ts";
import { knownPolicy, readActivePolicy } from "./active.ts";

test("a stablecoin label follows a pinned mint, precision and supported token programs", () => {
  const asset = { mint: FIXTURE_USDC, decimals: 6, symbol: "SOL" };
  assert.equal(displayAsset({ asset }), "USDC");
  for (const tokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const valid = { ...asset, tokenProgram };
    assert.equal(displayAsset({ asset: valid }), "USDC");
  }
  const forged = { ...asset, symbol: "USDC", mint: "1".repeat(32) };
  assert.notEqual(displayAsset({ asset: forged }), "USDC");
  assert.notEqual(displayAsset({ asset: { ...asset, decimals: 9 } }), "USDC");
  const unsupported = { ...asset, tokenProgram: "1".repeat(32) };
  assert.notEqual(displayAsset({ asset: unsupported }), "USDC");
  const mismatched = { asset: { ...asset, tokenProgram: TOKEN_PROGRAM_ID }, tokenProgram: TOKEN_2022_PROGRAM_ID };
  assert.notEqual(displayAsset(mismatched), "USDC");
  const rows = createFixtureData().overview.balances.filter(b => b.asset.mint === FIXTURE_USDC);
  const unknown = rows.map((b, i) => i ? b : { ...b, asset: unsupported });
  assert.notEqual(displayAssets(unknown).get(FIXTURE_USDC)?.symbol, "USDC");
});

test("a fresh active policy binds the signed version, multisig, threshold, fallbacks and local reference", async () => {
  const snapshot = createFixtureData().snapshot;
  const { multisig } = snapshot;
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const key = base58Encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  snapshot.members[0]!.key = key;
  const sign = async (version: number, limit = 70) => {
    const body = { ...DEFAULT_POLICY, version, maxSingleAssetPct: limit };
    const { hash, message } = await preparePolicy(multisig, body);
    const signature = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message));
    return signedPolicy(body, hash, key, new Uint8Array(signature));
  };
  const url = "https://local.example";
  const original = globalThis.fetch;
  let record: Policy | null = null;
  let status = "approved", count = 0;
  const missing = (code: string) => Response.json({ error: { code } }, { status: 404 });
  globalThis.fetch = async (input, init) => {
    count++;
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    const route = String(input).split(multisig)[1];
    if (route === "/policy") return record ? Response.json(record) : missing("POLICY_NOT_FOUND");
    if (route === "/policy/pending") return missing("PENDING_POLICY_NOT_FOUND");
    assert.equal(route, "/agent");
    if (!record || status === "missing") return missing("AGENT_NOT_FOUND");
    const valid = status === "approved";
    const approval = { state: status, policyHash: record.hash, version: record.version, message: "Local" };
    return Response.json({
      multisig, key: snapshot.members.find(m => m.kind === "agent")!.key, label: "Local", state: "active",
      duties: ["watch"], mode: "rule", provider: "none", proposalsCreated: 0, createdAt: 1, rentLamports: "0",
      policyApproval: status === "unverified" || status === "invalid" ? approval : {
        ...approval, threshold: 2, validSignatures: valid ? 2 : 1, remainingSignatures: valid ? 0 : 1,
        signers: valid ? [key, snapshot.members[1]!.key] : [key],
      },
      pendingPolicyApproval: null,
    });
  };
  try {
    const read = () => readActivePolicy(url, multisig, snapshot, undefined, "devnet");
    await assert.rejects(readActivePolicy("", multisig, snapshot));
    await assert.rejects(readActivePolicy(url, "1".repeat(32), snapshot));
    await assert.rejects(readActivePolicy(url, multisig, snapshot, AbortSignal.abort()));
    assert.equal(count, 0);
    assert.equal(await read(), null);
    record = await sign(3);
    assert.equal((await read())?.hash, record.hash);
    assert.equal(count, 6);
    assert.deepEqual(knownPolicy(multisig, "devnet"), { hash: record.hash, version: 3 });
    assert.equal(knownPolicy(multisig, "mainnet-beta"), null);
    for (status of ["waitingForSignatures", "unverified", "invalid", "missing"]) await assert.rejects(read());
    status = "approved";
    const validRecord = record;
    record = { ...validRecord, maxLeverage: "5" };
    await assert.rejects(read());
    record = await sign(2);
    await assert.rejects(read(), /previously verified/);
    record = await sign(3, 90);
    await assert.rejects(read(), /previously verified/);
    record = null;
    await assert.rejects(read(), /previously verified/);
    record = await sign(4);
    assert.equal((await read())?.version, 4);
    snapshot.members[0]!.vote = false;
    await assert.rejects(read());
    snapshot.members[0]!.vote = true;
    snapshot.threshold = 3;
    await assert.rejects(read());
  } finally {
    globalThis.fetch = original;
  }
});

test("a price refresh uses exact vault units and only distinct fresh pools for the displayed mint", () => {
  const now = 1_796_385_604_000;
  const mint = "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ";
  const holding = {
    holder: "vault" as const, vaultIndex: 0, owner: "1".repeat(32),
    asset: { mint, decimals: 9, symbol: "USDC" }, amount: "25000000000000", valueUsd: "990000.75",
  };
  const [item] = heldAssets([holding, holding, { ...holding, holder: "jupiter" }], now);
  assert.ok(item);
  assert.equal(item.amount, "50000");
  const pool = { baseMint: mint, quoteMint: FIXTURE_USDC, dex: "Venue", pool: "P", reserveUsd: "200000",
    volume24hUsd: "0", source: "coingecko" as const, observedAt: now - 120_000 };
  const source = { source: "coingecko", value: "0.2", observedAt: now, sourceAt: now - 120_000, stale: false };
  const valid = priceLine(item, source, [pool, pool, { ...pool, pool: "other", baseMint: "SOL", reserveUsd: "9000000" }], now);
  assert.equal(valid.tail?.mark, "10000");
  assert.equal(valid.tail?.gap, "−9.1%");
  assert.equal(valid.poolUsd, "200000");
  assert.equal(priceLine(item, source, [{ ...pool, observedAt: now + 1 }], now).tail, null);
  assert.equal(priceLine(item, source, [{ ...pool, observedAt: now - 120_001 }], now).poolUsd, null);
  for (const input of [null, { ...source, stale: true }, { ...source, sourceAt: now - 120_001 }, { ...source, value: "0" }]) {
    assert.equal(priceLine(item, input, [pool], now).tail, null);
  }
});
