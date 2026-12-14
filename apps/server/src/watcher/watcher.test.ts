import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { accounts } from "@sqds/multisig";
import { proposalPda, transactionPda } from "@opensquadron/squads";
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
import { historyRpc, retainedRows } from "../agent-host/runner/tests/history-rpc.ts";
import { createNotificationRuntime } from "./runtime.ts";
import { fakeTelegram } from "../notify/fakeTelegram.spec.ts";

const webOrigin = "https://treasury.example";
const telegram = fakeTelegram();
const consent = { scope: telegram.binding.scope, registeredAt: 0 };
const multisig = "11111111111111111111111111111111";
const owner = "So11111111111111111111111111111111111111112";
const allEvents: PushType[] = ["proposal.new", "proposal.approved", "proposal.unlocked", "proposal.executed"];

function view(overrides: Partial<ProposalView> = {}): ProposalView {
  const index = overrides.index ?? "9007199254740993";
  const pdas = { transaction: transactionPda(multisig, index), proposal: proposalPda(multisig, index) };
  return { multisig, index, kind: "vault", status: "active", stale: false, statusAt: 1000,
    threshold: 1, rejectCutoff: 1, approved: [], rejected: [], cancelled: [], creator: owner, actions: [], flags: [],
    read: { match: true, endpoints: ["https://a.test", "https://b.test"], accounts:
      [multisig, pdas.transaction, pdas.proposal].map(address => ({ address, slot: 100, dataHash: "a".repeat(64) })) },
    pdas, ...overrides };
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
    { inline_keyboard: [[{ text: "Review update", url: `${webOrigin}/s/${address}/proposals/1` }]] });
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

test("an exact full page behind 1001 closed indexes commits only after every finalized read succeeds", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db);
  const { rpc, reads, calls, bank, multisig: squad } = historyRpc(1051n, retainedRows(50));
  store.register(owner, { multisig: squad, channel: "telegram", target: "12345", events: allEvents });
  const triggers: string[] = [];
  const sent: string[] = [];
  const now = () => 1_700_000_010_000;
  const notifier = new Notifier(store, (device, p) => ({ channel: device.channel, async send() {
    sent.push(p.type + " " + p.index);
    return { delivered: true };
  } }), now);
  const source = squadsProposalSource(rpc, 1);
  const watcher = new ProposalWatcher({ store, source, notifier, webOrigin, now,
    onEvent: event => { triggers.push(event.detail!); } });
  const paired = rpc.readVerified.bind(rpc);
  const last = transactionPda(squad, "1");
  for (const fault of ["timeout", "mismatch", "short"]) {
    rpc.readVerified = async (keys, options) => {
      const result = await paired(keys, options);
      if (keys.includes(last)) {
        if (fault === "timeout") throw new DOMException("Interrupted second payload group", "TimeoutError");
        if (fault === "mismatch") result.read.match = false;
        if (fault === "short") result.accounts.pop();
      }
      return result;
    };
    assert.deepEqual((await watcher.poll()).errors, [squad]);
    assert.equal(store.observation(squad, "50"), undefined);
    assert.equal(store.observation(squad, "1"), undefined);
    assert.deepEqual([triggers, sent], [[], []]);
  }
  rpc.readVerified = paired;
  const first = watcher.poll();
  assert.equal(first, watcher.poll());
  assert.deepEqual(await first, { squadrons: 1, proposals: 50, queued: 1, delivered: 1, failed: 0, errors: [] });
  assert.equal((await watcher.poll()).queued, 0);
  assert.deepEqual(sent, ["proposal.approved 1"]);
  assert.deepEqual(triggers, ["proposal:1"]);
  const header = proposalPda(squad, "1");
  bank.set(header, historyRpc(1051n, [[1n, "executed"]]).bank.get(header)!);
  assert.equal((await watcher.poll()).queued, 1);
  assert.equal((await watcher.poll()).queued, 0);
  assert.deepEqual(sent, ["proposal.approved 1", "proposal.executed 1"]);
  assert.deepEqual(triggers, ["proposal:1", "executed:1"]);
  assert.ok(reads.every(r => r.options?.commitment === "finalized"));
  assert.deepEqual(calls, { listings: 0, forbidden: 0 });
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

test("first observations separate vote notices, approval notices, delayed unlocks and audit wakes", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db);
  store.register(owner, { multisig, channel: "telegram", target: "12345", events: allEvents });
  store.register(owner, { multisig, channel: "fcm", target: "only-votes", events: ["proposal.new"] });
  const wakes: string[] = [];
  const sent: string[] = [];
  let now = 1999;
  const notifier = new Notifier(store, (device, p) => ({ channel: device.channel, async send() {
    sent.push([device.channel, p.index, p.type].join(" "));
    return { delivered: true };
  } }), () => now);
  let rows = [
    view({ index: "1", status: "draft" }),
    view({ index: "2", stale: true }),
    view({ index: "3", kind: "config", status: "approved", stale: true, executableAt: 1000 }),
    view({ index: "4", status: "approved", stale: true, approved: [owner], threshold: 3, executableAt: 2000 }),
    view({ index: "5", kind: "batch", status: "approved", stale: true }),
    view({ index: "6", kind: "config", status: "approved", executableAt: 5000 }),
    view({ index: "7" }),
    view({ index: "8", status: "executed" }),
    view({ index: "9", status: "cancelled" }),
    view({ index: "10", status: "rejected" }),
  ];
  const watcher = new ProposalWatcher({ store, source: async () => rows, notifier, webOrigin, now: () => now,
    onEvent: event => { wakes.push(event.detail!); } });
  const first = watcher.poll();
  assert.equal(watcher.poll(), first);
  assert.equal((await first).delivered, 5);
  assert.deepEqual(sent.sort(), ["fcm 7 proposal.new", "telegram 4 proposal.approved", "telegram 5 proposal.approved",
    "telegram 6 proposal.approved", "telegram 7 proposal.new"]);
  assert.deepEqual(wakes, ["proposal:4", "proposal:5", "proposal:6", "proposal:7"]);
  assert.equal((await watcher.poll()).queued, 0);
  // The stale vault still has a time lock. The batch has no readable unlock time.
  now = 2000;
  assert.equal((await watcher.poll()).delivered, 1);
  assert.equal(sent.at(-1), "telegram 4 proposal.unlocked");
  rows = [view({ index: "1" }), view({ index: "4", status: "draft" }),
    view({ index: "5", kind: "batch", status: "approved", stale: true, executableAt: 2000 }),
    view({ index: "6", kind: "config", status: "approved", stale: true, executableAt: 5000 }),
    view({ index: "7", status: "approved", executableAt: 500 }), view({ index: "8" })];
  now = 5000;
  assert.equal((await watcher.poll()).delivered, 4);
  assert.deepEqual(sent.slice(-4).sort(), ["fcm 1 proposal.new", "telegram 1 proposal.new",
    "telegram 5 proposal.unlocked", "telegram 7 proposal.approved"]);
  assert.deepEqual(wakes.slice(4), ["proposal:1"]);
  assert.equal(store.observation(multisig, "4")?.status, "approved");
  rows = [view({ index: "4", status: "executed", statusAt: 5000 })];
  assert.equal((await watcher.poll()).delivered, 1);
  assert.equal((await watcher.poll()).queued, 0);
  assert.deepEqual(wakes.slice(5), ["executed:4"]);
});

test("runtime wakes once for a verified approved vault at the stale boundary without asking for votes", async t => {
  const core = await createApp(loadConfig({ PORT: "38001", DATABASE_PATH: ":memory:", SIWS_ORIGIN: webOrigin }));
  const svm = makeSvm();
  const squad = setupMultisig(svm, { timeLock: 60 });
  const tx = createVaultTransaction(svm, squad, [new TransactionInstruction({ programId: SystemProgram.programId,
    data: systemTransferData(1n), keys: [{ pubkey: squad.vaultPda, isSigner: true, isWritable: true },
      { pubkey: squad.member.publicKey, isSigner: false, isWritable: true }] })]);
  requireSuccess(propose(svm, squad, tx.idx));
  requireSuccess(approve(svm, squad, tx.idx));
  const account = svm.getAccount(squad.multisigPda)!;
  const [state] = accounts.Multisig.deserialize(account.data);
  const [data] = accounts.Multisig.fromArgs({ ...state, staleTransactionIndex: state.transactionIndex }).serialize();
  svm.setAccount(squad.multisigPda, { ...account, data });
  const address = squad.multisigPda.toBase58();
  const events: unknown[] = [];
  let calls = 0;
  const runtime = createNotificationRuntime(core.core, { rpc: localRpc(svm), webOrigin,
    now: () => Number(svm.getClock().unixTimestamp) * 1000,
    senders: { telegram: telegram.config, fetcher: async () => { calls++; return Response.json({ ok: true }); } },
    readMember: async (_address, key) => ({ key, initiate: true, vote: true, execute: true }),
    onEvent: () => { throw new Error("isolated listener"); } });
  t.after(async () => { await runtime.close(); await core.close(); });
  runtime.onEvent(event => events.push(event));
  const registered = runtime.store.register(owner, { multisig: address, channel: "telegram", target: "12345",
    events: ["proposal.new", "audit.verdict"] }, consent);
  assert.equal((await runtime.watcher.poll()).queued, 1);
  assert.equal((await runtime.watcher.poll()).queued, 0);
  assert.deepEqual(events, [{ kind: "watcher.proposal", multisig: address, detail: "proposal:1" }]);
  assert.equal(calls, 0);
  runtime.store.remove(registered.id, owner);
  assert.equal((await runtime.watcher.poll()).squadrons, 0);
});

test("bad pages roll back the whole observation and do not suppress a later healthy read", async t => {
  const core = new Store(":memory:"); t.after(() => core.close());
  const store = new NotificationStore(core.db); register(store);
  let rows = [view(), view({ index: "2", read: { match: false, endpoints: ["a", "b"], accounts: [] } })];
  const notifier = new Notifier(store, device => ({ channel: device.channel, async send() { return { delivered: true }; } }), () => 1000);
  const triggers: string[] = [];
  const watcher = new ProposalWatcher({ store, source: async () => rows, notifier, webOrigin, now: () => 1000,
    onEvent: event => { triggers.push(event.detail!); } });
  assert.deepEqual((await watcher.poll()).errors, [multisig]);
  assert.equal(store.observation(multisig, rows[0]!.index), undefined);
  const other = view({ index: "2" });
  for (const read of [
    { ...other.read, endpoints: ["https://a.test", "https://a.test"] as [string, string] },
    { ...other.read, accounts: other.read.accounts.filter(a => a.address !== other.pdas.transaction) },
    { ...other.read, accounts: other.read.accounts.filter(a => a.address !== other.pdas.proposal) },
  ]) {
    rows = [view(), { ...other, read }];
    assert.deepEqual((await watcher.poll()).errors, [multisig]);
  }
  assert.deepEqual(triggers, []);
  rows = [view()]; assert.equal((await watcher.poll()).delivered, 2);
  assert.deepEqual(triggers, ["proposal:" + rows[0]!.index]);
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
