import assert from "node:assert/strict";
import { test } from "node:test";
import type { ValuedBalance } from "@opensquadron/contracts";
import { draftPath } from "@opensquadron/contracts/agentic";
import { vaultPda } from "@opensquadron/squads";
import type { DraftRequest } from "@opensquadron/contracts/agentic";
import { checkDraftSource, checkTransferDraft, expiredDraft, hasDraftQuery } from "./transferDraft.ts";
import { MULTISIG, READ_AT, RECIPIENT, TREASURER } from "./check/constants.ts";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const terms = { multisig: MULTISIG, to: RECIPIENT, vaultIndex: 1, mint: USDC, amount: "25.000001", memo: "Café  payroll 🪴" };
const fragment = (request: DraftRequest, expiry = READ_AT + 60_000) =>
  "#" + draftPath(MULTISIG, request).split("#")[1] + "&expiresAt=" + expiry;
const link = (args = terms, expiry?: number) => fragment({ tool: "draft_transfer", args }, expiry);
const check = (hash: string, search = "") => checkTransferDraft(hash, search, MULTISIG, READ_AT);
const vault = vaultPda(MULTISIG, 1);
const snapshot = { multisig: MULTISIG, vaults: [{ index: 1, address: vault }] };
const balance: ValuedBalance = {
  holder: "vault", vaultIndex: 1, owner: vault, asset: { mint: USDC, decimals: 6 }, amount: "45000000",
};

test("exact SPL terms, optional memo and default native vault survive canonical handoff", () => {
  assert.deepEqual(check(link()), { terms, expiresAt: READ_AT + 60_000 });
  const args = { multisig: MULTISIG, to: RECIPIENT, mint: "SOL", amount: "0.000000001" };
  assert.deepEqual(check(fragment({ tool: "draft_transfer", args })), {
    terms: { ...args, memo: "", vaultIndex: 0 }, expiresAt: READ_AT + 60_000,
  });
  const exact = { ...terms, amount: "25.000000" };
  const result = check(link(exact));
  assert.ok("terms" in result);
  assert.equal(result.terms.amount, "25.000000");
});

test("expired, repeated, unsigned extra terms and wrong-target links are blocked", () => {
  assert.deepEqual(check(link(terms, READ_AT)), { problem: expiredDraft });
  for (const hash of [link() + "&d=again", link() + "&expiresAt=1000", link(terms, READ_AT + 300_001),
    link({ ...terms, multisig: TREASURER }), link({ ...terms, mint: "USDC" }), link({ ...terms, vaultIndex: 256 }),
    link({ ...terms, to: "11111111111111111111111111111111" }), link({ ...terms, to: MULTISIG }),
    fragment({ tool: "draft_swap", args: { multisig: MULTISIG, sellMint: USDC, buyMint: "SOL", sellAmount: "3" } }),
  ]) assert.ok("problem" in check(hash), hash);
  for (const query of ["?mint=SOL", "?vault=1", "?recipient=" + RECIPIENT, "?memo=", "?amount=1"]) {
    assert.ok("problem" in check(link(), query), query);
  }
  assert.equal(hasDraftQuery("?d=a&expiresAt=100"), true);
  assert.equal(hasDraftQuery("?vault=1&mint=SOL"), false);
});

test("memo conversion, invalid values and unit truncation cannot enter the editable form", () => {
  for (const memo of [" padded", "padded ", "x".repeat(65), "x\ny", "line\u2028break", "bad\ud800"]) {
    assert.ok("problem" in check(link({ ...terms, memo })));
  }
  for (const amount of ["+1", "-1", "1,5", "1e3", "0"]) assert.ok("problem" in check(link({ ...terms, amount })));
  for (const amount of ["0.0000001", "45.000001", "3.2000000"]) {
    assert.ok("problem" in checkDraftSource({ ...terms, amount }, snapshot, [balance]));
  }
});

test("matching snapshot and balance addresses must derive from the chosen squadron and vault number", () => {
  for (const address of [TREASURER, vaultPda(MULTISIG, 0), vaultPda(TREASURER, 1)]) {
    const wrong = { ...snapshot, vaults: [{ index: 1, address }] };
    const result = checkDraftSource(terms, wrong, [{ ...balance, owner: address }]);
    assert.ok("problem" in result);
    assert.match(result.problem, /Vault 1 does not match/);
  }
});

test("vault address, holder, token account count and exact mint all bind the preview", () => {
  assert.deepEqual(checkDraftSource(terms, snapshot, [balance]), {
    vault, holding: { asset: balance.asset, raw: balance.amount, balance },
  });
  for (const balances of [[], [balance, balance], [{ ...balance, vaultIndex: 0 }], [{ ...balance, owner: MULTISIG }]]) {
    assert.ok("problem" in checkDraftSource(terms, snapshot, balances));
  }
  for (const args of [{ ...terms, vaultIndex: 2 }, { ...terms, to: vault }, { ...terms, mint: "SOL" }]) {
    assert.ok("problem" in checkDraftSource(args, snapshot, [balance]));
  }
  const native = { ...balance, asset: { mint: "SOL", decimals: 9 }, amount: "1000000000" };
  assert.ok("problem" in checkDraftSource({ ...terms, mint: "SOL", amount: "1" }, snapshot, [{ ...native, asset: { mint: "SOL", decimals: 6 } }]));
  assert.ok("problem" in checkDraftSource({ ...terms, mint: "SOL", amount: "1" }, snapshot, [native]));
  assert.ok("holding" in checkDraftSource({ ...terms, mint: "SOL", amount: "0.99910912" }, snapshot, [native]));
});
