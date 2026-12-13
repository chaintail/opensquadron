import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SystemProgram, VersionedTransaction } from "@solana/web3.js";
import type { AccountInfo, Rpc, ValuedBalance } from "@opensquadron/contracts";
import { associatedTokenAddress } from "@opensquadron/solana";
import { sha256Hex } from "@opensquadron/txcheck";
import { createPhoenixVenue, phoenixTraderAddress, PHOENIX_CANONICAL_MINT, PHOENIX_USDC_MINT } from "@opensquadron/venue-phoenix";
import { makeChainCtx, makeSplTokenAccount, makeTraderAccount, OTHER_DELEGATE, recordingMeta } from "@opensquadron/venue-phoenix/testing";
import { createVenueRegistry } from "@opensquadron/venues";
import { ledgerData } from "../hedge/ledger.ts";
import { compileVaultMessage } from "../hedge/engine/build.ts";
import { createFixtureChain } from "../hedge/engine/fixture.ts";
import { providers, settings } from "../hedge/fixtures/network.ts";
import { checkReturnMessage, priorPhoenixProposal } from "./marginChecks.ts";
import { prepareReturn, submitReturn, type ReturnSession } from "./marginReturn.ts";

const gate = readFileSync(new URL("../../../../../proof/gates/x1b.json", import.meta.url), "utf8");
const slot = recordingMeta.rpcSlot;
const snapshot = { ...ledgerData().snapshot, transactionIndex: "0", slot };
const creator = snapshot.members.find(m => m.initiate)!.key;
const vault = snapshot.vaults[0]!.address;
const usdc = associatedTokenAddress(vault, PHOENIX_USDC_MINT);
const phx = associatedTokenAddress(vault, PHOENIX_CANONICAL_MINT);
const trader = phoenixTraderAddress(vault, 0, 0);
const row: ValuedBalance = {
  holder: "phoenix", owner: vault, vaultIndex: 0, amount: "4998495", valueUsd: "4.998495",
  asset: { mint: PHOENIX_USDC_MINT, decimals: 6, symbol: "USDC" },
  price: { value: "1", observedAt: recordingMeta.observedAt, slot, stale: false, source: "phoenix" },
};
const hosts: [string, string] = [settings.rpcPrimary, settings.rpcSecondary];
const payer: AccountInfo = { address: creator, owner: SystemProgram.programId.toBase58(), lamports: "1000000000", executable: false, dataB64: "", slot };
const traderAccount = (value: bigint, flags: number) =>
  makeTraderAccount({ address: trader, authority: vault, collateralQuoteLots: value, flags });

function world() {
  const ctl = { now: recordingMeta.observedAt, match: true, permitted: true, active: true, missingGate: false,
    wallet: 0, saved: 0, attempts: 0, short: false, changedFee: false, expired: false, noAta: false, blocked: false };
  const fixture = createFixtureChain(snapshot);
  const rpc: Rpc = {
    ...fixture, endpoint: hosts[0],
    async readVerified(keys) {
      const account = traderAccount(4_998_495n, ctl.permitted ? 62 : 30);
      const venue = makeChainCtx({ vault, trader: account, vaultPhx: ctl.noAta ? null : 0n });
      const squad = ctl.blocked ? createFixtureChain({ ...snapshot, members: snapshot.members.map(m =>
        m.key === creator ? { ...m, initiate: false } : m) }) : fixture;
      const accounts = await Promise.all(keys.map(k => k === creator ? payer :
        k === snapshot.multisig ? squad.getAccount(k) : venue.rpc.getAccount(k)));
      return { accounts, read: { match: ctl.match, endpoints: hosts, accounts: accounts.map((a, i) => ({
        slot, address: keys[i]!, dataHash: sha256Hex(Buffer.concat([Buffer.of(a ? 1 : 0), Buffer.from(a?.dataB64 ?? "", "base64")])),
      })) } };
    },
    async send() { assert.fail("No broadcasts"); },
  };
  const post = (side: number): Rpc => ({
    ...rpc, endpoint: hosts[side]!,
    async simulate(b64, opts) {
      const tx = VersionedTransaction.deserialize(Buffer.from(b64, "base64"));
      assert.equal(tx.message.staticAccountKeys[0]!.toBase58(), creator);
      assert.equal(opts.sigVerify, false);
      assert.ok(tx.signatures.every(sig => sig.every(byte => byte === 0)));
      ctl.attempts++;
      if (opts.replaceRecentBlockhash) {
        assert.deepEqual(opts.accounts, [trader, usdc, phx]);
        assert.equal(tx.signatures.length, 2);
        return { err: null, slot, logs: [], accounts: [traderAccount(0n, 62),
          makeSplTokenAccount(usdc, PHOENIX_USDC_MINT, vault, ctl.short && side ? 54_998_494n : 54_998_495n),
          makeSplTokenAccount(phx, PHOENIX_CANONICAL_MINT, vault, 0n)] };
      }
      assert.deepEqual(opts.accounts, [creator]);
      assert.equal(tx.signatures.length, 1);
      return { err: null, slot, logs: [], accounts: [{ ...payer, lamports: ctl.changedFee && side ? "991000000" : "990000000" }] };
    },
  });
  const session: ReturnSession = {
    creator, settings, signal: new AbortController().signal, current: () => ctl.active, now: () => ctl.now,
    venues: createVenueRegistry({ venues: [createPhoenixVenue()], readGateFile: async path =>
      path === "proof/gates/x1b.json" && !ctl.missingGate ? gate : null }),
    source: { rpc: () => rpc, broadcastPair: () => ({
      endpoints: [post(0), post(1)],
      checkBlockhashExpiry: async () => ({ state: ctl.expired ? "expired" : "valid", endpoints: hosts,
        heights: [slot, slot], slots: [slot, slot], blockHeight: slot }),
    }) },
  };
  const prepare = () => prepareReturn(session, snapshot, row);
  const release = (review: Awaited<ReturnType<typeof prepare>>) => submitReturn(session, review,
    async () => { ctl.wallet++; throw new Error("Wallet is disabled in rehearsal."); }, () => { ctl.saved++; });
  return { ctl, session, prepare, release };
}

test("both endpoints simulate exactly the marked vault and one explicit proposal without an approval vote", async () => {
  for (const noAta of [false, true]) {
    const { ctl, prepare } = world();
    ctl.noAta = noAta;
    const review = await prepare();
    assert.equal(review.creator, creator);
    assert.equal(review.index, "1");
    assert.equal(review.exit.amount, "4998495");
    assert.equal(review.exit.usdcAta, usdc);
    assert.equal(review.walletLamports, "10000000");
    assert.equal(review.exit.createsPhoenixAta, noAta);
    assert.equal(ctl.attempts, 4);
    assert.equal(ctl.wallet, 0);
  }
});

test("a changed recipient, excessive allowance, alternate trader or extra leg is refused", async () => {
  const { exit } = await world().prepare();
  for (const mode of ["receiver", "approval", "amount", "trader", "extra"]) {
    const plan = structuredClone(exit.plan);
    if (mode === "receiver") plan.instructions[2]!.keys[4]!.pubkey = OTHER_DELEGATE;
    if (mode === "trader") plan.instructions[1]!.keys[4]!.pubkey = OTHER_DELEGATE;
    if (mode === "extra") plan.instructions.push(plan.instructions[0]!);
    if (mode === "approval") {
      const ix = plan.instructions[0]!;
      const data = Buffer.from(ix.dataB64, "base64");
      data.writeBigUInt64LE(4_998_496n, 1);
      ix.dataB64 = data.toString("base64");
    }
    const altered = { ...exit, plan, ...(mode === "amount" ? { amount: "4998496" } : {}) };
    assert.throws(() => checkReturnMessage(compileVaultMessage(plan, vault), altered, 0));
  }
});

test("a stale row, gate loss, short redemption or disagreement never reaches review", async () => {
  for (const key of ["missingGate", "short", "match", "expired", "changedFee", "permitted", "blocked"] as const) {
    const { ctl, prepare } = world();
    ctl[key] = !ctl[key];
    await assert.rejects(prepare(), Error, key);
    assert.equal(ctl.wallet, 0);
  }
  const { session } = world();
  for (const patch of [{ amount: "1" }, { owner: OTHER_DELEGATE }, { valueUsd: "-5" },
    { price: { ...row.price!, stale: true } }, { price: { ...row.price!, observedAt: recordingMeta.observedAt + 1 } },
    { vaultIndex: 1 }]) {
    await assert.rejects(prepareReturn(session, snapshot, { ...row, ...patch }));
  }
});

test("the hold rechecks permission, network, simulation, expiry and session and cannot be repeated", async () => {
  for (const change of ["gate", "network", "lifetime", "match", "short", "active", "changedFee", "permitted", "blocked", "expired"] as const) {
    providers.wrongAt = Infinity;
    const { ctl, prepare, release } = world();
    const review = await prepare();
    if (change === "gate") ctl.missingGate = true;
    else if (change === "network") providers.wrongAt = 1;
    else if (change === "lifetime") ctl.now = review.expiresAt;
    else ctl[change] = !ctl[change];
    await assert.rejects(release(review));
    await assert.rejects(release(review));
    assert.equal(ctl.saved, 0);
    assert.equal(ctl.wallet, 0, change);
  }
});

test("a stale approved return and an unsupported order still matter for the same vault", () => {
  const prior = { ...ledgerData().proposals[0]!, kind: "vault" as const, vaultIndex: 0, status: "approved" as const, stale: true,
    actions: [{ kind: "perp.collateral" as const, venue: "phoenix" as const, direction: "withdraw" as const,
      asset: row.asset, account: trader, amount: "4" }] };
  assert.equal(priorPhoenixProposal([prior], 0, vault), prior);
  assert.equal(priorPhoenixProposal([{ ...prior, status: "executed" }], 0, vault), undefined);
  assert.equal(priorPhoenixProposal([{ ...prior, vaultIndex: 2 }], 0, vault), undefined);
  assert.ok(priorPhoenixProposal([{ ...prior, actions: [{ kind: "unknown", programId: OTHER_DELEGATE,
    accounts: [{ pubkey: trader, isSigner: false, isWritable: true }], dataHex: "00" }] }], 0, vault));
});
