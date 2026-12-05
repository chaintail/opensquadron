import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import type { ConfigAction, Rpc } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { sha256Hex } from "@opensquadron/txcheck";
import { extractSignature } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { encodeConfigActions } from "./borsh.ts";
import { createDevChain, devChains } from "./dev/chain.ts";
import { broadcastPreparedConfig, prepareCreate, readState, toBase64, toTransaction } from "./engine.ts";
import type { Device, Known } from "./engine.ts";
import { withCleanup } from "./model.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const NEW_KEY = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)).slice(0, 600);

const known: Known = { agentKeys: [AGENT], vaultIndexes: [0, 1] };

function world(key = CONTROLLER): { device: Device } {
  const data = createFixtureData();
  // A fresh chain per test: the dev chain is cached by squadron and key, so give each its own squadron.
  data.snapshot = { ...data.snapshot, multisig: `fixture:${devChains().size}` };
  return { device: createDevChain({ snapshot: data.snapshot, key }) };
}

test("the device reads the squadron and the spending limit that names the Treasurer from both endpoints", async () => {
  const { device } = world();
  const state = await readState(device, known);
  assert.equal(state.members.length, 4);
  assert.equal(state.members.find((m) => m.key === AGENT)?.kind, "agent");
  assert.equal(state.spendingLimits.length, 1);
  assert.deepEqual(state.spendingLimits[0]!.members, [TREASURER]);
  assert.equal(state.spendingLimits[0]!.amount, "5000000000");
});

test("removing a member builds one proposal with the limit cleanup, and verifyPrepared passes it", async () => {
  const { device } = world();
  const state = await readState(device, known);
  const entered: ConfigAction[] = [{ op: "removeMember", oldMember: TREASURER }];
  const shown = withCleanup(entered, state);
  assert.equal(shown.length, 2);
  assert.equal(shown[1]!.op, "removeSpendingLimit");
  const made = await prepareCreate(device, known, { creator: CONTROLLER, entered, shown, alsoApprove: false });
  assert.ok(made.ok, show(made));
  assert.equal(made.value.intent.action, "config.create");
  assert.equal(made.value.intent.transactionIndex, "1");
  assert.equal(made.value.intent.payloadHash, sha256Hex(encodeConfigActions(shown)));
  assert.deepEqual(made.value.carried, shown);
});

test("create and approve uses its own intent", async () => {
  const { device } = world();
  const state = await readState(device, known);
  const entered: ConfigAction[] = [{ op: "changeThreshold", newThreshold: 3 }];
  const made = await prepareCreate(device, known, { creator: CONTROLLER, entered, shown: withCleanup(entered, state), alsoApprove: true });
  assert.ok(made.ok, show(made));
  assert.equal(made.value.intent.action, "config.createAndApprove");
});

test("every other action builds and is carried back exactly", async () => {
  const { device } = world();
  const state = await readState(device, known);
  const each: ConfigAction[][] = [
    [{ op: "addMember", newMember: { key: NEW_KEY, initiate: true, vote: true, execute: false } }],
    [{ op: "setTimeLock", newTimeLock: 3600 }],
    [{ op: "setRentCollector", newRentCollector: null }],
    [{ op: "setRentCollector", newRentCollector: NEW_KEY }],
  ];
  for (const entered of each) {
    const made = await prepareCreate(device, known, { creator: CONTROLLER, entered, shown: withCleanup(entered, state), alsoApprove: false });
    assert.ok(made.ok, `${entered[0]!.op}: ${show(made)}`);
    assert.deepEqual(made.value.carried, entered);
  }
});

test("a cleanup the screen did not show stops before anything is built", async () => {
  const { device } = world();
  const entered: ConfigAction[] = [{ op: "removeMember", oldMember: TREASURER }];
  // The screen showed the removal alone: it had not read the limit.
  const made = await prepareCreate(device, known, { creator: CONTROLLER, entered, shown: entered, alsoApprove: false });
  assert.equal(made.ok, false);
  assert.ok("stop" in made && made.stop.code === "changed");
});

test("a payload that differs from the shown actions is refused by verifyPrepared", async () => {
  const { device } = world();
  const state = await readState(device, known);
  const entered: ConfigAction[] = [{ op: "removeMember", oldMember: TREASURER }];
  const shown = withCleanup(entered, state);
  // The builder is handed other actions than the intent hashes: the squadron the screen showed
  // would be signed as something else.
  const wrong: ConfigAction[] = [{ op: "removeMember", oldMember: DIRECTOR }, ...shown.slice(1)];
  const made = await prepareCreate(
    { ...device, rpc: device.rpc },
    known,
    { creator: CONTROLLER, entered: wrong, shown, alsoApprove: false },
  );
  assert.equal(made.ok, false);
});

test("endpoints that disagree, or are one host, are a Stop that cannot be acknowledged", async () => {
  const { device } = world();
  const disagree: Device = { ...device, rpc: { ...device.rpc, readVerified: async (list, o) => { const r = await device.rpc.readVerified(list, o); return { ...r, read: { ...r.read, match: false } }; } } };
  await assert.rejects(() => readState(disagree, known), { name: "EndpointMismatchError" });
  const same: Device = { ...device, rpc: { ...device.rpc, readVerified: async (list, o) => { const r = await device.rpc.readVerified(list, o); return { ...r, read: { ...r.read, endpoints: ["bank:one", "bank:one"] } }; } } };
  await assert.rejects(() => readState(same, known), { name: "EndpointMismatchError" });
});

test("two readers that list different spending limits are a Stop, and the builder refuses a removal on such a pair", async () => {
  const { device } = world();
  const [first, second] = device.readers;
  const lying: Device = { ...device, readers: [first, { ...second, getProgramAccounts: async () => [] }] };
  await assert.rejects(() => readState(lying, known), { name: "EndpointMismatchError" });
  const entered: ConfigAction[] = [{ op: "removeMember", oldMember: TREASURER }];
  const state = await readState(device, known);
  await assert.rejects(() => prepareCreate(lying, known, { creator: CONTROLLER, entered, shown: withCleanup(entered, state), alsoApprove: false }), { name: "EndpointMismatchError" });
});

test("FIX-SEND2: config proposal broadcasts through the shared broadcaster, watches same signature while undecided, and rebuilds on fresh index after expiry", async () => {
  const signer = Keypair.generate();
  const data = createFixtureData();
  data.snapshot = {
    ...data.snapshot,
    multisig: `fixture:broadcast:${devChains().size}`,
    members: data.snapshot.members.map((m, idx) => (idx === 0 ? { ...m, key: signer.publicKey.toBase58() } : m)),
  };
  const device = createDevChain({ snapshot: data.snapshot, key: signer.publicKey.toBase58() });
  const state = await readState(device, known);
  const entered: ConfigAction[] = [{ op: "changeThreshold", newThreshold: 2 }];
  const shown = withCleanup(entered, state);
  const made = await prepareCreate(device, known, { creator: signer.publicKey.toBase58(), entered, shown, alsoApprove: true });
  assert.ok(made.ok, show(made));
  assert.equal(made.value.intent.transactionIndex, "1");

  const tx = toTransaction(made.value.prepared);
  tx.sign([signer]);
  const signedB64 = toBase64(tx);
  const sig = extractSignature(signedB64)!;

  let clock = 0;
  let landed = false;
  const primarySent: string[] = [];
  const secondarySent: string[] = [];
  const epA: Rpc = {
    ...device.rpc,
    endpoint: "https://cfg-a.test",
    send: async (wire) => {
      primarySent.push(wire);
      if (primarySent.length >= 4) landed = true;
      return sig;
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_020, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const epB: Rpc = {
    ...device.rpc,
    endpoint: "https://cfg-b.test",
    send: async (wire) => {
      secondarySent.push(wire);
      return sig;
    },
    getSignatureStatuses: async (sigs) =>
      sigs.map((signature) => (landed ? { signature, slot: 4_020, err: null, confirmationStatus: "confirmed" } : null)),
  };
  const broadcast: BroadcastPairClients = {
    endpoints: [epA, epB],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> => ({
      state: "valid",
      blockHeight: 4_000,
      heights: [4_000, 4_000],
      slots: [4_100, 4_100],
      endpoints: [epA.endpoint, epB.endpoint],
    }),
  };

  const res = await broadcastPreparedConfig({
    device: { ...device, broadcast },
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 120_000, now: () => clock, sleep: async (ms) => { clock += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
  });
  assert.equal(res.state, "confirmed");
  assert.equal(primarySent.length, 4);
  assert.equal(secondarySent.length, 4);
  assert.ok([...primarySent, ...secondarySent].every((w) => w === signedB64));

  // Undecided -> resumeOnly watches same sig with 0 sends until two-endpoint expiry.
  let clock2 = 0;
  let expired = false;
  const sends2: string[] = [];
  const broadcast2: BroadcastPairClients = {
    endpoints: [
      { ...epA, send: async (w) => { sends2.push(w); return sig; }, getSignatureStatuses: async (s) => s.map(() => null) },
      { ...epB, send: async (w) => { sends2.push(w); return sig; }, getSignatureStatuses: async (s) => s.map(() => null) },
    ],
    checkBlockhashExpiry: async (): Promise<BlockhashExpiryDecision> =>
      expired
        ? { state: "expired", blockHeight: 2_000_000_000, heights: [2_000_000_000, 2_000_000_001], slots: [2_000_000_100, 2_000_000_101], endpoints: [epA.endpoint, epB.endpoint] }
        : { state: "valid", blockHeight: 4_000, heights: [4_000, 4_000], slots: [4_100, 4_100], endpoints: [epA.endpoint, epB.endpoint] },
  };
  const undecided = await broadcastPreparedConfig({
    device: { ...device, broadcast: broadcast2 },
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
  });
  assert.equal(undecided.state, "undecided");
  const sendsBeforeResume = sends2.length;
  expired = true;
  const afterExpiry = await broadcastPreparedConfig({
    device: { ...device, broadcast: broadcast2 },
    broadcastOptions: { resendIntervalMs: 2_000, pollIntervalMs: 2_000, expiryPollIntervalMs: 4_000, confirmTimeoutMs: 4_000, now: () => clock2, sleep: async (ms) => { clock2 += ms; } },
    signedB64,
    signature: sig,
    lastValidBlockHeight: made.value.prepared.lastValidBlockHeight,
    resumeOnly: true,
  });
  assert.equal(afterExpiry.state, "expired");
  assert.equal(sends2.length, sendsBeforeResume);

  // If proposal #1 landed on chain, a fresh prepareCreate rebuilds on index #2.
  await broadcastPreparedConfig({ device, signedB64, signature: sig, lastValidBlockHeight: made.value.prepared.lastValidBlockHeight });
  const rebuilt = await prepareCreate(device, known, { creator: signer.publicKey.toBase58(), entered, shown, alsoApprove: true });
  assert.ok(rebuilt.ok);
  assert.equal(rebuilt.value.intent.transactionIndex, "2");
});
