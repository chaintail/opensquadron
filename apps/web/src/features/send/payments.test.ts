import assert from "node:assert/strict";
import { test } from "node:test";
import type { Rpc } from "@opensquadron/contracts";
import { decodeStoredMessage } from "@opensquadron/decode";
import { associatedTokenAddress } from "@opensquadron/solana";
import { encodeVaultMessage, PACKET_DATA_SIZE, sha256Hex, vaultPda } from "@opensquadron/txcheck";
import { sum } from "@opensquadron/risk";
import { TREASURER as creator, RECIPIENT as first } from "./check/constants.ts";
import { createBank } from "./dev/bank.ts";
import {
  accountRent, carriedTransfer, carriedTransfers, planTransfer, plannedFor, prepareCreate, proposalDeposit, recheckForWallet, SendStop, simulatePlanned,
} from "./engine.ts";
import type { TransferInput } from "./engine.ts";
import { blank, chosen, evaluate } from "./payments.ts";
import { RECIPIENT_LIMIT, shownAmount } from "./model.ts";

const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const token = { mint, decimals: 6, symbol: "SOL" };
const sol = { mint: "SOL", decimals: 9 };
const second = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const more = [2, 3, 4, 5].map(index => ({ amount: String(index), recipient: vaultPda(creator, index) }));

function scenario() {
  const bank = createBank({
    createKey: "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f",
    threshold: 2, timeLock: 60, vaultIndex: 1, vaultLamports: 20_000_000_000n, rentCollector: null,
    members: [{ key: creator, mask: 7 }, { key: second, mask: 6 }],
    tokens: [{ mint, decimals: 6, raw: 12_230_000_000n }, { mint, decimals: 6, raw: 20n, owner: second }],
  });
  const input: TransferInput = {
    multisig: bank.multisig, vaultIndex: 1, creator, asset: token, recipient: first, amount: "100", memo: "Team · Q4",
    additional: [{ recipient: second, amount: "0.000001" }], reviewedVault: bank.vault, balanceRaw: "12230000000",
  };
  return { ...bank, input };
}

test("USDC checks the complete ordered transfer set including one new ATA and one existing ATA", async () => {
  const { rpc, input, vault } = scenario();
  const planned = await planTransfer(rpc, input);
  const simulation = await simulatePlanned(rpc, planned, creator);
  assert.equal(simulation.verdict, "confirmed");
  const source = associatedTokenAddress(vault, mint);
  assert.equal(simulation.diffs.find(d => d.account === source)?.after, "12129999999");
  assert.equal(accountRent(planned, simulation), "0.00203928");
  assert.equal(accountRent(planned, simulation, associatedTokenAddress(first, mint)), "0.00203928");
  assert.equal(accountRent(planned, simulation, associatedTokenAddress(second, mint)), null);
  const made = await prepareCreate(rpc, input, planned, true);
  assert.ok(made.ok);
  assert.equal(made.value.proposalRent, "0.0037");
  const { checked } = made.value;
  assert.deepEqual(checked.squads.map(ix => ix.name), ["vault_transaction_create", "proposal_create", "proposal_approve"]);
  const inner = encodeVaultMessage(checked.squads[0]!.innerMessage!);
  assert.equal(sha256Hex(inner), planned.payloadHash);
  const { actions } = decodeStoredMessage(inner, { encoding: "compact" });
  assert.deepEqual(actions.map(a => a.kind), ["token.account.create", "transfer", "transfer"]);
  const transfers = carriedTransfers(checked, input, planned);
  assert.deepEqual(transfers, [first, second].map((recipient, i) => ({
    kind: "transfer", asset: { mint, decimals: 6 }, from: source,
    to: associatedTokenAddress(recipient, mint), amount: i === 0 ? "100" : "0.000001",
  })));
  assert.equal(carriedTransfer(checked, input, planned), null);
  assert.equal(sum(transfers!.map(line => line.amount)), "100.000001");
  assert.equal(shownAmount("12129.999999", "USDC", 6), "12,129.999999\u00a0USDC");
  await recheckForWallet(rpc, input, planned, true, simulation, made.value);
});

test("the largest permitted list with four new accounts, 64 wide memo characters and approval fits one packet", async () => {
  const { rpc, input } = scenario();
  const request = { ...input, amount: "1", additional: more.slice(0, 3), memo: "界".repeat(64) };
  const planned = await planTransfer(rpc, request);
  const check = await simulatePlanned(rpc, planned, creator);
  assert.equal(check.verdict, "confirmed");
  assert.equal(accountRent(planned, check), "0.00815712");
  const made = await prepareCreate(rpc, request, planned, true);
  assert.ok(made.ok);
  assert.equal(made.value.checked.bytes.length, 1178);
  assert.ok(made.value.checked.bytes.length < PACKET_DATA_SIZE);
  assert.equal(carriedTransfers(made.value.checked, request, planned)?.length, RECIPIENT_LIMIT);
  for (const excess of [{ additional: more }, { memo: "界".repeat(65) }]) {
    await assert.rejects(planTransfer(rpc, { ...request, ...excess }), (e: unknown) => e instanceof SendStop && e.code === "tooLarge");
  }
});

test("SOL sums remain exact at a lamport, including use of the remaining spendable balance", async () => {
  const { vault, multisig } = scenario();
  const options = { held: "7", asset: sol, vault: "Vault 1", vaultAddress: vault, symbol: "SOL", scope: "guest", known: new Set<string>(), contacts: [], payer: creator, multisig };
  const entries = [chosen({ ...blank(1), amount: "0.000000001" }, first), chosen({ ...blank(2), amount: "2.001" }, second)];
  const initial = evaluate(entries, options);
  assert.equal(initial.total, "2.001000001");
  const available = initial.rows[1]!.remaining;
  assert.equal(available, "6.999109119");
  const max = evaluate([entries[0]!, { ...entries[1]!, amount: available }], options);
  assert.equal(max.total, "6.99910912");
  assert.equal(max.payments?.length, 2);
  assert.equal(evaluate([entries[0]!, { ...entries[1]!, amount: "6.99910912" }], options).payments, null);
});

test("later recipients cannot reuse the source, a token account, another payee, the mint or the multisig", async () => {
  const { rpc, input, vault } = scenario();
  for (const recipient of [first, vault, mint, input.multisig, first + " ", associatedTokenAddress(first, mint),
    associatedTokenAddress(second, mint), associatedTokenAddress(vault, mint), "invalid"]) {
    await assert.rejects(planTransfer(rpc, { ...input, additional: [{ recipient, amount: "1" }] }), SendStop);
  }
  for (const amount of ["0", "-2", "1,5", "3e1", "1.0000001", "12130.000001"]) {
    await assert.rejects(planTransfer(rpc, { ...input, additional: [{ recipient: second, amount }] }), SendStop);
  }
  await assert.rejects(planTransfer(rpc, { ...input, minContextSlot: 4_001 }), SendStop);
  await assert.rejects(planTransfer(rpc, { ...input, reviewedVault: vaultPda(input.multisig, 0) }), SendStop);
  await assert.rejects(planTransfer(rpc, { ...input, asset: { mint, decimals: 7 } }), SendStop);
  await assert.rejects(planTransfer(rpc, { ...input, asset: sol, amount: "10", balanceRaw: "20000000000",
    additional: [{ recipient: second, amount: "9.999109121" }] }), SendStop);
});

test("changing any field or order invalidates the review, even if the total or first instruction is identical", async () => {
  const { rpc, input, sent } = scenario();
  const planned = await planTransfer(rpc, input);
  const check = await simulatePlanned(rpc, planned, creator);
  const made = await prepareCreate(rpc, input, planned, false);
  assert.ok(made.ok);
  for (const over of [
    { additional: [] }, { additional: [{ amount: "0.000002", recipient: second }] },
    { additional: [{ amount: "0.000001", recipient: more[0]!.recipient }] },
    { amount: "0.000001", recipient: second, additional: [{ amount: "100", recipient: first }] },
    { amount: "99.000001", additional: [{ amount: "1", recipient: second }] }, { memo: "Changed" },
  ]) {
    const changed = { ...input, ...over };
    assert.equal(plannedFor(planned, changed), false);
    assert.equal((await prepareCreate(rpc, changed, planned, false)).ok, false);
    assert.equal(carriedTransfers(made.value.checked, changed, { ...planned, input: changed }), null);
    await assert.rejects(recheckForWallet(rpc, changed, planned, false, check, made.value), SendStop);
  }
  // The source caller can mutate its array in place. It cannot rewrite the reviewed copy.
  input.additional![0]!.recipient = more[0]!.recipient;
  assert.equal(planned.input.additional![0]!.recipient, second);
  assert.equal(plannedFor(planned, input), false);
  assert.equal(sent.length, 0);
});

test("tampering with a simulated instruction, a delivery, an owner or the checked second payment blocks handoff", async () => {
  const { rpc, input, read, sent } = scenario();
  const planned = await planTransfer(rpc, input);
  const check = await simulatePlanned(rpc, planned, creator);
  const made = await prepareCreate(rpc, input, planned, true);
  assert.ok(made.ok);
  const verify = (value = made.value) => recheckForWallet(rpc, input, planned, true, check, value);
  const forged = await planTransfer(rpc, { ...input, additional: [{ recipient: second, amount: "0.000003" }] });
  const built = await prepareCreate(rpc, forged.input, forged, true);
  assert.ok(built.ok);
  await assert.rejects(verify(built.value), SendStop);
  await assert.rejects(verify({ ...made.value, proposalRent: "0" }), SendStop);
  await assert.rejects(verify({ ...made.value, wireHash: forged.payloadHash }), SendStop);
  const fake = { ...planned, deliveries: [...planned.deliveries].reverse() };
  await assert.rejects(prepareCreate(rpc, input, fake, true), SendStop);
  await assert.rejects(prepareCreate(rpc, input, { ...planned, plan: forged.plan }, true), SendStop);
  const data = read(associatedTokenAddress(second, mint))!.data;
  data[32] = data[32]! ^ 1;
  await assert.rejects(verify(), SendStop);
  assert.equal(sent.length, 0);
});

test("the shared proposal rent check needs both fresh Squads accounts at the reviewed address", async () => {
  const { rpc, input, sent } = scenario();
  const plan = await planTransfer(rpc, input);
  const { read } = plan;
  const made = await prepareCreate(rpc, input, plan, false);
  assert.ok(made.ok);
  const { multisig } = input;
  const verify = (client: Rpc) => proposalDeposit(client, { multisig }, { read }, made.value.prepared);
  assert.equal(await verify(rpc), made.value.proposalRent);
  type Result = Awaited<ReturnType<Rpc["simulate"]>>;
  for (const change of [
    (result: Result) => { result.accounts!.reverse(); },
    (result: Result) => { result.accounts![1]!.owner = creator; },
    (result: Result) => { result.accounts![0]!.slot--; },
    (result: Result) => { result.accounts![1]!.executable = true; },
    (result: Result) => { result.accounts![1]!.lamports = "0"; },
    (result: Result) => { result.accounts!.pop(); },
  ]) {
    await assert.rejects(verify({ ...rpc, simulate: async (tx, options) => {
      const result = await rpc.simulate(tx, options);
      change(result);
      return result;
    } }), SendStop);
  }
  assert.equal(sent.length, 0);
});

test("missing or inconsistent funding for a later ATA or for proposal storage stops before signing", async () => {
  const { rpc, input, read, vault } = scenario();
  const request = { ...input, additional: [more[0]!] };
  const planned = await planTransfer(rpc, request);
  const destination = planned.deliveries[1]!.destination;
  function altered(change: (accounts: NonNullable<Awaited<ReturnType<Rpc["simulate"]>>["accounts"]>) => void): Rpc {
    return { ...rpc, simulate: async (wire, options) => {
      const result = await rpc.simulate(wire, options);
      if (result.accounts) change(result.accounts);
      return result;
    } };
  }
  for (const replacement of ["0", "2039279"]) {
    const fake = altered(accounts => {
      const entry = accounts.find(a => a?.address === destination);
      if (entry) entry.lamports = replacement;
    });
    assert.equal((await simulatePlanned(fake, planned, creator)).verdict, "contradicted");
  }
  const missing = altered(accounts => { if (accounts.length === 2) accounts[1] = null; });
  await assert.rejects(prepareCreate(missing, request, planned, false), /proposal rent/);
  read(vault)!.lamports = 4_078_560n;
  const tight = await planTransfer(rpc, request);
  const tooLittle = await simulatePlanned(rpc, tight, creator);
  assert.deepEqual([tooLittle.verdict, tooLittle.reason], ["unconfirmed", "insufficientFunds"]);
});
