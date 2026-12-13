import assert from "node:assert/strict";
import { test } from "node:test";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@opensquadron/contracts";
import { associatedTokenAddress } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import type { AccountBalance, TokenAccountEvidence } from "../../data/api/index.ts";
import { MULTISIG, TREASURER, RECIPIENT } from "./check/constants.ts";
import { accountGroups, sourceNote } from "./index.ts";
import { holdingAmount, quickAmount, sendSelection, transferSources } from "./model.ts";
import { checkDraftSource } from "./transferDraft.ts";

const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const owner = vaultPda(MULTISIG, 1);
const address = associatedTokenAddress(owner, mint);
const original: TokenAccountEvidence = { address, associated: true, program: TOKEN_PROGRAM_ID, state: "initialized", slot: 12 };
function row(amount: string, changes: Partial<TokenAccountEvidence> = {}): AccountBalance {
  return { holder: "vault", vaultIndex: 1, owner, asset: { mint, decimals: 6 }, amount, tokenAccount: { ...original, ...changes } };
}
const source = row("4000000");
const separate = { ...row("8000000", { address: TREASURER, associated: false }), valueUsd: "99999" };

test("a split balance exposes the exact associated amount regardless of value, order or a second vault", () => {
  for (const balances of [[source, separate], [separate, source]]) {
    const result = transferSources([...balances, { ...row("55", { address: RECIPIENT }), vaultIndex: 0 }], 1);
    assert.ok(result.multiple.has(mint));
    assert.equal(result.rows.length, 1);
    const available = result.rows[0]!;
    assert.equal(available.balance, source);
    assert.equal(available.raw, "4000000");
    assert.equal(quickAmount("max", holdingAmount(available), available.asset), "4");
    const group = result.groups.get(mint)!;
    assert.equal(group.totalRaw, "12000000");
    assert.equal(sourceNote(group, "USDC"), "12 USDC total in these accounts. 4 USDC in the associated account. 8 USDC held separately.");
  }
});

test("separate funds, frozen and empty sources explain why the token cannot be sent", () => {
  for (const [balances, problem, text] of [
    [[separate], "separate", /8 USDC held separately.*Receive/],
    [[separate, row("0")], "empty", /8 USDC held separately.*Receive/],
    [[row("1", { state: "frozen" }), separate], "frozen", /0\.000001 USDC.*frozen/],
    [[row("1", { state: "unsupported" })], "unsupported", /doesn’t support/],
  ] as const) {
    const [group] = accountGroups(balances, 1);
    assert.equal(group?.problem, problem);
    assert.match(sourceNote(group!, "USDC"), text);
    assert.equal(transferSources(balances, 1).rows.length, 0);
  }
});

test("duplicate, crossed and incomplete projections never supply a source", () => {
  const { tokenAccount: _, ...without } = separate;
  for (const other of [
    source, { ...source, vaultIndex: 2 }, { ...separate, owner: TREASURER }, without,
    { ...separate, asset: { mint, decimals: 9 } }, row("1", { address: TREASURER }),
    row("1", { program: TOKEN_2022_PROGRAM_ID, address: TREASURER, associated: false }),
  ]) assert.equal(transferSources([other, source], 1).rows.length, 0);
  for (const changes of [{ address: "" }, { slot: -1 }, { program: TREASURER }]) {
    assert.equal(transferSources([row("1", changes)], 1).rows.length, 0);
  }
});

test("Token-2022 uses its own associated key and keeps integer precision above the safe number limit", () => {
  const program = TOKEN_2022_PROGRAM_ID;
  const key = associatedTokenAddress(owner, mint, program);
  const rows = [row("9007199254740993", { address: key, program }), row("1", { address: RECIPIENT, associated: false, program })];
  const [group] = accountGroups(rows);
  assert.notEqual(address, key);
  assert.equal(group?.available?.tokenAccount?.address, key);
  assert.equal(sourceNote(group!, "USDC"), "9007199254.740994 USDC total in these accounts. 9007199254.740993 USDC in the associated account. 0.000001 USDC held separately.");
});

test("a pinned link needs a specific vault, token, network and unique account", () => {
  const query = `?vault=1&mint=${mint}&source=${address}&network=mainnet-beta`;
  assert.deepEqual(sendSelection(query, "mainnet-beta"), { vaultIndex: 1, mint, source: address });
  assert.equal(sendSelection(query, "devnet"), null);
  for (const next of [query.replace("vault=1&", ""), query.replace(mint, "SOL"), query.replace(address, "bad"),
    query.replace("source=", "Source="), query.replace("&network=mainnet-beta", ""), query + "&source=" + address,
    query + "&network=devnet", query.replace("&source=" + address, "")]) assert.equal(sendSelection(next, "mainnet-beta"), null);
});

test("the associated source never expands an assistant draft to a split balance", () => {
  const terms = { mint, multisig: MULTISIG, vaultIndex: 1, to: RECIPIENT, amount: "2", memo: "" };
  const squad = { multisig: MULTISIG, vaults: [{ index: 1, address: owner }] };
  assert.ok("holding" in checkDraftSource(terms, squad, [source]));
  for (const balances of [[source, separate], [separate], [row("4000000", { state: "frozen" })]]) {
    assert.ok("problem" in checkDraftSource(terms, squad, balances));
  }
});
