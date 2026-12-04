/**
 * The release close path (livePort.ts) on a local bank: a Squads multisig the real builders and
 * `verifyPrepared` run against, plus the Jupiter accounts of one vault position. No network.
 * Regressions for QA-03a BLOCKER-2.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { PerpPosition, Rpc } from "@opensquadron/contracts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { createBank } from "../send/dev/bank.ts";
import { CloseError } from "./close.ts";
import { createClosePort } from "./livePort.ts";
import { localRpcFor, withVaultAccounts } from "./testdata.ts";

const data = createFixtureData();

function world() {
  const member = Keypair.generate();
  const bank = createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 1,
    timeLock: 0,
    members: [{ key: member.publicKey.toBase58(), mask: 7 }],
    rentCollector: null,
    vaultLamports: 2_000_000_000n,
    tokens: [],
  }, { confirmDelayMs: 0 });
  const raw = data.positions.find((p) => p.venue === "jupiter" && p.symbol === "SOL")!;
  const position: PerpPosition = withVaultAccounts({ ...raw, owner: bank.vault });
  const venue = localRpcFor(position);
  const rpc: Rpc = {
    ...bank.rpc,
    async readVerified(addresses, o) {
      const own = await venue.getAccounts(addresses);
      if (own.every((a) => a === null)) return bank.rpc.readVerified(addresses, o);
      const r = await bank.rpc.readVerified(addresses, o);
      return { accounts: r.accounts.map((a, i) => own[i] ?? a), read: r.read };
    },
  };
  const snapshot = { ...data.snapshot, multisig: bank.multisig, transactionIndex: "0", timeLockSec: 0, vaults: [{ index: 0, address: bank.vault }] };
  return { member, bank, position, rpc, snapshot };
}

/** Another proposal lands: the bank moves its index on any send. */
async function landAnother(bank: ReturnType<typeof world>["bank"], member: Keypair) {
  const tx = new VersionedTransaction(new TransactionMessage({
    payerKey: member.publicKey, recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: member.publicKey, toPubkey: Keypair.generate().publicKey, lamports: 1 })],
  }).compileToV0Message());
  tx.sign([member]);
  await bank.rpc.send(Buffer.from(tx.serialize()).toString("base64"));
}

test("the draft's index comes from both endpoints, not from the cached squadron", async () => {
  const w = world();
  await landAnother(w.bank, w.member);
  const port = createClosePort({ pair: { ok: false }, rpc: w.rpc });
  // The cached snapshot still says index 0.
  const draft = await port.build(w.position, w.snapshot);
  assert.equal(draft.env.transactionIndex, "2");
});

test("a close whose index moved after the draft is refused before the wallet opens", async () => {
  const w = world();
  let walletAsked = false;
  const port = createClosePort({
    pair: { ok: false }, rpc: w.rpc,
    signTransaction: async (tx) => { walletAsked = true; tx.sign([w.member]); return tx; },
  });
  const draft = await port.build(w.position, w.snapshot);
  assert.equal(draft.env.transactionIndex, "1");
  await landAnother(w.bank, w.member);
  const sent = w.bank.sent.length;
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58()), (e: unknown) => e instanceof CloseError && e.failure.kind !== "endpoints" && e.message.length > 0);
  assert.equal(walletAsked, false);
  assert.equal(w.bank.sent.length, sent);
});

test("a wallet that returns another message is refused and nothing is sent", async () => {
  const w = world();
  const attacker = Keypair.generate().publicKey;
  const port = createClosePort({
    pair: { ok: false }, rpc: w.rpc,
    signTransaction: async () => {
      const drain = new VersionedTransaction(new TransactionMessage({
        payerKey: w.member.publicKey, recentBlockhash: PublicKey.default.toBase58(),
        instructions: [SystemProgram.transfer({ fromPubkey: w.member.publicKey, toPubkey: attacker, lamports: 1_000_000_000 })],
      }).compileToV0Message());
      drain.sign([w.member]);
      return drain;
    },
  });
  const draft = await port.build(w.position, w.snapshot);
  const sent = w.bank.sent.length;
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58()), (e: unknown) => e instanceof CloseError && e.failure.kind === "refused" && /changed/.test(e.message));
  assert.equal(w.bank.sent.length, sent);
});

test("an unsigned answer from the wallet is refused", async () => {
  const w = world();
  const port = createClosePort({ pair: { ok: false }, rpc: w.rpc, signTransaction: async (tx) => tx });
  const draft = await port.build(w.position, w.snapshot);
  await assert.rejects(port.submit(draft, w.member.publicKey.toBase58()), (e: unknown) => e instanceof CloseError && e.failure.kind === "refused");
});

test("the checked close is signed, sent and confirmed", async () => {
  const w = world();
  const port = createClosePort({ pair: { ok: false }, rpc: w.rpc, signTransaction: async (tx) => { tx.sign([w.member]); return tx; } });
  const draft = await port.build(w.position, w.snapshot);
  const result = await port.submit(draft, w.member.publicKey.toBase58());
  assert.equal(result.index, "1");
  assert.equal(w.bank.sent.length, 1);
});

test("endpoints that disagree stop the close as an endpoint mismatch", async () => {
  const w = world();
  const rpc: Rpc = { ...w.rpc, readVerified: async (a, o) => ({ ...(await w.rpc.readVerified(a, o)), accounts: [], read: { ...(await w.rpc.readVerified(a, o)).read, match: false } }) };
  const port = createClosePort({ pair: { ok: false }, rpc });
  await assert.rejects(port.build(w.position, w.snapshot), (e: unknown) => e instanceof CloseError && e.failure.kind === "endpoints");
});
