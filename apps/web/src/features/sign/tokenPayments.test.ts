import { strict as assert } from "node:assert";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { sha256Hex } from "@opensquadron/txcheck";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { token2022, tokenData } from "../import/check/packed.ts";
import type { PackedOptions } from "../import/check/packed.ts";
import { TREASURER } from "../send/check/constants.ts";
import type { SheetAction } from "./engine.ts";
import { createSignFlowController, PendingStore } from "./flow.ts";
import { blockFor, sameShown } from "./model.ts";
import { checkBeforeWallet } from "./intent.ts";
import { storedWorld } from "./e2e/storedWorld.ts";
import { setTokenPayment } from "./e2e/tokenWorld.ts";

async function bank(action: SheetAction, options: PackedOptions = {}) {
  const member = Keypair.generate();
  const f = await storedWorld(member.publicKey.toBase58(), false, false, action === "execute");
  const { packet: p, message, digest } = await setTokenPayment(f, options);
  const stats = { wallet: 0 };
  const flow = (change: () => void = () => {}) => createSignFlowController({
    engine: f.engine, multisig: f.multisig, index: "1", action, signer: f.key,
    store: new PendingStore(), onPhase: () => {}, behindRecheckDelaysMs: [], postLandingDelaysMs: [],
    signTransaction: async tx => {
      stats.wallet++;
      change();
      tx.sign([member]);
      return tx;
    },
  });
  return { ...f, p, message, digest, stats, flow };
}

for (const [action, options] of [
  ["approve", {}], ["approveAndExecute", { create: true }], ["execute", {}],
  ["approve", { arbitraryRecipient: true, baseRecipient: true }],
] as [SheetAction, PackedOptions][]) test("independent member verifies " + action + " of " + JSON.stringify(options), async () => {
  const f = await bank(action, options);
  const p = f.p;
  const r = await f.read();
  assert.equal(sha256Hex(r.payload), f.digest);
  assert.deepEqual(r.tokenPayments?.lines, [{
    authority: f.vault, sourceImmutable: true, destinationImmutable: !options.baseRecipient,
    program: token2022, from: p.source, account: p.target, owner: p.owner, createsAccount: !!options.create,
    mint: p.mint, decimals: 6, amount: "9007199254.740993", action: options.create ? 1 : 0,
  }]);
  assert.equal(blockFor(action, r, f.key, Date.now()), null);
  const prepared = await f.engine.prepare(action, r, f.key);
  assert.ok(checkBeforeWallet(prepared, f.key, {
    action, multisig: f.multisig, index: "1", vaultIndex: 0, payload: r.payload,
  }, r.transactionAccount).ok);
  const controller = f.flow();
  await controller.start();
  assert.equal(controller.phase().p, "ready");
  await controller.confirm();
  assert.equal(controller.phase().p, "done");
  assert.equal(f.stats.wallet, 1);
  assert.equal(f.sent.length, 1);
  controller.dispose();
});

test("other token programs, mint data, fee extensions, frozen or unrelated accounts block approval and execution", async () => {
  const f = await bank("approve");
  const { p } = f;
  const cases: [string, (row: { owner: string; data: Uint8Array }) => void][] = [
    [p.source, row => { row.owner = TOKEN_PROGRAM; }],
    [p.target, row => { row.owner = TOKEN_PROGRAM; }],
    [p.mint, row => { row.owner = TOKEN_PROGRAM; }],
    [p.source, row => { row.data[166] = 2; }],
    [p.target, row => { row.data[166] = 15; }],
    [p.mint, row => { row.data = Uint8Array.from([...row.data, ...new Uint8Array(100)]); }],
    [p.mint, row => { row.data[44] = 8; }],
    [p.target, row => { row.data[108] = 2; }],
    [p.source, row => { row.data = tokenData(TREASURER, 100n, false); }],
    [p.target, row => { row.data[32] = row.data[32]! ^ 1; }],
    [p.target, row => { row.data[0] = row.data[0]! ^ 1; }],
  ];
  for (const [key, mutate] of cases) {
    const row = f.pools.get(key)!;
    const before = structuredClone(row);
    mutate(row);
    const r = await f.read();
    assert.equal(r.actions[0]!.kind, "unknown");
    assert.equal(blockFor("approve", r, f.key, Date.now())?.kind, "unknown");
    assert.equal(blockFor("approveAndExecute", r, f.key, Date.now())?.kind, "unknown");
    assert.equal(blockFor("execute", { ...r, status: "approved" }, f.key, Date.now())?.kind, "unknown");
    assert.equal(blockFor("reject", r, f.key, Date.now()), null);
    assert.equal(blockFor("cancel", { ...r, status: "approved" }, f.key, Date.now()), null);
    f.pools.set(key, before);
  }
  const altered = structuredClone(f.message);
  altered.instructions[0]!.accountIndexes[3] = altered.instructions[0]!.accountIndexes[1]!;
  f.setMessage(altered, [], TREASURER);
  const bad = f.flow();
  await bad.start();
  assert.equal(bad.phase().p, "blocked");
  await bad.confirm();
  assert.equal(f.stats.wallet, 0);
  assert.equal(f.sent.length, 0);
  bad.dispose();
});

test("both providers must verify the very same token evidence at the proposal slot", async () => {
  const f = await bank("approve");
  const base = f.rpc.readVerified.bind(f.rpc);
  for (const fault of ["pair", "behind", "metadata", "disagree"]) {
    f.rpc.readVerified = async (...args) => {
      const result = await base(...args);
      const i = args[0].indexOf(f.p.target);
      if (i >= 0) {
        if (fault === "pair") result.read.endpoints = ["https://other.test", "https://new.example"];
        if (fault === "behind") result.read.accounts[i]!.slot--;
        if (fault === "metadata") result.read.accounts[i]!.dataHash = "00".repeat(32);
        if (fault === "disagree") result.read.match = false;
      }
      return result;
    };
    const c = f.flow();
    await c.start();
    assert.notEqual(c.phase().p, "ready");
    await c.confirm();
    assert.equal(f.stats.wallet, 0);
    assert.equal(f.sent.length, 0);
    c.dispose();
  }
});

for (const field of ["owner", "layout", "amount", "mint authorities", "extension"] as const)
  test("wallet return discards a signature after a change in " + field, async () => {
    const f = await bank("approve", { arbitraryRecipient: true, baseRecipient: true });
    const before = await f.read();
    const controller = f.flow(() => {
      const to = f.pools.get(f.p.target)!;
      const mint = f.pools.get(f.p.mint)!;
      switch (field) {
        case "owner": to.data = tokenData(TREASURER, 103n, false); break;
        case "layout": f.pools.get(f.p.source)!.data = f.pools.get(f.p.source)!.data.slice(0, 165); break;
        case "amount": to.data[64] = to.data[64]! + 1; break;
        case "mint authorities": mint.data[0] = 1; break;
        case "extension": f.pools.get(f.p.source)!.data[166] = 2; break;
      }
    });
    await controller.start();
    assert.equal(controller.phase().p, "ready");
    await controller.confirm();
    assert.equal(f.stats.wallet, 1);
    assert.equal(f.sent.length, 0);
    assert.equal(sameShown("approve", before, await f.read()), false);
    controller.dispose();
  });
