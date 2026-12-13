import assert from "node:assert/strict";
import { test } from "node:test";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@opensquadron/contracts";
import { associatedTokenAddress } from "@opensquadron/solana";
import { decodeStoredMessage } from "@opensquadron/decode";
import { encodeVaultMessage, multisigPda, vaultPda } from "@opensquadron/txcheck";
import type { AccountBalance } from "../../data/api/index.ts";
import { VERIFIED_USDC_MINT as mint } from "../../data/live/tokens.ts";
import { makePaymentRequest } from "../../app/paymentRequest.ts";
import { ACCOUNT_CREATE_KEY, RECIPIENT as recipient, TREASURER } from "./check/constants.ts";
import { captureText, checkRequest, type RequestScope } from "./request.ts";
import { planTransfer, prepareCreate, simulatePlanned } from "./engine.ts";
import { createBank } from "./dev/bank.ts";

const multisig = multisigPda(ACCOUNT_CREATE_KEY);
const owner = vaultPda(multisig, 0);
const source = associatedTokenAddress(owner, mint);
const balance: AccountBalance = {
  owner, holder: "vault", vaultIndex: 0, asset: { mint, decimals: 6, symbol: "SOL" }, amount: "9007199254740993",
  tokenAccount: { address: source, program: TOKEN_PROGRAM_ID, associated: true, state: "initialized", slot: 4000 },
};
function target(row = balance): RequestScope {
  return {
    network: "mainnet-beta", multisig, vault: owner, vaultIndex: 0, source: row.tokenAccount?.address,
    holding: { asset: row.asset, balance: row, raw: row.amount }, payer: null,
    groups: new Map(), many: false, assistant: false, unavailable: false,
  };
}
const terms = { recipient, mint, amount: "9007199254.740993" };

test("address entry remains direct but every supplied term requires confirmation", () => {
  for (const input of [recipient, " solana:" + recipient, "SOLANA:" + recipient])
    assert.deepEqual(captureText(input), { kind: "address", value: recipient });
  for (const query of ["label=Shop", "amount=1", "message=Refund", "spl-token=" + mint])
    assert.equal(captureText("solana:" + recipient + "?" + query).kind, "request");
  for (const input of ["https://invalid", "solana:https%3A%2F%2Finvalid", "solana://" + recipient,
    ...["memo=hi", "reference=" + source, "amount=1&other=2", "amount=2&amount=1", "label=%0a",
      "amount=1e2", "message=a%EF%BF%BD", "spl-token="].map(query => "solana:" + recipient + "?" + query)])
    assert.equal(captureText(input).kind, "error");
});

test("Receive links round-trip exact raw amounts through the selected mint only", () => {
  const uri = makePaymentRequest({ ...terms, network: "mainnet-beta", decimals: 6 });
  assert.ok(uri.ok);
  const captured = captureText(uri.value);
  assert.equal(captured.kind, "request");
  assert.deepEqual(checkRequest(captured.terms, target()), { kind: "request", terms });
  assert.deepEqual(checkRequest({ recipient, mint }, target()), { kind: "request", terms: { recipient, mint } });
  for (const amount of ["9007199254.740994", "1.0000000", "0.0000001", "18446744073709.551616"])
    assert.equal(checkRequest({ ...terms, amount }, target()).kind, "error");
  for (const token of [recipient, source, "SOL"])
    assert.equal(checkRequest({ ...terms, mint: token }, target()).kind, "error");
  const sol = target({ holder: "vault", vaultIndex: 0, owner, asset: { mint: "SOL", decimals: 9 }, amount: "890881" });
  assert.equal(checkRequest({ recipient, mint: "SOL", amount: "0.000000001" }, sol).kind, "request");
  assert.equal(checkRequest({ recipient, mint: "SOL", amount: "0.000000002" }, sol).kind, "error");
  assert.equal(checkRequest({ recipient, mint: "SOL" }, { ...sol, payer: recipient }).kind, "error");
});

test("scope, verified mint decimals and canonical associated source are all required", () => {
  for (const patch of [
    { network: "devnet" }, { network: "unknown" }, { many: true }, { assistant: true }, { unavailable: true },
    { vaultIndex: 1 }, { multisig: TREASURER }, { vault: TREASURER }, { source: TREASURER }, { source: undefined },
    { holding: undefined }, { holding: { ...target().holding!, raw: "42" } },
  ]) assert.equal(checkRequest(terms, { ...target(), ...patch }).kind, "error");
  const { tokenAccount: token, ...noEvidence } = balance;
  for (const row of [noEvidence, { ...balance, owner: recipient }, { ...balance, vaultIndex: 255 },
    { ...balance, asset: { ...balance.asset, decimals: 9 } }, { ...balance, amount: "0" },
    ...[{ state: "frozen" as const }, { state: "unsupported" as const }, { address: recipient }, { slot: -1 },
      { associated: false }, { program: TOKEN_2022_PROGRAM_ID }].map(changes => ({ ...balance, tokenAccount: { ...token!, ...changes } }))])
    assert.equal(checkRequest(terms, target(row)).kind, "error");
  for (const address of [owner, multisig, source, mint])
    assert.equal(checkRequest({ ...terms, recipient: address }, target()).kind, "error");
});

test("the ordinary unsigned proposal encodes one exact checked credit, with no requester text or automatic approval", async () => {
  const bank = createBank({
    createKey: ACCOUNT_CREATE_KEY, vaultIndex: 0, threshold: 1, timeLock: 0, rentCollector: null,
    vaultLamports: 3_000_000_000n, members: [{ key: TREASURER, mask: 7 }],
    tokens: [{ mint, decimals: 6, raw: 4_000_000n }],
  });
  const raw = captureText(`solana:${recipient}?message=Unverified&spl-token=${mint}&amount=1.000001&label=Invoice`);
  assert.equal(raw.kind, "request");
  const checked = checkRequest(raw.terms, target({ ...balance, amount: "4000000" }));
  assert.equal(checked.kind, "request");
  const input = {
    multisig, vaultIndex: 0, creator: TREASURER, recipient: checked.terms.recipient, amount: checked.terms.amount!,
    asset: { mint, decimals: 6 }, balanceRaw: "4000000", reviewedSource: { address: source, program: TOKEN_PROGRAM_ID },
    reviewedVault: owner, memo: "My own proposal memo",
  };
  const planned = await planTransfer(bank.rpc, input);
  assert.equal((await simulatePlanned(bank.rpc, planned, TREASURER)).verdict, "confirmed");
  const made = await prepareCreate(bank.rpc, input, planned, false);
  assert.ok(made.ok);
  const instructions = made.value.checked.squads;
  assert.deepEqual(instructions.map(ix => ix.name), ["vault_transaction_create", "proposal_create"]);
  const inner = encodeVaultMessage(instructions[0]!.innerMessage!);
  const { actions } = decodeStoredMessage(inner, { encoding: "compact" });
  assert.deepEqual(actions.map(action => action.kind), ["token.account.create", "transfer"]);
  assert.deepEqual(actions[1], {
    kind: "transfer", asset: { mint, decimals: 6 }, from: source, to: associatedTokenAddress(recipient, mint), amount: "1.000001",
  });
  assert.equal(planned.plan.memo, input.memo);
  assert.doesNotMatch(JSON.stringify(planned.plan), /Invoice|Unverified/);
});
