import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { accounts, generated } from "@sqds/multisig";
import { ConfigActionSchema, DecodedActionSchema, ProposalViewSchema, RiskFlagSchema, SquadronSnapshotSchema } from "@opensquadron/contracts";
import type { AccountInfo, ConfigAction, ProposalView, SquadronSnapshot } from "@opensquadron/contracts";
import snapshotFixture from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import proposalFixtures from "@opensquadron/contracts/fixtures/core/proposals.json" with { type: "json" };
import { SQUADS_PROGRAM_ID, proposalPda, spendingLimitPda, transactionPda } from "@opensquadron/squads";
import {
  configProposalFlags, decodeConfigProposal, decodeConfigTransaction, describeConfigActions, isConfigRecord, isInitiateOnly,
} from "@opensquadron/decode";

const snapshot: SquadronSnapshot = SquadronSnapshotSchema.parse(snapshotFixture);
const [treasurer, controller, director, agent] = snapshot.members.map(member => member.key) as [string, string, string, string];
const limit = snapshot.spendingLimits[0]!;
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const assets = new Map([[usdc, { mint: usdc, symbol: "USDC", decimals: 6 }]]);
const newKey = "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj";
// The installed Beet u64 writer accepts bigint, as used in the Squads builders.
// Its older declaration only lists number and BN. Verify the serialized amount below.
const chainAmount = (raw: string) => BigInt(raw) as unknown as Extract<generated.ConfigAction, { __kind: "AddSpendingLimit" }>["amount"];
const describeOne = (action: ConfigAction, context = { assets }) => {
  const [decoded] = describeConfigActions([action], snapshot, context);
  assert.ok(decoded);
  DecodedActionSchema.parse(decoded);
  assert.equal(decoded.op, action.op);
  return decoded;
};

test("addMember lists the new key and its permissions", () => {
  const decoded = describeOne({ op: "addMember", newMember: { key: newKey, initiate: true, vote: false, execute: false } });
  assert.equal(decoded.before, "4 members");
  assert.equal(decoded.after, `5 members; ${newKey} with Initiate only`);
  assert.equal(describeOne({ op: "addMember", newMember: { key: newKey, initiate: true, vote: true, execute: true } }).after, `5 members; ${newKey} with all permissions`);
  assert.match(describeOne({ op: "addMember", newMember: { key: treasurer, initiate: true, vote: false, execute: false } }).after, /already a member/);
});

test("removeMember names the spending limits that still name the key", () => {
  const decoded = describeOne({ op: "removeMember", oldMember: treasurer });
  assert.equal(decoded.before, `4 members; ${treasurer} has all permissions`);
  assert.equal(decoded.after, "3 members; 1 spending limit still names this key");
  assert.equal(describeOne({ op: "removeMember", oldMember: agent }).after, "3 members");
  assert.match(describeOne({ op: "removeMember", oldMember: newKey }).after, /not a member/);
});

test("removeMember says when too few voters would remain", () => {
  const two: SquadronSnapshot = { ...snapshot, threshold: 3 };
  const [decoded] = describeConfigActions([{ op: "removeMember", oldMember: director }], two);
  assert.match(decoded!.after, /3 approvals are needed but only 2 voters would remain, so the action fails/);
});

test("changeThreshold shows approvals against voters", () => {
  const decoded = describeOne({ op: "changeThreshold", newThreshold: 3 });
  assert.equal(decoded.before, "2 approvals of 3 voters");
  assert.equal(decoded.after, "3 approvals of 3 voters");
  assert.match(describeOne({ op: "changeThreshold", newThreshold: 4 }).after, /so the action fails$/);
  assert.match(describeOne({ op: "changeThreshold", newThreshold: 0 }).after, /so the action fails$/);
});

test("setTimeLock shows the wait in words", () => {
  assert.deepEqual(
    [describeOne({ op: "setTimeLock", newTimeLock: 90000 })].map(d => [d.before, d.after]),
    [["10 minutes", "1 day 1 hour"]],
  );
  assert.equal(describeOne({ op: "setTimeLock", newTimeLock: 0 }).after, "no wait");
});

test("setRentCollector shows both collectors and the cleared case", () => {
  const decoded = describeOne({ op: "setRentCollector", newRentCollector: newKey });
  assert.equal(decoded.before, snapshot.rentCollector);
  assert.equal(decoded.after, newKey);
  assert.match(describeOne({ op: "setRentCollector", newRentCollector: null }).after, /^none;/);
});

test("addSpendingLimit shows the limit in token units", () => {
  const decoded = describeOne({
    op: "addSpendingLimit", createKey: newKey, vaultIndex: 1, mint: usdc, amount: "1500000", period: "week",
    members: [controller], destinations: [],
  });
  assert.equal(decoded.before, "1 spending limit");
  assert.equal(decoded.after, `2 spending limits; new: 1.5 USDC per week from vault 1 for 1 member (${controller}) to any destination`);
  const sol = describeOne({ op: "addSpendingLimit", createKey: newKey, vaultIndex: 0, mint: "SOL", amount: "2500000000", period: "oneTime", members: [], destinations: [newKey] }, { assets: new Map() });
  assert.match(sol.after, /new: 2.5 SOL once from vault 0 for no members \(\) to 1 destination/);
  assert.match(describeOne({ op: "addSpendingLimit", createKey: newKey, vaultIndex: 0, mint: usdc, amount: "7", period: "day", members: [], destinations: [] }, { assets: new Map() }).after, /7 raw units of EPjF/);
});

test("removeSpendingLimit shows the limit that goes", () => {
  const decoded = describeOne({ op: "removeSpendingLimit", spendingLimit: limit.address });
  assert.match(decoded.before, /^1 spending limit; 5000 USDC per month from vault 0 for 1 member/);
  assert.equal(decoded.after, `0 spending limits; ${limit.address} removed`);
  assert.match(describeOne({ op: "removeSpendingLimit", spendingLimit: newKey }).after, /not a spending limit of this squadron/);
});

test("actions in one proposal build on each other", () => {
  const decoded = describeConfigActions([
    { op: "addMember", newMember: { key: newKey, initiate: true, vote: true, execute: false } },
    { op: "changeThreshold", newThreshold: 4 },
    { op: "removeMember", oldMember: newKey },
  ], snapshot, { assets });
  assert.equal(decoded[1]!.before, "2 approvals of 4 voters");
  assert.equal(decoded[2]!.before, `5 members; ${newKey} has Initiate and Vote`);
  assert.match(decoded[2]!.after, /4 approvals are needed but only 3 voters would remain/);
});

test("the contract fixture config proposal reads the same as its before and after", () => {
  const fixtureAction = ProposalViewSchema.parse(proposalFixtures[0]).actions[0]!;
  assert.equal(fixtureAction.kind, "config");
  const beforeAgent: SquadronSnapshot = { ...snapshot, members: snapshot.members.filter(member => member.key !== agent) };
  const [decoded] = describeConfigActions([{ op: "addMember", newMember: { key: agent, initiate: true, vote: false, execute: false } }], beforeAgent);
  assert.deepEqual(decoded, fixtureAction);
});

test("a config proposal created by an Initiate-only key raises AGENT_CONFIG_PROPOSAL", () => {
  const flags = configProposalFlags(agent, snapshot);
  assert.equal(flags.length, 1);
  assert.deepEqual(RiskFlagSchema.parse(flags[0]), {
    code: "AGENT_CONFIG_PROPOSAL", severity: "danger", enforcement: "advisory",
    evidence: { creator: agent, permissions: "Initiate only", memberKind: "agent", label: "Treasury agent" },
  });
  const result = decodeConfigProposal({ creator: agent, actions: [{ op: "changeThreshold", newThreshold: 1 }], snapshot });
  assert.deepEqual(result.flags.map(flag => flag.code), ["AGENT_CONFIG_PROPOSAL"]);
  assert.equal(result.actions.length, 1);
});

test("keys with a vote or an execute right, and outsiders, raise no flag", () => {
  for (const key of [treasurer, controller, director]) assert.deepEqual(configProposalFlags(key, snapshot), []);
  assert.deepEqual(configProposalFlags(newKey, snapshot), []);
  assert.equal(isInitiateOnly({ initiate: true, vote: false, execute: true }), false);
  assert.equal(isInitiateOnly({ initiate: false, vote: false, execute: false }), false);
});

const configAccount = (creator: string, actions: generated.ConfigAction[], index = 9, multisig = snapshot.multisig): AccountInfo => {
  const [data] = accounts.ConfigTransaction.fromArgs({
    multisig: new PublicKey(multisig), creator: new PublicKey(creator), index, bump: 255, actions,
  }).serialize();
  return { address: transactionPda(multisig, String(index)), owner: SQUADS_PROGRAM_ID, lamports: "1000000", executable: false, dataB64: data.toString("base64"), slot: 1 };
};

test("a ConfigTransaction account decodes each of the seven actions with before and after", () => {
  const key = (value: string) => new PublicKey(value);
  const onChain: generated.ConfigAction[] = [
    { __kind: "AddMember", newMember: { key: key(newKey), permissions: { mask: 1 } } },
    { __kind: "RemoveMember", oldMember: key(treasurer) },
    { __kind: "ChangeThreshold", newThreshold: 3 },
    { __kind: "SetTimeLock", newTimeLock: 3600 },
    { __kind: "AddSpendingLimit", createKey: key(newKey), vaultIndex: 0, mint: PublicKey.default, amount: chainAmount("1000000000"), period: generated.Period.Day, members: [key(controller)], destinations: [] },
    { __kind: "RemoveSpendingLimit", spendingLimit: key(limit.address) },
    { __kind: "SetRentCollector", newRentCollector: key(newKey) },
  ];
  const decoded = decodeConfigTransaction(configAccount(agent, onChain), snapshot, { assets });
  assert.deepEqual(decoded.configActions.map(action => action.op), [
    "addMember", "removeMember", "changeThreshold", "setTimeLock", "addSpendingLimit", "removeSpendingLimit", "setRentCollector",
  ]);
  for (const action of decoded.configActions) ConfigActionSchema.parse(action);
  assert.deepEqual(decoded.actions.map(action => action.kind === "config" && action.op), decoded.configActions.map(action => action.op));
  assert.equal(decoded.creator, agent);
  assert.equal(decoded.index, "9");
  assert.deepEqual(decoded.flags.map(flag => flag.code), ["AGENT_CONFIG_PROPOSAL"]);
  assert.deepEqual(decoded.configActions[4], {
    op: "addSpendingLimit", createKey: newKey, vaultIndex: 0, mint: "SOL", amount: "1000000000", period: "day", members: [controller], destinations: [],
  });
  assert.deepEqual(decoded.configActions[6], { op: "setRentCollector", newRentCollector: newKey });
  const cleared = decodeConfigTransaction(configAccount(treasurer, [{ __kind: "SetRentCollector", newRentCollector: null }]), snapshot);
  assert.deepEqual(cleared.configActions, [{ op: "setRentCollector", newRentCollector: null }]);
  assert.deepEqual(cleared.flags, []);
});

test("a ConfigTransaction account from another multisig or address is refused", () => {
  const account = configAccount(treasurer, [{ __kind: "SetTimeLock", newTimeLock: 5 }]);
  assert.throws(() => decodeConfigTransaction({ ...account, address: newKey }, snapshot), /mismatch/);
  assert.throws(() => decodeConfigTransaction(account, { ...snapshot, multisig: newKey }), /mismatch/);
  assert.throws(() => decodeConfigTransaction({ ...account, owner: newKey }, snapshot), /Invalid Squads owner/);
});

function view(status: ProposalView["status"], stale = false): ProposalView {
  const { multisig } = snapshot;
  const fixture = ProposalViewSchema.parse(proposalFixtures[0]);
  return {
    ...fixture, kind: "config", creator: agent, multisig, index: "9", status, stale,
    actions: [], flags: [], read: { ...fixture.read, match: true },
    pdas: { transaction: transactionPda(multisig, "9"), proposal: proposalPda(multisig, "9") },
  };
}

test("executed actions keep their exact operands and sequence even when the settings have changed", () => {
  const key = (address: string) => new PublicKey(address);
  const account = configAccount(agent, [
    { __kind: "AddMember", newMember: { key: key(treasurer), permissions: { mask: 5 } } },
    { __kind: "RemoveMember", oldMember: key(director) },
    { __kind: "ChangeThreshold", newThreshold: 4 },
    { __kind: "SetTimeLock", newTimeLock: 90_061 },
    { __kind: "AddSpendingLimit", createKey: key(newKey), vaultIndex: 7, mint: PublicKey.default,
      amount: chainAmount("25000001"), period: generated.Period.Week, members: [key(controller), key(treasurer)], destinations: [key(director)] },
    { __kind: "RemoveSpendingLimit", spendingLimit: key(limit.address) },
    { __kind: "SetRentCollector", newRentCollector: key(controller) },
    { __kind: "SetRentCollector", newRentCollector: null },
  ]);
  const proposal = view("executed");
  const history = decodeConfigTransaction(account, snapshot, { proposal, assets });
  const changed = { ...snapshot, members: [], spendingLimits: [], threshold: 1, timeLockSec: 0, rentCollector: null };
  assert.deepEqual(decodeConfigTransaction(account, changed, { proposal }), history);
  assert.deepEqual(history.flags, []);
  assert.equal(history.creator, agent);
  const expected = [
    `${treasurer} with Initiate and Execute`, director, "4 approvals", "1 day 1 hour 1 minute 1 second",
    [
      "0.025000001 SOL per week (7 days) from vault 7",
      `Spenders · ${controller}, ${treasurer}`, `Recipients · ${director}`,
      `Limit account · ${spendingLimitPda(snapshot.multisig, newKey)}`, `Creation key · ${newKey}`,
    ].join("\n"),
    limit.address, controller, "No designated rent collector",
  ];
  assert.deepEqual(history.actions, history.configActions.map(({ op }, i) => ({
    kind: "config", op, before: "", after: expected[i],
  })));
  for (const action of history.actions) DecodedActionSchema.parse(action);
});

test("closed or stale proposals preserve raw mint amounts, all periods and destination scope", () => {
  const account = configAccount(agent, [
    generated.Period.OneTime, generated.Period.Day, generated.Period.Week, generated.Period.Month,
  ].map(period => ({
    __kind: "AddSpendingLimit", createKey: new PublicKey(newKey), vaultIndex: 2, mint: new PublicKey(usdc),
    amount: chainAmount("18446744073709551615"), period, members: [new PublicKey(treasurer)], destinations: [],
  })));
  for (const proposal of [view("rejected"), view("cancelled"), view("executed", true),
    view("draft", true), view("active", true), view("approved", true)]) {
    assert.equal(isConfigRecord(proposal), true);
    const { actions, flags } = decodeConfigTransaction(account, snapshot, { proposal, assets });
    assert.deepEqual(flags, []);
    assert.deepEqual(actions.map(action => action.kind === "config" && action.after.split("\n")[0]),
      ["once", "per day (24 hours)", "per week (7 days)", "every 30 days"].map(period =>
        `18446744073709551615 raw units of ${usdc} ${period} from vault 2`));
    for (const action of actions) assert.ok(action.kind === "config" && action.after.includes("Any recipient"));
  }
});

test("actionable proposals retain projections, sequential changes and agent danger flags", () => {
  const account = configAccount(agent, [
    { __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(limit.address) },
    { __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(limit.address) },
  ]);
  const current = decodeConfigTransaction(account, snapshot, { assets });
  assert.equal(current.flags[0]?.code, "AGENT_CONFIG_PROPOSAL");
  assert.equal(current.flags[0]?.severity, "danger");
  const [first, second] = current.actions;
  assert.ok(first?.kind === "config" && first.before.includes(limit.address));
  assert.ok(second?.kind === "config" && second.after.includes("action fails"));
  for (const proposal of [view("draft"), view("active"), view("approved")]) {
    assert.equal(isConfigRecord(proposal), false);
    assert.deepEqual(decodeConfigTransaction(account, snapshot, { proposal, assets }), current);
  }
  assert.equal(isConfigRecord({ ...view("executed"), kind: "vault" }), false);
});

test("history cannot be projected from a wrong account, creator, index or failed receipt", () => {
  const expected = view("executed");
  const account = configAccount(agent, [{ __kind: "ChangeThreshold", newThreshold: 1 }]);
  const changed: Partial<ProposalView>[] = [
    { kind: "vault" }, { creator: director }, { index: "8" }, { multisig: newKey },
    { read: { ...expected.read, match: false } },
    { pdas: { ...expected.pdas, transaction: newKey } }, { pdas: { ...expected.pdas, proposal: newKey } },
  ];
  for (const patch of changed) {
    assert.throws(() => decodeConfigTransaction(account, snapshot, { proposal: { ...expected, ...patch } }), /differs/);
  }
  assert.throws(() => decodeConfigTransaction({ ...account, owner: newKey }, snapshot, { proposal: expected }), /owner/);
});
