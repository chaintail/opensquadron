import { test } from "node:test";
import { settings, providers } from "../fixtures/network.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import type { Rpc } from "@opensquadron/contracts";
import { sha256Hex } from "@opensquadron/txcheck";
import {
  buildRegisterTraderKitIx, kitToWeb3Instruction, phoenixTraderAddress, type BuildRegisterIxsResponse, type OnboardingFetchFn,
} from "@opensquadron/venue-phoenix";
import { makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { encodeBase58 } from "../../sign/intent.ts";
import { ledgerData } from "../ledger.ts";
import { createFixtureChain } from "./fixture.ts";
import {
  registerPhoenixVault, RegistrationFailed, RegistrationPending, registrationState, setUpPhoenixVault,
  type Registration, type RegisterInput,
} from "./onboard.ts";

const recording = JSON.parse(readFileSync(
  new URL("../../../../../../packages/venue-phoenix/src/write/fixtures/onboarding-x1a.json", import.meta.url), "utf8",
)) as { buildRegisterResponse: BuildRegisterIxsResponse; sendRegisterResponse: Record<string, unknown> };

function fixture() {
  const { snapshot } = ledgerData();
  const payer = Keypair.generate(), feePayer = payer.publicKey.toBase58();
  snapshot.members[0]!.key = feePayer;
  const vault = snapshot.vaults[0]!.address;
  const traderPda = phoenixTraderAddress(vault, 0, 0);
  const account = makeTraderAccount({ address: traderPda, authority: vault, collateralQuoteLots: 0n });
  const chain = createFixtureChain(snapshot);
  let now = 1_000;
  const state = {
    signs: 0, submits: 0, reads: 0, readyAfter: 1, badReceipt: false, badHash: false, failed: false,
    receipt: null as Registration | null, current: true, lost: false, partial: false, malformed: false, signer: feePayer,
  };
  const rpc: Rpc = {
    ...chain,
    async readVerified(keys, opts) {
      const result = await chain.readVerified(keys, opts);
      if (keys[0] !== traderPda) return result;
      if (state.submits && ++state.reads > state.readyAfter) {
        const data = state.malformed ? { ...account, dataB64: "AA==" } : state.partial ?
          makeTraderAccount({ address: traderPda, authority: vault, collateralQuoteLots: 0n, flags: 0 }) : account;
        return { accounts: [data], read: { ...result.read, accounts: [{
          address: traderPda, slot: data.slot,
          dataHash: sha256Hex(Uint8Array.of(1, ...Buffer.from(data.dataB64, "base64"))),
        }] } };
      }
      if (state.badHash) result.read.accounts[0]!.dataHash = "0".repeat(64);
      return result;
    },
    getSignatureStatuses: async signatures => signatures.map(signature => ({
      signature, slot: snapshot.slot, confirmationStatus: "confirmed", err: state.failed ? "failure" : null,
    })),
  };
  const cap = recording.buildRegisterResponse.instructions[1]!;
  const ix = kitToWeb3Instruction(buildRegisterTraderKitIx({ payer: feePayer, trader: vault, traderAccount: traderPda, maxPositions: 32 }));
  const fetch: OnboardingFetchFn = async (url, init) => {
    const body = JSON.parse(init!.body!);
    assert.equal(init?.redirect, "error");
    assert.equal(body.traderAuthority, vault);
    assert.equal(body.txFeePayer, feePayer);
    if (url.endsWith("/build-register-ixs")) {
      const build = { ...recording.buildRegisterResponse, traderPda, txFeePayer: feePayer, instructions: [
        { programId: ix.programId.toBase58(), keys: ix.keys.map(k => ({ ...k, pubkey: k.pubkey.toBase58() })), data: [...ix.data] },
        { ...cap, keys: cap.keys.map((k, i) => i === 5 ? { ...k, pubkey: traderPda } : k) },
      ] };
      return { ok: true, status: 200, text: async () => JSON.stringify(build) };
    }
    state.submits++;
    assert.match(url, /\/send-register-ixs$/);
    const tx = VersionedTransaction.deserialize(Buffer.from(body.transaction, "base64"));
    const signature = encodeBase58(tx.signatures[0]!);
    assert.equal(state.receipt?.signature, signature);
    if (state.lost) throw new Error("offline");
    return { ok: true, status: 200, text: async () => JSON.stringify({
      ...recording.sendRegisterResponse, txFeePayer: feePayer, traderPda, signature: state.badReceipt ? "wrong" : signature,
    }) };
  };
  const input: RegisterInput = {
    settings,
    rpc, multisig: snapshot.multisig, vault, feePayer, fetch, now: () => now, sleep: async ms => { now += ms; },
    waitMs: 1_000, pollMs: 100, current: () => state.current,
    signTransaction: async tx => {
      state.signs++;
      assert.equal(tx.message.staticAccountKeys[0]!.toBase58(), state.signer);
      tx.sign([payer]);
      return tx;
    },
    onSubmitted: r => { state.receipt = r; },
  };
  return { input, state, snapshot };
}

test("only the member pays and signs, then the finalized trader must match the vault", async () => {
  const { input, state } = fixture();
  const receipt = await registerPhoenixVault(input);
  assert.deepEqual(receipt, state.receipt);
  assert.deepEqual([state.signs, state.submits, state.reads], [1, 1, 2]);
  assert.equal(await registrationState(input.rpc, input.vault), "ready");
  await assert.rejects(registerPhoenixVault(input), /already registered/);
  assert.equal(state.signs, 1);
});

for (const kind of ["fabricated payer", "changed message", "extra signature", "disconnected", "permission removed"] as const) {
  test("setup stops before HTTP submit for " + kind, async () => {
    const { input, state, snapshot } = fixture();
    const sign = input.signTransaction;
    input.signTransaction = async tx => {
      if (kind === "changed message") tx.message.recentBlockhash = input.vault;
      await sign(tx);
      if (kind === "fabricated payer") tx.signatures[0]!.fill(8);
      if (kind === "extra signature") tx.signatures[1]!.fill(1);
      if (kind === "disconnected") state.current = false;
      if (kind === "permission removed") snapshot.members[0]!.key = Keypair.generate().publicKey.toBase58();
      return tx;
    };
    await assert.rejects(registerPhoenixVault(input), /changed|signature/i);
    assert.deepEqual([state.signs, state.submits], [1, 0]);
  });
}
test("nonmembers, a different vault or a bad absent-account proof cannot reach a wallet", async () => {
  const { input, state } = fixture();
  await assert.rejects(registerPhoenixVault({ ...input, feePayer: input.vault }));
  await assert.rejects(registerPhoenixVault({ ...input, vault: input.feePayer }));
  state.badHash = true;
  await assert.rejects(registerPhoenixVault(input));
  state.badHash = false;
  state.malformed = true;
  state.submits = 1;
  state.readyAfter = 0;
  await assert.rejects(registerPhoenixVault(input));
  assert.equal(state.signs, 0);
});
for (const kind of ["late", "lost", "substituted", "partial"] as const) {
  test("resume after " + kind + " registration never asks for another signature", async () => {
    const { input, state } = fixture();
    state.readyAfter = kind === "late" ? 1000 : 0;
    state.partial = kind === "partial";
    state.lost = kind === "lost";
    state.badReceipt = kind === "substituted";
    await assert.rejects(setUpPhoenixVault(input), kind === "late" || kind === "partial" ? RegistrationPending : Error);
    assert.ok(state.receipt);
    if (state.partial) assert.equal(await registrationState(input.rpc, input.vault), "restricted");
    state.partial = false;
    state.readyAfter = 0;
    assert.deepEqual(await setUpPhoenixVault({ ...input, submitted: state.receipt }), state.receipt);
    assert.deepEqual([state.signs, state.submits], [1, 1]);
  });
}
test("on-chain failure cannot be replaced by an optimistic venue status", async () => {
  const { input, state } = fixture();
  state.failed = true;
  await assert.rejects(setUpPhoenixVault(input), RegistrationFailed);
});

for (const when of ["before submit", "before lookup", "after lookup", "after trader read"]) {
  test("Phoenix stops on a network switch " + when, async () => {
    const { input, state } = fixture();
    let lookups = 0;
    const get = input.rpc.getSignatureStatuses;
    input.rpc.getSignatureStatuses = async (...args) => { lookups++; return get(...args); };
    providers.wrongAt = ["before submit", "before lookup", "after lookup", "after trader read"].indexOf(when) + 1;
    await assert.rejects(setUpPhoenixVault(input), /different network/);
    if (when === "before submit") {
      assert.deepEqual([state.signs, state.submits, state.receipt, lookups], [1, 0, null, 0]);
      return;
    }
    assert.ok(state.receipt);
    assert.equal(lookups, when === "before lookup" ? 0 : 1);
    providers.wrongAt = Infinity;
    assert.deepEqual(await setUpPhoenixVault({ ...input, submitted: state.receipt }), state.receipt);
    assert.deepEqual([state.signs, state.submits], [1, 1]);
  });
}
