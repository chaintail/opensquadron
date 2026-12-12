import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureData, FIXTURE_OBSERVED_AT } from "../../data/fixture/index.ts";
import { describe } from "@opensquadron/decode";
import { encodeVaultMessage } from "@opensquadron/txcheck";
import { context, LIVE_INDEX, LIVE_MULTISIG, testSource } from "../../data/live/testsupport/source.ts";
import { stripAmount, amountLine, actionLines, dockState, hasUnknownInstruction, inTab, isFlagged, kindWord, proposalDescription, needsYou, rawInstructions, simView, stripAge, stripState, TABS } from "./model.ts";
import type { Tab, Viewer } from "./model.ts";

const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const NOW = FIXTURE_OBSERVED_AT + 4000;
const me: Viewer = { key: CONTROLLER, canSign: true };
const watch: Viewer = { key: CONTROLLER, canSign: false };

function setup() {
  const data = createFixtureData();
  const at = (i: string) => {
    const p = data.proposals.find((x) => x.index === i);
    assert.ok(p, `proposal ${i}`);
    return p;
  };
  return { data, snap: data.snapshot, at };
}

test("tabs for the Controller key match the screen spec", () => {
  const { data, snap } = setup();
  const of = (t: Tab) => data.proposals.filter((p) => inTab(t, p, snap, me, NOW)).map((p) => p.index).sort();
  assert.deepEqual(of("needs"), ["6", "7"]);
  assert.deepEqual(of("active"), ["5", "6", "7", "8"]);
  assert.deepEqual(of("history"), ["1", "2", "3", "4"]);
  assert.equal(TABS.length, 3);
});

test("a watched key needs nothing and gets the watch dock", () => {
  const { data, snap, at } = setup();
  assert.equal(data.proposals.filter((p) => needsYou(p, snap, watch, NOW)).length, 0);
  assert.deepEqual(dockState(at("6"), snap, watch, NOW), { kind: "watch" });
});

test("flags, strip edges and simulation verdicts", () => {
  const { at } = setup();
  assert.equal(isFlagged(at("7")), true);
  assert.equal(isFlagged(at("6")), false);
  assert.equal(stripState(at("7"), true, NOW), "flagged");
  assert.equal(stripState(at("6"), true, NOW), "you");
  assert.equal(stripState(at("5"), false, NOW), "waiting");
  assert.equal(stripState(at("3"), false, NOW), "rejected");
  assert.equal(stripState(at("4"), false, NOW), "executed");
  assert.equal(simView(at("7")).verdict, "stop");
  assert.equal(simView(at("5")).verdict, "pass");
  assert.equal(kindWord(at("5")), "Swap");
});

test("dock follows status, vote and time lock", () => {
  const { snap, at } = setup();
  assert.equal(hasUnknownInstruction(at("7")), true);
  assert.deepEqual(dockState(at("7"), snap, me, NOW), { kind: "unknown", canReject: true, canCancel: false });
  // A flagged proposal without unknown instructions keeps the acknowledge-and-approve vote dock.
  const knownFlagged = structuredClone(at("7"));
  knownFlagged.actions = knownFlagged.actions.filter((a) => a.kind !== "unknown");
  knownFlagged.flags = knownFlagged.flags.filter((f) => f.code !== "UNKNOWN_PROGRAM");
  assert.equal(hasUnknownInstruction(knownFlagged), false);
  assert.deepEqual(dockState(knownFlagged, snap, me, NOW), { kind: "vote", flagged: true, approveExecute: false });
  // An approved proposal carrying an unknown instruction blocks execute and offers only cancel.
  const approvedUnknown = structuredClone(at("5"));
  approvedUnknown.executableAt = NOW - 1000;
  approvedUnknown.executeCheck = { scope: "execute", verdict: "confirmed", unitsConsumed: 1000, diffs: [] };
  approvedUnknown.flags = [...approvedUnknown.flags, { code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: {} }];
  assert.deepEqual(dockState(approvedUnknown, snap, me, NOW), { kind: "unknown", canReject: false, canCancel: true });
  assert.deepEqual(dockState(at("6"), snap, me, NOW), { kind: "vote", flagged: false, approveExecute: false });
  assert.deepEqual(dockState(at("6"), snap, { key: TREASURER, canSign: true }, NOW), { kind: "waiting", more: 1 });
  assert.equal(dockState(at("5"), snap, me, NOW).kind, "locked");
  assert.equal(dockState(at("4"), snap, me, NOW).kind, "settlement");
  assert.equal(dockState(at("3"), snap, me, NOW).kind, "rejected");
  assert.equal(dockState(at("2"), snap, me, NOW).kind, "cancelled");
  assert.equal(dockState(at("1"), snap, me, NOW).kind, "none");
  const six = at("6");
  six.read = { ...six.read, match: false };
  assert.deepEqual(dockState(six, snap, me, NOW), { kind: "mismatch" });
});

test("ages read as now, minutes, then a date", () => {
  assert.equal(stripAge(NOW - 5_000, NOW), "now");
  assert.equal(stripAge(NOW - 20 * 60_000, NOW), "20\u00a0min", "number and unit stay on one line");
  assert.match(stripAge(NOW - 3 * 86_400_000, NOW), /^\d{1,2}\s[A-Z][a-z]{2}$/);
});

test("Raw shows the stored message the read path carries, lookup-table accounts by table and entry (QA-03a MEDIUM-1)", async () => {
  const source = testSource();
  const live = await source.provider.read("useProposal", { multisig: LIVE_MULTISIG, index: LIVE_INDEX }, context());
  const fromRead = rawInstructions(live.innerMessageB64);
  assert.ok(fromRead, "the live stored message decodes");
  assert.equal(fromRead.length, live.actions.length);

  const vault = "AnU2hKQpXUxTmkUWVSPv88ugWrNfdhTSC5nGKhegWoB4";
  const system = "11111111111111111111111111111111";
  const table = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
  const bytes = encodeVaultMessage({
    numSigners: 1, numWritableSigners: 1, numWritableNonSigners: 0,
    accountKeys: [vault, system],
    instructions: [{ programIdIndex: 1, accountIndexes: [0, 2, 3], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }],
    addressTableLookups: [{ accountKey: table, writableIndexes: [4], readonlyIndexes: [7] }],
  });
  const raw = rawInstructions(Buffer.from(bytes).toString("base64"));
  assert.deepEqual(raw, [{
    programId: { pubkey: system, isSigner: false, isWritable: false },
    keys: [
      { pubkey: vault, isSigner: true, isWritable: true },
      { table, entry: 4, isSigner: false, isWritable: true },
      { table, entry: 7, isSigner: false, isWritable: false },
    ],
    dataHex: "020000000100000000000000",
  }]);
  assert.equal(rawInstructions("AAAA"), null);
});

test("the instruction list on a proposal the unknown-instruction block stops says what the block says", () => {
  const { snap, at } = setup();
  const p = at("7");
  assert.equal(dockState(p, snap, me, NOW).kind, "unknown");
  const unknown = p.actions.find((a) => a.kind === "unknown");
  assert.ok(unknown, "proposal 7 holds an unknown instruction");
  const shown = actionLines(p, unknown);
  assert.ok(!shown.includes("Do not approve unless you know what it does."));
  assert.ok(shown.includes("Cannot approve or execute."));
  assert.equal(shown.length, describe(unknown).lines.length);
  // Every other line is the wording table's, in order.
  assert.deepEqual(shown.filter((l) => l !== "Cannot approve or execute."), describe(unknown).lines.filter((l) => !/\bapprove\b/i.test(l)));
  // Decoded actions keep their wording as is.
  for (const q of [at("5"), at("6")]) for (const a of q.actions) assert.deepEqual(actionLines(q, a), proposalDescription(a).lines);
});

test("leveraged notional and actual collateral have separate labels, using the canonical collateral symbol", () => {
  const p = createFixtureData().proposals.find(p => p.index === "6")!;
  const action = p.actions.find(a => a.kind === "perp.open" || a.kind === "perp.close");
  assert.ok(action?.kind === "perp.open" || action?.kind === "perp.close");
  const asset = { mint: "SOL", decimals: 9, symbol: "USDC" };
  p.actions = [{ ...action, sizeUsd: "125", collateral: { amount: "0.1", asset } }];
  assert.match(stripAmount(p)!, /\$125\.00 notional · 0\.10*\sSOL collateral/);
  assert.match(amountLine(p, "130")!, /\$125\.00 notional, 0\.10*\sSOL collateral/);
  const independent = { ...action, sizeUsd: "250" };
  delete independent.collateral;
  p.actions = [independent];
  assert.equal(stripAmount(p), "$250.00 notional");
});
