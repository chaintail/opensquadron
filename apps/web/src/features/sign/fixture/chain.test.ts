import assert from "node:assert/strict";
import { test } from "node:test";
import { VersionedTransaction } from "@solana/web3.js";
import { FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import { relocatedData } from "./world.ts";
import { createSignEngine, PrepareError } from "../engine.ts";
import type { SigningRead } from "../engine.ts";
import { checkBeforeWallet, sameMessage } from "../intent.ts";
import { LocalChain } from "./chain.ts";
import type { LocalScenario } from "./chain.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

function setup(scenario: LocalScenario = {}) {
  const data = relocatedData();
  let t = 1_000_000;
  const clock = { advance: (ms: number) => void (t += ms) };
  const chain = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: FIXTURE_OBSERVED_AT, now: () => t, scenario: () => scenario });
  const engine = createSignEngine({ rpc: chain, decode: chain.decode, now: () => t });
  return { data, chain, engine, clock, multisig: data.snapshot.multisig };
}

function signed(txB64: string): string {
  const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
  tx.signatures[0] = new Uint8Array(64).fill(7);
  return Buffer.from(tx.serialize()).toString("base64");
}

async function read(engine: ReturnType<typeof setup>["engine"], multisig: string, index: string): Promise<SigningRead> {
  const r = await engine.read(multisig, index);
  assert.equal(r.kind, "read");
  return r as SigningRead;
}

test("approve: the device read, the build and verifyPrepared pass with the intent of what was shown", async () => {
  const { engine, multisig, data } = setup();
  const r = await read(engine, multisig, "6");
  assert.equal(r.status, "active");
  assert.deepEqual(r.actions, data.proposals.find((p) => p.index === "6")!.actions);
  const prepared = await engine.prepare("approve", r, CONTROLLER);
  const shown = { action: "approve" as const, multisig, index: "6", vaultIndex: r.vaultIndex, payload: r.payload };
  const ok = checkBeforeWallet(prepared, CONTROLLER, shown, r.transactionAccount);
  assert.equal(ok.ok, true);
});

test("each action has its own intent: an approve transaction is refused under a reject intent", async () => {
  const { engine, multisig } = setup();
  const r = await read(engine, multisig, "6");
  const prepared = await engine.prepare("approve", r, CONTROLLER);
  const res = checkBeforeWallet(prepared, CONTROLLER, { action: "reject", multisig, index: "6", vaultIndex: r.vaultIndex, payload: r.payload }, r.transactionAccount);
  assert.equal(res.ok, false);
});

test("a payload other than the one rendered is refused before the wallet opens", async () => {
  const { engine, multisig } = setup();
  const r = await read(engine, multisig, "6");
  const other = await read(engine, multisig, "7");
  const prepared = await engine.prepare("approve", r, CONTROLLER);
  const res = checkBeforeWallet(prepared, CONTROLLER, { action: "approve", multisig, index: "6", vaultIndex: r.vaultIndex, payload: other.payload }, r.transactionAccount);
  assert.equal(res.ok, false);
  if (!res.ok) assert.equal(res.refusal.code, "declarationMismatch");
});

test("a mismatch between the two endpoints stops the read and the build", async () => {
  const scenario: LocalScenario = {};
  const { engine, multisig } = setup(scenario);
  const r = await read(engine, multisig, "6");
  scenario.mismatch = true;
  assert.equal((await engine.read(multisig, "6")).kind, "mismatch");
  await assert.rejects(engine.prepare("approve", r, CONTROLLER), (e: unknown) => e instanceof PrepareError && e.failure.kind === "mismatch");
});

test("approve, wait out the time lock, execute: locked until the countdown ends, then checked", async () => {
  const { engine, chain, multisig, clock } = setup();
  const r = await read(engine, multisig, "6");
  const approve = await engine.prepare("approve", r, CONTROLLER);
  const sig = await engine.send(signed(approve.txB64));
  clock.advance(1000);
  assert.equal((await engine.confirm(sig, approve.lastValidBlockHeight)).err, null);
  const after = await read(engine, multisig, "6");
  assert.equal(after.status, "approved");
  assert.equal(after.executableAt, after.statusAt + 600_000);
  await assert.rejects(engine.prepare("execute", after, CONTROLLER), (e: unknown) => e instanceof PrepareError && e.failure.kind === "locked");
  clock.advance(600_000);
  const ready = await read(engine, multisig, "6");
  const execute = await engine.prepare("execute", ready, CONTROLLER);
  const shown = { action: "execute" as const, multisig, index: "6", vaultIndex: ready.vaultIndex, payload: ready.payload };
  const ok = checkBeforeWallet(execute, CONTROLLER, shown, ready.transactionAccount);
  assert.equal(ok.ok, true);
  if (ok.ok) assert.ok(sameMessage(ok.bytes, Buffer.from(signed(execute.txB64), "base64")));
  await engine.send(signed(execute.txB64));
  assert.equal(chain.proposal("6")?.status, "executed");
  assert.equal(chain.settlement("6")?.state, "pending");
  clock.advance(7000);
  assert.equal(chain.settlement("6")?.state, "filled");
});

test("a failed execute simulation fails closed", async () => {
  const { engine, multisig, clock } = setup({ executeFails: true });
  clock.advance(400_000);
  const r = await read(engine, multisig, "5");
  await assert.rejects(engine.prepare("execute", r, CONTROLLER), (e: unknown) => e instanceof PrepareError && e.failure.kind === "executeCheck");
});

test("the keeper refund and failure settle as scripted", async () => {
  for (const [outcome, last] of [["refunded", "refunded"], ["failed", "failed"]] as const) {
    const { engine, chain, multisig, clock } = setup({ settlement: outcome });
    const r = await read(engine, multisig, "6");
    await engine.send(signed((await engine.prepare("approve", r, CONTROLLER)).txB64));
    clock.advance(601_000);
    const ready = await read(engine, multisig, "6");
    await engine.send(signed((await engine.prepare("execute", ready, CONTROLLER)).txB64));
    clock.advance(20_000);
    assert.equal(chain.settlement("6")?.state, last);
  }
});
