import assert from "node:assert/strict";
import { test } from "node:test";
import type { DecodedAction, RiskFlag } from "@opensquadron/contracts";
import type { SigningRead } from "./engine.ts";
import { cancelOutcome, cancellationReceipt, rejectionReceipt, resultWord, ACTION_SLUG, actionFromSlug, amountOf, approveRunsNow, blockFor, BLOCKED_WORDING, CLOSED, mainAction, needsAck, pendingPersistBlock, sameShown, sheetPlacard, signingInOtherTabBlock, summaryOf, unknownInstructionBlock } from "./model.ts";
import { describe } from "@opensquadron/decode";
import { SHEET_ACTIONS as SHEET_ACTIONS_FOR_TEST } from "./engine.ts";

const TREASURER = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const DIRECTOR = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const AGENT = "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw";
const T0 = 1_796_385_600_000;

function readOf(over: Partial<SigningRead> = {}): SigningRead {
  return {
    kind: "read",
    endpoints: ["https://a.invalid", "https://b.invalid"],
    slot: 1,
    multisig: "M",
    index: "6",
    txKind: "vault",
    status: "active",
    stale: false,
    statusAt: T0,
    executableAt: undefined,
    threshold: 2,
    timeLockSec: 600,
    rejectCutoff: 2,
    members: [TREASURER, CONTROLLER, DIRECTOR, AGENT],
    voters: [TREASURER, CONTROLLER, DIRECTOR],
    executors: [TREASURER, CONTROLLER, DIRECTOR],
    approved: [TREASURER],
    rejected: [],
    cancelled: [],
    vaultIndex: 0,
    vault: "V",
    actions: [{ kind: "memo", detail: "Operations" }],
    flags: [],
    payload: new Uint8Array([1, 2, 3]),
    transactionAccount: new Uint8Array([4, 5]),
    chainNow: T0,
    readAt: T0,
    ...over,
  } as SigningRead;
}

test("approve and reject are open to a voter who has not voted, closed to the agent", () => {
  assert.equal(blockFor("approve", readOf(), CONTROLLER, T0), null);
  assert.equal(blockFor("reject", readOf(), CONTROLLER, T0), null);
  assert.deepEqual(blockFor("approve", readOf(), AGENT, T0), { kind: "closed", text: CLOSED.notVoter });
  assert.equal(blockFor("approve", readOf(), TREASURER, T0)?.kind, "closed");
});

test("execute is offered only after the time lock, counted on the chain's clock", () => {
  const approved = readOf({ status: "approved", approved: [TREASURER, CONTROLLER], statusAt: T0 });
  const before = blockFor("execute", approved, CONTROLLER, T0 + 599_000);
  assert.deepEqual(before, { kind: "locked", releaseAt: T0 + 600_000 });
  assert.equal(blockFor("execute", approved, CONTROLLER, T0 + 600_000), null);
  // A device clock ahead of the chain does not unlock it early.
  const ahead = readOf({ status: "approved", approved: [TREASURER, CONTROLLER], statusAt: T0, chainNow: T0, readAt: T0 + 300_000 });
  assert.equal(blockFor("execute", ahead, CONTROLLER, T0 + 600_000)?.kind, "locked");
  assert.equal(blockFor("execute", readOf(), CONTROLLER, T0 + 900_000)?.kind, "closed");
});

test("approve and execute is offered only for time lock 0 and the last approval", () => {
  assert.equal(approveRunsNow(readOf(), CONTROLLER), false);
  assert.deepEqual(blockFor("approveAndExecute", readOf(), CONTROLLER, T0), { kind: "closed", text: CLOSED.needsLock0 });
  const zero = readOf({ timeLockSec: 0 });
  assert.equal(approveRunsNow(zero, CONTROLLER), true);
  assert.equal(blockFor("approveAndExecute", zero, CONTROLLER, T0), null);
  const first = readOf({ timeLockSec: 0, approved: [] });
  assert.equal(approveRunsNow(first, CONTROLLER), false);
  assert.deepEqual(blockFor("approveAndExecute", first, CONTROLLER, T0), { kind: "closed", text: CLOSED.notLast });
});

test("cancel needs an approved proposal and a voter", () => {
  assert.equal(blockFor("cancel", readOf(), CONTROLLER, T0)?.kind, "closed");
  assert.equal(blockFor("cancel", readOf({ status: "approved" }), CONTROLLER, T0), null);
  assert.equal(blockFor("cancel", readOf({ status: "approved" }), AGENT, T0)?.kind, "closed");
});

test("ended proposals offer nothing", () => {
  for (const status of ["executed", "rejected", "cancelled"] as const) {
    for (const action of SHEET_ACTIONS_FOR_TEST) assert.equal(blockFor(action, readOf({ status }), CONTROLLER, T0)?.kind, "closed");
  }
});

test("a danger flag asks for the acknowledgement on approve, not on reject or cancel", () => {
  const flags: RiskFlag[] = [{ code: "VAULT_TAKEOVER", severity: "danger", enforcement: "advisory", evidence: {} }];
  assert.equal(needsAck("approve", readOf({ flags })), true);
  assert.equal(needsAck("execute", readOf({ flags })), true);
  assert.equal(needsAck("reject", readOf({ flags })), false);
  assert.equal(needsAck("cancel", readOf({ flags })), false);
  assert.equal(needsAck("approve", readOf()), false);
  assert.equal(needsAck("approve", readOf(), { flags: [], simulation: { verdict: "contradicted" } as never }), true);
});

test("amounts are numerals with their unit on one line", () => {
  const close = { kind: "perp.close", venue: "jupiter", market: "SOL-PERP", side: "short", sizeUsd: "241.85" } as unknown as DecodedAction;
  assert.equal(amountOf([close]), "$241.85 short");
  assert.equal(amountOf([]), null);
});

test("each action has a route slug that reads back", () => {
  for (const [action, slug] of Object.entries(ACTION_SLUG)) assert.equal(actionFromSlug(slug), action);
  assert.equal(actionFromSlug("approve-and-execute"), "approveAndExecute");
  assert.equal(actionFromSlug("sweep"), null);
});

test("the summary counts every action after the main one; a System account create is never set-up (QA-03a BLOCKER-4a)", () => {
  const sol = { mint: "SOL", symbol: "SOL", decimals: 9 } as const;
  const small = { kind: "transfer", asset: sol, from: "V", to: TREASURER, amount: "0.001" } as DecodedAction;
  const drain = { kind: "transfer", asset: sol, from: "V", to: AGENT, amount: "500" } as DecodedAction;
  const create = { kind: "account.create", detail: "Create account, 500 SOL rent" } as unknown as DecodedAction;
  assert.equal(summaryOf([small, drain]), "Send to 2 addresses");
  assert.equal(amountOf([small, drain]), "500.0010 SOL");
  assert.equal(summaryOf([small, small]), "2 transfers to 1 account");
  assert.equal(summaryOf([small, create]), "1 transfer and 1 other action");
  assert.equal(amountOf([small, create]), null);
  assert.equal(amountOf([create, drain]), null);
  assert.equal(mainAction([create, small]), create);
  assert.match(summaryOf([create, small]), /, and 1 more action$/);
  assert.doesNotMatch(summaryOf([small]), /more/);
});

test("amounts are exact and always name the token (QA-03a HIGH-4b)", () => {
  const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const spl = { kind: "transfer", asset: { mint: usdc, decimals: 6 }, from: "V", to: TREASURER, amount: "100.009999" } as DecodedAction;
  assert.equal(amountOf([spl]), "100.009999 USDC");
  const sol = { kind: "transfer", asset: { mint: "SOL", symbol: "SOL", decimals: 9 }, from: "V", to: TREASURER, amount: "1.00009" } as DecodedAction;
  assert.equal(amountOf([sol]), "1.00009 SOL");
  assert.equal(amountOf([spl, sol]), null);
  assert.equal(amountOf([sol, spl]), null);
  assert.equal(amountOf([spl, spl]), "200.019998 USDC");
  assert.equal(amountOf([{ ...sol, amount: "2" } as DecodedAction]), "2.0000 SOL");
});

test("a fresh read shows the same thing only with the same bytes, actions, flags and state (QA-03a HIGH-3)", () => {
  const shown = (over: Partial<SigningRead>) => readOf({ transactionAccount: new Uint8Array([9, 9]), ...over });
  const a = shown({ actions: [{ kind: "config", op: "setTimeLock", before: "no wait", after: "1 minute" } as DecodedAction] });
  assert.equal(sameShown("reject", a, { ...a, rejectCutoff: 3 }), false);
  assert.equal(sameShown("approveAndExecute", a, { ...a, approved: [] }), false);
  assert.equal(sameShown("approve", a, { ...a, rejected: [DIRECTOR] }), true);
  assert.equal(sameShown("approve", { ...a, approved: [DIRECTOR] }, { ...a, approved: [TREASURER] }), false);
  assert.equal(sameShown("approve", a, shown({ actions: a.actions })), true);
  assert.equal(sameShown("approve", a, shown({ actions: [{ kind: "config", op: "setTimeLock", before: "1 hour", after: "1 minute" } as DecodedAction] })), false);
  assert.equal(sameShown("approve", a, shown({ actions: a.actions, flags: [{ code: "AGENT_CONFIG_PROPOSAL", severity: "danger", enforcement: "advisory", evidence: {} }] })), false);
  assert.equal(sameShown("approve", a, shown({ actions: a.actions, payload: new Uint8Array([1, 2, 4]) })), false);
  assert.equal(sameShown("approve", a, shown({ actions: a.actions, status: "approved" })), false);
});

test("unknown instructions hard-block approve, approveAndExecute and execute with no ack path, while reject and cancel stay open (AND-01)", () => {
  const unknownAction: DecodedAction = {
    kind: "unknown",
    programId: "11111111111111111111111111111111",
    accounts: [{ pubkey: "V", isSigner: true, isWritable: true }],
    dataHex: "07000000",
  };
  const unknownFlag: RiskFlag = { code: "UNKNOWN_PROGRAM", severity: "danger", enforcement: "advisory", evidence: { programId: "11111111111111111111111111111111" } };
  const takeoverFlag: RiskFlag = { code: "VAULT_TAKEOVER", severity: "danger", enforcement: "advisory", evidence: {} };

  const activeUnknown = readOf({ actions: [unknownAction], flags: [unknownFlag] });
  const approveBlock = blockFor("approve", activeUnknown, CONTROLLER, T0);
  assert.equal(approveBlock?.kind, "unknown");
  if (approveBlock?.kind === "unknown") {
    assert.equal(approveBlock.title, "Unknown instruction. Cannot approve or execute.");
    assert.ok(approveBlock.detail.length > 0);
    assert.doesNotMatch(`${approveBlock.title} ${approveBlock.detail}`, /[·•→←]/);
  }
  const activeZeroLock = readOf({ timeLockSec: 0, actions: [unknownAction], flags: [unknownFlag] });
  assert.equal(blockFor("approveAndExecute", activeZeroLock, CONTROLLER, T0)?.kind, "unknown");
  const approvedUnknown = readOf({ status: "approved", approved: [TREASURER, CONTROLLER], statusAt: T0, actions: [unknownAction], flags: [unknownFlag] });
  assert.equal(blockFor("execute", approvedUnknown, CONTROLLER, T0 + 600_000)?.kind, "unknown");
  assert.equal(blockFor("execute", approvedUnknown, CONTROLLER, T0)?.kind, "unknown");

  // Unknown action alone (without flag) and UNKNOWN_PROGRAM flag alone (without action) both hard-block.
  assert.equal(blockFor("approve", readOf({ actions: [unknownAction], flags: [] }), CONTROLLER, T0)?.kind, "unknown");
  assert.equal(blockFor("approve", readOf({ actions: [], flags: [unknownFlag] }), CONTROLLER, T0)?.kind, "unknown");

  // Reject and cancel remain open as defensive actions.
  assert.equal(blockFor("reject", activeUnknown, CONTROLLER, T0), null);
  assert.equal(blockFor("cancel", approvedUnknown, CONTROLLER, T0), null);

  // No acknowledgement checkbox path for unknown instructions, even alongside other danger flags.
  assert.equal(needsAck("approve", activeUnknown), false);
  assert.equal(needsAck("execute", approvedUnknown), false);
  assert.equal(needsAck("approve", readOf({ actions: [unknownAction], flags: [takeoverFlag, unknownFlag] }), { flags: [], simulation: { verdict: "contradicted" } as never }), false);
});

test("pendingPersist and signingInOtherTab blocks carry clear wording (FIX-WEBSIGN3)", () => {
  const pre = pendingPersistBlock({ hasSignedTx: false });
  assert.equal(pre.kind, "pendingPersist");
  assert.equal(pre.hasSignedTx, false);
  assert.doesNotMatch(`${pre.title} ${pre.detail}`, /[·•→←]/);

  const post = pendingPersistBlock({ hasSignedTx: true, signature: "2".repeat(88) });
  assert.equal(post.kind, "pendingPersist");
  assert.equal(post.hasSignedTx, true);
  assert.equal(post.signature, "2".repeat(88));
  assert.doesNotMatch(`${post.title} ${post.detail}`, /[·•→←]/);

  const otherTab = signingInOtherTabBlock();
  assert.equal(otherTab.kind, "signingInOtherTab");
  assert.equal(otherTab.title, "Signing in another tab");
  assert.doesNotMatch(`${otherTab.title} ${otherTab.detail}`, /[·•→←]/);
});

test("a sheet the unknown-instruction block stopped names the block and drops the advice to approve", () => {
  const block = unknownInstructionBlock();
  assert.equal(block.title, "Unknown instruction. Cannot approve or execute.");
  assert.equal(sheetPlacard("approve", block), "Cannot approve");
  assert.equal(sheetPlacard("execute", block), "Cannot execute");
  assert.equal(sheetPlacard("approveAndExecute", block), "Cannot approve or execute");
  assert.equal(sheetPlacard("reject", block), "Reject");
  assert.equal(sheetPlacard("cancel", block), "Vote to cancel");
  assert.equal(sheetPlacard("approve"), "Approve");
  assert.equal(sheetPlacard("approve", { kind: "endpoints" }), "Approve");
  const unknown = { kind: "unknown", programId: "11111111111111111111111111111111", accounts: [], dataHex: "00" } as unknown as DecodedAction;
  const open = describe(unknown).lines;
  const stopped = describe(unknown, BLOCKED_WORDING).lines;
  assert.ok(open.includes("Do not approve unless you know what it does."));
  assert.ok(!stopped.some((l) => /approve/i.test(l)));
  assert.equal(stopped.length, open.length - 1);
});

test("review uses retained current members and never treats a partial vote as cancellation", () => {
  const read = readOf({ status: "approved", cancelled: ["removed"] });
  assert.match(cancelOutcome(read, CONTROLLER), /1 of 2 votes to cancel/);
  assert.match(cancelOutcome({ ...read, cancelled: [AGENT] }, CONTROLLER), /Cancels the proposal/);
  assert.equal(resultWord("cancel", read), "Voted to cancel");
  assert.equal(resultWord("cancel", readOf({ status: "cancelled" })), "Cancelled");
  assert.equal(resultWord("cancel"), "Voted to cancel");
  assert.equal(resultWord("reject", readOf({ rejected: [CONTROLLER] })), "Voted to reject");
  assert.equal(resultWord("reject", readOf({ status: "rejected" })), "Rejected");
  assert.match(cancellationReceipt({ ...read, cancelled: [CONTROLLER] }), /1 of 2 votes to cancel/);
  assert.match(cancellationReceipt({ ...read, status: "executed" }), /executed before/);
  assert.match(cancellationReceipt(), /status unavailable/);
  assert.match(rejectionReceipt(), /status unavailable/);
  assert.match(rejectionReceipt(readOf({ rejected: [CONTROLLER] })), /1 of 2 votes to reject/);
  assert.match(rejectionReceipt(readOf({ status: "rejected" })), /threshold was reached/);
  assert.match(rejectionReceipt(readOf({ status: "approved" })), /was approved/);
  assert.match(rejectionReceipt(readOf({ stale: true })), /Voting closed/);
});

test("cancel review is invalidated by a different member, ballot, threshold or schedule", () => {
  const a = readOf({ status: "approved", cancelled: [TREASURER] });
  assert.ok(sameShown("cancel", a, { ...a, slot: a.slot + 1 }));
  for (const changes of [{ members: [TREASURER, CONTROLLER] }, { cancelled: [DIRECTOR] },
    { statusAt: a.statusAt - 1000 }, { timeLockSec: 0 }, { threshold: 1 }, { slot: 0 }]) {
    assert.equal(sameShown("cancel", a, { ...a, ...changes }), false);
  }
});

test("stale approval can be cancelled until execution. Duplicate cancel votes stay closed", () => {
  const stale = readOf({ stale: true, status: "approved", approved: [CONTROLLER, DIRECTOR] });
  const config: SigningRead = { ...stale, txKind: "config" };
  assert.equal(blockFor("cancel", config, CONTROLLER, T0), null);
  assert.equal(blockFor("execute", config, CONTROLLER, T0 + 600_000)?.kind, "closed");
  assert.equal(blockFor("cancel", stale, CONTROLLER, T0 + 600_000), null);
  assert.equal(blockFor("execute", stale, CONTROLLER, T0 + 600_000), null);
  assert.equal(blockFor("cancel", { ...stale, cancelled: [CONTROLLER] }, CONTROLLER, T0)?.kind, "closed");
});

test("no decoded instruction and unverified symbols cannot produce a trusted approval", () => {
  assert.equal(blockFor("approve", readOf({ actions: [] }), CONTROLLER, T0)?.kind, "unknown");
  assert.equal(blockFor("reject", readOf({ actions: [] }), CONTROLLER, T0), null);
  const transfer: DecodedAction = { kind: "transfer", asset: { mint: AGENT, decimals: 6, symbol: "FORGED" }, amount: "12.001", from: TREASURER, to: DIRECTOR };
  assert.doesNotMatch(amountOf([transfer])!, /FORGED/);
  assert.doesNotMatch(summaryOf([transfer]), /FORGED/);
});
