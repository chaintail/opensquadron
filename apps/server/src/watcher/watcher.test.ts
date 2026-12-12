import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { PushPayloadSchema } from "@opensquadron/contracts";
import type { ProposalView, PushPayload, PushType } from "@opensquadron/contracts";
import { advance, approve, createVaultTransaction, execute, makeSvm, propose, requireSuccess, setupMultisig, systemTransferData } from "@opensquadron/testkit";
import { describePush } from "@opensquadron/decode";
import { Store } from "../core/store.ts";
import { createApp, loadConfig } from "../core/index.ts";
import { Notifier, NotificationStore, createSinkFactory, fcmScope, notificationMessage } from "../notify/index.ts";
import type { SinkFactory } from "../notify/index.ts";
import { ProposalWatcher } from "./watcher.ts";
import { squadsProposalSource } from "./source.ts";
import { localRpc } from "./test-rpc.ts";
import { createNotificationRuntime } from "./runtime.ts";
import { fakeTelegram } from "../notify/fakeTelegram.spec.ts";

const webOrigin = "https://treasury.example";
const telegram = fakeTelegram();
const consent = { scope: telegram.binding.scope, registeredAt: 0 };
const multisig = "11111111111111111111111111111111";
const owner = "So11111111111111111111111111111111111111112";
const allEvents: PushType[] = ["proposal.new", "proposal.approved", "proposal.unlocked", "proposal.executed"];

function view(overrides: Partial<ProposalView> = {}): ProposalView {
  return { multisig, index: "9007199254740993", kind: "vault", status: "active", stale: false, statusAt: 1000,
    threshold: 1, rejectCutoff: 1, approved: [], rejected: [], cancelled: [], creator: owner, actions: [], flags: [],
    read: { match: true, endpoints: ["https://a.test", "https://b.test"], accounts: [{ address: owner, slot: 100, dataHash: "a".repeat(64) }] },
    pdas: { transaction: multisig, proposal: owner }, ...overrides };
}
function register(store: NotificationStore, address = multisig, events = allEvents, paired = false) {
  store.register(owner, { multisig: address, channel: "telegram", target: "12345", events }, paired ? consent : undefined);
  store.register(owner, { multisig: address, channel: "fcm", target: "fcm-test-token", events },
    paired ? { scope: fcmScope("treasury-test"), registeredAt: 0 } : undefined);
}

test("SRV-05 acceptance: testkit proposal calls Telegram and FCM once with contract payload; repeat poll sends nothing", async t => {
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock: 60 });
  const address = squad.multisigPda.toBase58();
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db);
  register(store, address, allEvents, true);
  let now = Number(svm.getClock().unixTimestamp) * 1000;
  const requests: { url: string; init: RequestInit; body: Record<string, unknown> }[] = [];
  const calls: { channel: string; payload: PushPayload }[] = [];
  const realSinks = createSinkFactory({ telegram: telegram.config, webOrigin, now: () => now,
    fcm: { projectId: "treasury-test", accessToken: async () => "test-access" },
    fetcher: async (url, init) => {
      const target = String(url);
      requests.push({ url: target, init: init!, body: JSON.parse(init!.body as string) });
      return Response.json(target.includes("telegram") ? { ok: true } : { name: "projects/treasury-test/messages/1" });
    } });
  const sinkFor: SinkFactory = (device, payload, queuedAt) => {
    const sink = realSinks(device, payload, queuedAt)!;
    return { channel: sink.channel, async send(notification) {
      calls.push({ channel: device.channel, payload: PushPayloadSchema.strict().parse(payload) });
      return sink.send(notification);
    } };
  };
  const source = squadsProposalSource(localRpc(svm));
  const notifier = new Notifier(store, sinkFor, () => now, async () => true);
  const watcher = new ProposalWatcher({ store, source, notifier, webOrigin, now: () => now });
  assert.deepEqual(await watcher.poll(), { squadrons: 1, proposals: 0, queued: 0, delivered: 0, failed: 0, errors: [] });
  svm.airdrop(squad.vaultPda, 100_000_000n);
  const recipient = Keypair.generate().publicKey;
  const tx = createVaultTransaction(svm, squad, [new TransactionInstruction({ programId: SystemProgram.programId,
    data: systemTransferData(1_000_000n), keys: [{ pubkey: squad.vaultPda, isSigner: true, isWritable: true },
      { pubkey: recipient, isSigner: false, isWritable: true }] })]);
  requireSuccess(propose(svm, squad, tx.idx));
  const first = await watcher.poll();
  assert.deepEqual(first, { squadrons: 1, proposals: 1, queued: 1, delivered: 2, failed: 0, errors: [] });
  const wording = describePush("proposal.new", { index: "1" });
  const payload = { type: "proposal.new", multisig: address, index: "1", title: wording.title, body: wording.lines.join("\n") };
  assert.deepEqual(calls, [{ channel: "telegram", payload }, { channel: "fcm", payload }]);
  assert.equal(requests[0]!.body.text, "OpenSquadron\nOpen the app to review an update.");
  assert.deepEqual(requests[0]!.body.reply_markup,
    { inline_keyboard: [[{ text: "Review update", url: `${webOrigin}/s/${address}/p/1` }]] });
  assert.deepEqual(requests[1]!.body.message, {
    token: "fcm-test-token", data: { type: "proposal.new", multisig: address, index: "1" }, android: { ttl: "3600s" },
  });
  assert.equal(new Headers(requests[1]!.init.headers).get("authorization"), "Bearer test-access");
  assert.equal((await watcher.poll()).delivered, 0);
  assert.equal(calls.length, 2);
  // Restarting the watcher and notifier retains both lifecycle and per-destination dedupe.
  const restarted = new ProposalWatcher({ store: new NotificationStore(core.db), source,
    notifier: new Notifier(store, sinkFor, () => now, async () => true), webOrigin, now: () => now });
  assert.equal((await restarted.poll()).queued, 0);
  assert.equal(calls.length, 2);
  requireSuccess(approve(svm, squad));
  now = Number(svm.getClock().unixTimestamp) * 1000;
  assert.equal((await restarted.poll()).delivered, 2);
  assert.deepEqual(calls.slice(-2).map(c => c.payload.type), ["proposal.approved", "proposal.approved"]);
  assert.equal((await restarted.poll()).delivered, 0);
  advance(svm, { secs: 60n }); now += 60_000;
  assert.equal((await restarted.poll()).delivered, 2);
  assert.deepEqual(calls.slice(-2).map(c => c.payload.type), ["proposal.unlocked", "proposal.unlocked"]);
  requireSuccess(await execute(svm, squad));
  assert.equal((await restarted.poll()).delivered, 2);
  assert.deepEqual(calls.slice(-2).map(c => c.payload.type), ["proposal.executed", "proposal.executed"]);
  assert.equal((await restarted.poll()).delivered, 0);
});

test("failed destination retries after restart without resending the successful destination", async t => {
  const dir = mkdtempSync(join(tmpdir(), "srv05-persistence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let core = new Store(join(dir, "state.sqlite"));
  t.after(() => core.close());
  let store = new NotificationStore(core.db); register(store);
  let now = 1000; let healthy = false;
  const calls: string[] = [];
  const sinkFor: SinkFactory = (device) => ({ channel: device.channel, async send() {
    calls.push(device.channel); return { delivered: device.channel === "telegram" || healthy };
  } });
  const source = async () => [view()];
  let watcher = new ProposalWatcher({ store, source, notifier: new Notifier(store, sinkFor, () => now), webOrigin, now: () => now });
  assert.deepEqual(await watcher.poll(), { squadrons: 1, proposals: 1, queued: 1, delivered: 1, failed: 1, errors: [] });
  assert.equal((await watcher.poll()).failed, 0);
  core.close(); core = new Store(join(dir, "state.sqlite")); store = new NotificationStore(core.db);
  watcher = new ProposalWatcher({ store, source, notifier: new Notifier(store, sinkFor, () => now), webOrigin, now: () => now });
  healthy = true; now += 1000;
  assert.equal((await watcher.poll()).delivered, 1);
  assert.deepEqual(calls, ["telegram", "fcm", "fcm"]);
});

test("overlapping polls and independent dispatchers claim each destination once", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db); register(store);
  let calls = 0;
  const sinkFor: SinkFactory = device => ({ channel: device.channel, async send() { calls++; await Promise.resolve(); return { delivered: true }; } });
  const notifier = new Notifier(store, sinkFor, () => 1000);
  const message = notificationMessage({ type: "proposal.new", multisig, index: view().index, eventId: "lifecycle", webOrigin });
  store.transaction(() => store.enqueue(message.notification, message.payload, 1000));
  const watcher = new ProposalWatcher({ store, source: async () => [view()], notifier, webOrigin, now: () => 1000 });
  const a = watcher.poll(); const b = watcher.poll();
  assert.equal(a, b);
  await Promise.all([a, b, new Notifier(store, sinkFor, () => 1000).flush()]);
  assert.equal(calls, 2);
});

test("failed squadron is isolated and terminal history is quiet", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db); register(store); register(store, owner);
  const seen: string[] = [];
  const notifier = new Notifier(store, device => ({ channel: device.channel, async send(n) { seen.push(n.type); return { delivered: true }; } }), () => 1000);
  const watcher = new ProposalWatcher({ store, source: async address => {
    if (address === owner) throw new Error("provider unavailable");
    return [view(), view({ index: "2", status: "executed" })];
  }, notifier, webOrigin, now: () => 1000 });
  const result = await watcher.poll();
  assert.deepEqual(result.errors, [owner]); assert.equal(result.delivered, 2);
  assert.deepEqual(seen, ["proposal.new", "proposal.new"]);
});

test("proposal pagination includes an older active proposal beyond the first fifty indexes", async t => {
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  for (let index = 0; index < 51; index++) {
    createVaultTransaction(svm, squad, [new TransactionInstruction({ programId: SystemProgram.programId,
      data: systemTransferData(1n), keys: [{ pubkey: squad.vaultPda, isSigner: true, isWritable: true },
        { pubkey: squad.member.publicKey, isSigner: false, isWritable: true }] })]);
    requireSuccess(propose(svm, squad));
  }
  const rpc = localRpc(svm);
  const rows = await squadsProposalSource(rpc)(squad.multisigPda.toBase58());
  assert.equal(rows.length, 51); assert.equal(rows.at(-1)!.index, "1");
  await assert.rejects(squadsProposalSource(rpc, 1)(squad.multisigPda.toBase58()), /page bound/);
});

test("unlocks respect config staleness and exact indexes; stale approved vaults still unlock", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db); register(store, multisig, ["proposal.unlocked"]);
  const indexes: string[] = [];
  const notifier = new Notifier(store, (device, p) => ({ channel: device.channel, async send() { indexes.push(p.index!); return { delivered: true }; } }), () => 2000);
  let rows = [view({ kind: "config", status: "approved", stale: true, executableAt: 2000 }),
    view({ index: "9007199254740994", status: "approved", stale: true, executableAt: 2000 })];
  const watcher = new ProposalWatcher({ store, source: async () => rows, notifier, webOrigin, now: () => 2000 });
  assert.equal((await watcher.poll()).delivered, 2);
  assert.deepEqual(indexes, ["9007199254740994", "9007199254740994"]);
  rows = rows.map(p => ({ ...p, status: "active", statusAt: 0 }));
  assert.equal((await watcher.poll()).queued, 0, "older provider data cannot regress persisted status");
});

test("bad pages roll back the whole observation and do not suppress a later healthy read", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db); register(store);
  let rows = [view(), view({ index: "2", read: { match: false, endpoints: ["a", "b"], accounts: [] } })];
  const notifier = new Notifier(store, device => ({ channel: device.channel, async send() { return { delivered: true }; } }), () => 1000);
  const watcher = new ProposalWatcher({ store, source: async () => rows, notifier, webOrigin, now: () => 1000 });
  assert.deepEqual((await watcher.poll()).errors, [multisig]);
  assert.equal(store.observation(multisig, rows[0]!.index), undefined);
  rows = [view()]; assert.equal((await watcher.poll()).delivered, 2);
});

test("polling schedule drains an active poll before close and creates no later poll", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db); register(store);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const watcher = new ProposalWatcher({ store, source: async () => { calls++; await gate; return []; },
    notifier: new Notifier(store, () => undefined), webOrigin });
  const runtime = watcher.start();
  assert.throws(() => watcher.start(), /already scheduled/);
  let closed = false;
  const closing = runtime.close().then(() => { closed = true; });
  await Promise.resolve(); assert.equal(closed, false);
  release(); await closing;
  assert.equal(closed, true); assert.equal(calls, 1);
});

test("runtime composes configured senders, publishes external events once and drains before database close", async t => {
  const core = await createApp(loadConfig({ PORT: "38001", DATABASE_PATH: ":memory:", SIWS_ORIGIN: webOrigin }));
  t.after(() => core.close());
  const svm = makeSvm();
  const squad = setupMultisig(svm);
  const runtime = createNotificationRuntime(core.core, { rpc: localRpc(svm), webOrigin,
    readMember: async (_address, key) => ({ key, initiate: true, vote: true, execute: true }),
    senders: { telegram: telegram.config, fetcher: async (_url, init) => {
      // Private chat displays only a generic alert, even for detailed audit events.
      const body = JSON.parse(init!.body as string) as { text: string };
      assert.equal(body.text, "OpenSquadron\nOpen the app to review an update.");
      return Response.json({ ok: true });
    } } });
  const address = squad.multisigPda.toBase58();
  runtime.store.register(owner, { multisig: address, channel: "telegram", target: "12345", events: ["audit.verdict"] }, consent);
  const event = {
    type: "audit.verdict" as const,
    multisig: address,
    eventId: "audit-1",
    index: "1",
    severity: "warn" as const,
    body: "Review — Proposal #1\nFirst payment to a new recipient.",
  };
  assert.equal(runtime.publish(event), true); assert.equal(runtime.publish(event), false);
  const queued = runtime.store.pending(Date.now(), 10);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.payload.body, "Review — Proposal #1\nFirst payment to a new recipient.");
  assert.equal(runtime.hasAuditSubscriber(address), true);
  assert.deepEqual(runtime.auditSquadrons(), [address]);
  const observed: { kind: string; multisig: string; detail?: string }[] = [];
  const off = runtime.onEvent((ev) => { observed.push(ev); });
  runtime.emit({ kind: "watcher.balance", multisig: address, detail: "breach:runway" });
  off();
  runtime.emit({ kind: "watcher.balance", multisig: address, detail: "ignored-after-unsub" });
  assert.deepEqual(observed, [{ kind: "watcher.balance", multisig: address, detail: "breach:runway" }]);
  let report: { delivered: number } | undefined;
  runtime.start(1000, result => { report = result ?? undefined; throw new Error("diagnostic callback failed"); });
  assert.throws(() => runtime.start(), /already started/);
  await runtime.close();
  assert.equal(report!.delivered, 1);
  assert.equal((await runtime.notifier.flush()).delivered, 0);
});
