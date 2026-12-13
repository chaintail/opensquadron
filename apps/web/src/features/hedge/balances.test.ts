import assert from "node:assert/strict";
import { test } from "node:test";
import type { AccountInfo, Rpc } from "@opensquadron/contracts";
import { associatedTokenAddress, TOKEN_PROGRAM } from "@opensquadron/solana";
import { sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { makeSplTokenAccount, makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { VERIFIED_USDC_MINT as usdc, WRAPPED_SOL_MINT } from "../../data/live/tokens.ts";
import { expired, fundingFor, STALE, trackedHoldings } from "./balances.ts";
import { createFixtureChain } from "./engine/fixture.ts";
import { previewFunding } from "./engine/funding.ts";
import { ledgerData } from "./ledger.ts";

const { snapshot, overview } = ledgerData();
const vault = snapshot.vaults[0]!.address;
const { multisig } = snapshot;
const ata = associatedTokenAddress(vault, usdc, TOKEN_PROGRAM);
const phoenix = phoenixTraderAddress(vault, 0, 0);
const known = trackedHoldings(overview, multisig);
const amount = 59_844_000n;
const token = makeSplTokenAccount(ata, usdc, vault, amount);

function pair(trader: AccountInfo | null, usdcAccount: AccountInfo | null = token): Rpc {
  const chain = createFixtureChain(snapshot);
  return {
    ...chain,
    async readVerified(keys, options) {
      assert.deepEqual(keys, [phoenix, ata]);
      assert.equal(options?.commitment, "finalized");
      const accounts = [trader, usdcAccount];
      const proofs = accounts.map((a, i) => ({
        dataHash: sha256Hex(a ? Uint8Array.of(1, ...Buffer.from(a.dataB64, "base64")) : Uint8Array.of(0)),
        slot: a?.slot ?? snapshot.slot, address: keys[i]!,
      }));
      return { accounts, read: { accounts: proofs, endpoints: ["https://first.invalid", "https://second.invalid"], match: true } };
    },
  };
}

test("sparse native SOL uses exact amounts and excludes WSOL, venue equity and ticker imitations", () => {
  const o = structuredClone(overview);
  const index = 255, address = vaultPda(multisig, index);
  o.snapshot.vaults.push({ index, address });
  const row = { ...o.balances[0]!, owner: address, vaultIndex: index, amount: "9007199254740993" };
  o.balances.push(row, { ...row, asset: { mint: WRAPPED_SOL_MINT, decimals: 9, symbol: "SOL" } },
    { ...row, asset: { mint: vault, symbol: "SOL", decimals: 9 } }, { ...row, holder: "phoenix" });
  const result = trackedHoldings(o, multisig);
  assert.equal(result.total, "9007201.252340993");
  assert.deepEqual(result.rows.map(r => [r.index, r.sol]), [[0, "1.9976"], [1, "0"], [255, "9007199.254740993"]]);
  assert.equal(result.wrapped, true);
});

test("distinct missing row, missing Vault 0, zero, wrong owner, duplicate or impossible vault", () => {
  assert.equal(known.total, "1.9976");
  const o = structuredClone(overview);
  const removed = o.balances.pop()!;
  assert.equal(trackedHoldings(o, multisig).total, null);
  o.balances = [removed];
  o.snapshot.vaults.shift();
  const outside = trackedHoldings(o, multisig);
  assert.equal(outside.total, "0");
  assert.match(fundingFor(outside, undefined, "jupiter", "2", false).problem!, /isn’t tracked/);
  for (const change of [
    (x: typeof overview) => { x.balances[0]!.owner = ata; },
    (x: typeof overview) => { x.balances.push(x.balances[0]!); },
    (x: typeof overview) => { x.balances[1]!.asset.decimals = 9; },
    (x: typeof overview) => { x.snapshot.vaults[0]!.address = ata; },
    (x: typeof overview) => { x.snapshot.vaults[1]!.index = 256; },
    (x: typeof overview) => { x.snapshot.vaults.push(x.snapshot.vaults[1]!); },
  ]) {
    const bad = structuredClone(overview);
    change(bad);
    assert.equal(trackedHoldings(bad, multisig).total, null);
  }
});

test("timing boundaries and a future or missing observation refuse old authority", async () => {
  assert.equal(expired(1000, 60_999), false);
  for (const now of [61_000, 999]) assert.equal(expired(1000, now), true);
  assert.equal(expired(NaN, 1000), true);
  const read = await previewFunding(pair(null), vault);
  assert.deepEqual(fundingFor(known, read, "jupiter", "1", false, STALE), { debit: null, problem: STALE });
  assert.equal(fundingFor(known, undefined, "jupiter", "1", false).debit, null);
});

test("exact source amount, a millionth short and the source changing underneath an overview", async () => {
  const read = await previewFunding(pair(null), vault);
  assert.equal(fundingFor(known, read, "jupiter", "59.844", false).problem, undefined);
  assert.equal(fundingFor(known, read, "jupiter", "59.844001", false).shortage, "0.000001");
  const changed = await previewFunding(pair(null, makeSplTokenAccount(ata, usdc, vault, amount + 1n)), vault);
  assert.match(fundingFor(known, changed, "jupiter", "1", false).problem!, /disagree/);
  const missing = await previewFunding(pair(null, null), vault);
  assert.equal(missing.trader.state, "missing");
  assert.equal(missing.account.state, "missing");
});

test("bad program, mint, layout, freeze, authority and execution flags never create usable funds", async () => {
  const raw = Buffer.from(token.dataB64, "base64");
  raw[108] = 2;
  const frozen = { ...token, dataB64: raw.toString("base64") };
  const result = await previewFunding(pair(null, frozen), vault);
  assert.deepEqual(result.account, { state: "frozen", amount: "59.844" });
  assert.match(fundingFor(known, result, "jupiter", "1", false).problem!, /frozen/);
  for (const bad of [{ ...token, owner: vault }, { ...token, executable: true }, { ...token, dataB64: "AQ==" },
    makeSplTokenAccount(ata, vault, vault, amount), makeSplTokenAccount(ata, usdc, multisig, amount)]) {
    const read = await previewFunding(pair(null, bad), vault);
    assert.equal(read.account.state, "invalid");
    assert.ok(fundingFor(known, read, "jupiter", "1", false).problem);
  }
});

test("a mismatched provider, receipt, address or repeated host never produces fallback balances", async () => {
  const source = pair(null);
  for (const change of ["disagree", "receipt", "address", "host"]) {
    const rpc: Rpc = { ...source, async readVerified(keys, options) {
      const r = await source.readVerified(keys, options);
      if (change === "disagree") r.read.match = false;
      if (change === "receipt") r.read.accounts[1]!.dataHash = "0".repeat(64);
      if (change === "address") r.accounts[1] = { ...token, address: vault };
      if (change === "host") r.read.endpoints[1] = "https://first.invalid/other";
      return r;
    } };
    await assert.rejects(previewFunding(rpc, vault));
  }
});

test("a separate Phoenix deposit covers the exact gap, including signed debt, with no automatic split on drafts", async () => {
  for (const [collateralQuoteLots, debit] of [[49_000_000n, "0"], [35_999_999n, "7.500001"], [-1n, "43.500001"]] as const) {
    const trader = makeTraderAccount({ authority: vault, address: phoenix, collateralQuoteLots });
    const read = await previewFunding(pair(trader), vault);
    assert.equal(read.trader.state, "ready");
    const result = fundingFor(known, read, "phoenix", "43.5", false);
    assert.equal(result.debit, debit);
    assert.equal(result.problem, undefined);
    assert.equal(!!fundingFor(known, read, "phoenix", "43.5", true).problem, debit !== "0");
  }
});

test("locked deposits remain inside the Phoenix builder balance, without inferring free margin", async () => {
  const trader = makeTraderAccount({ authority: vault, address: phoenix, collateralQuoteLots: 40_000_000n,
    positions: [
      { assetId: 1, baseLotPosition: -2n, virtualQuoteLotPosition: 5n, cumulativeFundingSnapshot: 0n },
      // Phoenix's locked-deposit entry stores locked and consumed quote lots.
      { assetId: 0xffff0001, baseLotPosition: 9_000_000n, virtualQuoteLotPosition: 1n, cumulativeFundingSnapshot: 0n },
    ] });
  const read = await previewFunding(pair(trader), vault);
  assert.deepEqual(read.trader, { state: "ready", locked: "8.999999", collateral: "40", positions: true });
  assert.equal(fundingFor(known, read, "phoenix", "43.5", false).debit, "3.5");
});

test("an invalid trader never proves setup and existing margin does not require an associated account", async () => {
  const trader = makeTraderAccount({ authority: vault, address: phoenix, collateralQuoteLots: 50_000_000n });
  const read = await previewFunding(pair(trader, null), vault);
  assert.equal(read.trader.state, "ready");
  assert.equal(read.account.state, "missing");
  assert.equal(fundingFor(known, read, "phoenix", "43.5", false).problem, undefined);
  const bad = await previewFunding(pair({ ...trader, dataB64: "Ag==" }), vault);
  assert.equal(bad.trader.state, "invalid");
  assert.ok(fundingFor(known, bad, "phoenix", "43.5", false).problem);
});
