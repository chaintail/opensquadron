import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import type { ConfigAction, Rpc } from "@opensquadron/contracts";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import { sha256Hex } from "@opensquadron/txcheck";
import { extractSignature } from "../../data/live/broadcast.ts";
import type { BroadcastPairClients } from "../../data/live/broadcast.ts";
import { createFixtureData } from "../../data/fixture/index.ts";
import { VERIFIED_USDC_MINT } from "../../data/live/tokens.ts";
import { encodeConfigActions } from "./borsh.ts";
import { createDevChain, devChains } from "./dev/chain.ts";
import { broadcastPreparedConfig, prepareCreate, readState, recheckCreate, toBase64, toTransaction, verifiedAccounts } from "./engine.ts";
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

test("the final wire is simulated on both endpoints before and after a hold", async () => {
  const { device } = world();
  const requests: string[] = [];
  const reader = (rpc: Rpc): Rpc => ({
    ...rpc,
    simulate: async (wire, options) => {
      assert.equal(options.replaceRecentBlockhash, false);
      assert.equal(options.sigVerify, false);
      assert.deepEqual(options.accounts, [CONTROLLER]);
      requests.push(wire);
      return rpc.simulate(wire, options);
    },
  });
  const pair: Device = { ...device, readers: [reader(device.readers[0]), reader(device.readers[1])] };
  const entered: ConfigAction[] = [{ op: "setTimeLock", newTimeLock: 3600 }];
  const input = { creator: CONTROLLER, entered, shown: entered, alsoApprove: false };
  const made = await prepareCreate(pair, known, input);
  assert.ok(made.ok, show(made));
  assert.equal(made.value.debitLamports, "2005000");
  await recheckCreate(pair, known, input, made.value);
  assert.deepEqual(requests, Array(4).fill(made.value.prepared.txB64));
  await assert.rejects(() => recheckCreate(pair, known, { ...input, alsoApprove: true }, made.value), /reviewed proposal changed/);
  await assert.rejects(() => recheckCreate(pair, known, input, { ...made.value, debitLamports: "1" }), /cost changed/);
});

test("stale proposals, voter changes and changed limit balances never reach a wallet", async () => {
  const { device } = world();
  const state = await readState(device, known);
  const entered: ConfigAction[] = [{ op: "setTimeLock", newTimeLock: 3600 }];
  const input = { creator: CONTROLLER, entered, shown: entered, alsoApprove: false };
  for (const changed of [
    { ...state, transactionIndex: "99" },
    { ...state, threshold: 1 },
    { ...state, spendingLimits: state.spendingLimits.map((l) => ({ ...l, remaining: "1" })) },
    { ...state, members: state.members.filter((m) => m.key !== DIRECTOR) },
  ]) {
    const result = await prepareCreate(device, known, input, changed);
    assert.ok(!result.ok && "stop" in result && result.stop.code === "changed");
  }
});

test("even an initiating agent or a voting non-proposer cannot start a config change", async () => {
  const entered: ConfigAction[] = [{ op: "setTimeLock", newTimeLock: 3600 }];
  for (const creator of [AGENT, DIRECTOR, NEW_KEY]) {
    const { device } = world(creator);
    await assert.rejects(() => prepareCreate(device, known, { creator, entered, shown: entered, alsoApprove: false }), /cannot create/);
  }
});

test("stale and forged verification receipts stop a config review", async () => {
  const { device } = world();
  const rpc = device.rpc;
  const bad: Device = { ...device, rpc: { ...rpc, readVerified: async (keys, o) => {
    const result = await rpc.readVerified(keys, o);
    result.read.accounts[0]!.dataHash = "0".repeat(64);
    return result;
  } } };
  await assert.rejects(() => readState(bad, known), { name: "EndpointMismatchError" });
  await assert.rejects(() => verifiedAccounts(device, [device.multisig], 4_001), { name: "EndpointMismatchError" });
});

test("a failing final simulation, a missing post-state or a disputed debit blocks creation", async () => {
  const { device } = world();
  const entered: ConfigAction[] = [{ op: "changeThreshold", newThreshold: 3 }];
  const [first, second] = device.readers;
  for (const kind of ["error", "missing", "changed"]) {
    const reader: Rpc = { ...second, simulate: async (tx, o) => {
      const result = await second.simulate(tx, o);
      if (kind === "error") result.err = "failed";
      if (kind === "missing") delete result.accounts;
      if (kind === "changed") result.accounts![0]!.lamports = "4";
      return result;
    } };
    await assert.rejects(() => prepareCreate({ ...device, readers: [first, reader] }, known, {
      creator: CONTROLLER, entered, shown: entered, alsoApprove: false,
    }), { name: kind === "changed" ? "EndpointMismatchError" : "ChangeStop" });
  }
});

test("a cap above safe integer precision and its full terms survive config encoding and recheck", async () => {
  const { device } = world();
  const cap: ConfigAction = {
    op: "addSpendingLimit", createKey: NEW_KEY, vaultIndex: 1, mint: VERIFIED_USDC_MINT,
    amount: "18446744073709551615", period: "month", members: [TREASURER, DIRECTOR], destinations: [CONTROLLER],
  };
  const input = { creator: CONTROLLER, entered: [cap], shown: [cap], alsoApprove: false, precision: { mint: cap.mint, decimals: 6 } };
  const state = await readState(device, known);
  const made = await prepareCreate(device, known, input, state);
  assert.ok(made.ok, show(made));
  assert.deepEqual(made.value.carried, [cap]);
  await recheckCreate(device, known, input, made.value);
  await assert.rejects(prepareCreate(device, known, { ...input, precision: { mint: cap.mint, decimals: 5 } }), /precision/);
  for (const invalid of [
    { ...cap, amount: "0" }, { ...cap, amount: "18446744073709551616" }, { ...cap, vaultIndex: 42 },
    { ...cap, members: [AGENT] }, { ...cap, members: [NEW_KEY] }, { ...cap, members: [DIRECTOR, DIRECTOR] },
    { ...cap, destinations: [CONTROLLER, CONTROLLER] }, { ...cap, destinations: ["11111111111111111111111111111111"] },
  ]) {
    await assert.rejects(prepareCreate(device, known, { ...input, shown: [invalid], entered: [invalid] }), /cap, vault/);
  }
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

test("a hosted agent that looked like a normal member cannot receive direct spending authority", async () => {
  const { device } = world();
  const cap: ConfigAction = { op: "addSpendingLimit", createKey: NEW_KEY, vaultIndex: 0, mint: "SOL",
    amount: "300000", period: "day", members: [DIRECTOR, AGENT], destinations: [CONTROLLER] };
  const input = { creator: CONTROLLER, entered: [cap], shown: [cap], alsoApprove: false, precision: { mint: "SOL", decimals: 9 } };
  const empty = { ...known, agentKeys: [] };
  const state = await readState(device, empty);
  assert.equal(state.members.find(m => m.key === AGENT)?.kind, "human");
  const changed = await prepareCreate(device, known, input, state);
  assert.equal(changed.ok, false);
  assert.match(show(changed), /changed/);
  await assert.rejects(prepareCreate(device, known, input), /cap, vault|agent can propose only/);
});

test("membership authority is checked before the prompt and after wallet return, even for a new key", async () => {
  const { device } = world();
  const add: ConfigAction = { op: "addMember", newMember: { key: NEW_KEY, initiate: true, vote: true, execute: false } };
  const input = { creator: CONTROLLER, entered: [add], shown: [add], alsoApprove: false };
  const made = await prepareCreate(device, known, input);
  assert.ok(made.ok, show(made));
  await recheckCreate(device, known, input, made.value);
  const changed = { ...known, agentKeys: [...known.agentKeys, NEW_KEY] };
  await assert.rejects(recheckCreate(device, changed, input, made.value), /agent can propose only/);
  await assert.rejects(prepareCreate(device, { ...known, agentKeys: [NEW_KEY] }, input), /agent can propose only/);
});

test("agent protections allow removal and propose-only membership without a server", async () => {
  const { device } = world();
  const make = (action: ConfigAction) => prepareCreate(device, { ...known, agentKeys: [...known.agentKeys, NEW_KEY] },
    { creator: CONTROLLER, entered: [action], shown: [action], alsoApprove: false });
  await assert.rejects(make({ op: "addMember", newMember: { key: NEW_KEY, initiate: true, vote: false, execute: true } }), /agent can propose only/);
  assert.ok((await make({ op: "addMember", newMember: { key: NEW_KEY, initiate: true, vote: false, execute: false } })).ok);
  assert.ok((await make({ op: "removeMember", oldMember: AGENT })).ok);
});
