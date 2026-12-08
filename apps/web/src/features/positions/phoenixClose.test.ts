/**
 * The release close path (livePort.ts) for a Phoenix short: a Squads multisig on the local bank
 * (../send/dev/bank.ts) whose vault 0 holds a Phoenix trader account from the package's chain
 * fixtures (the recorded mainnet PerpAssetMap and a synthetic trader with a SOL short).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import type { Rpc } from "@opensquadron/contracts";
import { positions } from "@opensquadron/venue-phoenix";
import { makeChainCtx, recordingMeta } from "@opensquadron/venue-phoenix/testing";
import { createFixtureData } from "../../data/fixture/index.ts";
import { createBank } from "../send/dev/bank.ts";
import { CloseError } from "./close.ts";
import { createClosePort, submitClose } from "./livePort.ts";

const data = createFixtureData();

async function world() {
  const member = Keypair.generate();
  const bank = createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 1, timeLock: 0, members: [{ key: member.publicKey.toBase58(), mask: 7 }], rentCollector: null,
    vaultLamports: 2_000_000_000n, tokens: [],
  }, { confirmDelayMs: 0 });
  const phoenix = makeChainCtx({ vault: bank.vault }).rpc;
  const rpc: Rpc = {
    ...bank.rpc,
    async readVerified(addresses, o) {
      const own = await phoenix.getAccounts(addresses);
      return own.every((a) => a === null) ? bank.rpc.readVerified(addresses, o) : phoenix.readVerified(addresses, o);
    },
  };
  const [position] = await positions({ rpc: phoenix, now: recordingMeta.observedAt }, bank.vault);
  assert.ok(position, "the fixture trader holds a SOL short");
  const snapshot = { ...data.snapshot, multisig: bank.multisig, transactionIndex: "0", timeLockSec: 0, vaults: [{ index: 0, address: bank.vault }] };
  return { member, bank, rpc, position: position!, snapshot };
}

test("the close port lists Phoenix next to Jupiter", () => {
  assert.deepEqual(createClosePort({ pair: { ok: false } }).venues, ["jupiter", "phoenix"]);
});

test("a Phoenix short closes with a reduce-only order, checked on the bytes the wallet signs", async () => {
  const w = await world();
  assert.equal(w.position.venue, "phoenix");
  assert.equal(w.position.side, "short");
  const deps = { pair: { ok: false } as const, rpc: w.rpc, signTransaction: async (tx: import("@solana/web3.js").VersionedTransaction) => { tx.sign([w.member]); return tx; } };
  const draft = await createClosePort(deps).build(w.position, w.snapshot);
  assert.equal(draft.close.kind, "perp.close");
  assert.equal(draft.close.venue, "phoenix");
  assert.equal(draft.close.side, "short");
  assert.equal(draft.close.sizeBase, w.position.sizeBase);
  assert.equal(draft.plan.instructions.length, 1);
  assert.match(draft.words.title, /Phoenix/);
  const out = await submitClose(deps, draft, w.member.publicKey.toBase58());
  assert.equal(out.index, "1");
});

test("a Phoenix close for another account is refused", async () => {
  const w = await world();
  await assert.rejects(createClosePort({ pair: { ok: false }, rpc: w.rpc }).build({ ...w.position, account: w.bank.vault }, w.snapshot),
    (e: unknown) => e instanceof CloseError);
});
