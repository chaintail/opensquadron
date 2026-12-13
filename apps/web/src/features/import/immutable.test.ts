import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ExtensionType } from "@solana/spl-token";
import { TOKEN_PROGRAM } from "@opensquadron/solana";
import { createBank } from "../send/dev/bank.ts";
import { TREASURER as creator } from "../send/check/constants.ts";
import vector from "./check/site-payments.json" with { type: "json" };
import { packedPayment, tokenData, units } from "./check/packed.ts";
import type { PackedOptions, PackedPayment } from "./check/packed.ts";
import { attachTokens } from "./check/tokenBank.ts";
import { analyse, carriedActions, planImport, prepareImport, recheckImport, simulateImport } from "./plan.ts";

function local(options: PackedOptions = {}) {
  const bank = createBank({
    createKey: vector.createKey, threshold: 1, timeLock: 60, members: [{ key: creator, mask: 7 }], rentCollector: null,
    vaultIndex: vector.vaultIndex, vaultLamports: 7_000_000_000n, tokens: [],
  });
  const { rpc, multisig, vault } = bank;
  const f = packedPayment(vault, options);
  const state = attachTokens(rpc, f);
  const input = { multisig, vaultIndex: vector.vaultIndex, creator, reviewedVault: vault };
  const analysis = analyse(f.message, multisig, input.vaultIndex);
  assert.equal(analysis.restriction, null);
  const plan = () => planImport(rpc, input, analysis);
  return { f, state, bank, rpc, input, plan };
}

for (const [name, options] of [
  ["existing ImmutableOwner accounts", {}], ["missing recipient ATA", { create: true, version: "legacy" }],
  ["base arbitrary recipient", { arbitraryRecipient: true, baseRecipient: true }],
  ["base source and fixed recipient", { baseSource: true }], ["both base layouts", { baseSource: true, baseRecipient: true }],
] as const) test("Token-2022 verifies exact checked transfers for " + name, async () => {
  const { f, bank, state, rpc, input, plan } = local(options);
  const planned = await plan();
  const creating = !f.rows.has(f.target);
  assert.deepEqual(planned.recipients, [{ account: f.target, owner: f.owner, createsAccount: creating, token2022: {
    authority: f.vault, sourceImmutable: f.rows.get(f.source)!.data.length === 170,
    destinationImmutable: creating || f.rows.get(f.target)!.data.length === 170,
  } }]);
  const checked = await simulateImport(rpc, planned, creator);
  assert.equal(checked.verdict, "confirmed");
  assert.equal(checked.diffs.find(d => d.account === f.source)!.after, "11");
  assert.equal(checked.diffs.find(d => d.account === f.target && d.asset.mint === f.mint)!.after,
    (units + (creating ? 0n : 103n)).toString());
  if (creating) assert.equal(checked.diffs.find(d => d.account === f.target && d.asset.mint === "SOL")!.after, "2074080");
  const result = await prepareImport(rpc, input, planned, false);
  assert.ok(result.ok);
  const payment = carriedActions(result.value, planned)!.actions.at(-1)!;
  assert.equal(payment.kind, "transfer");
  if (payment.kind === "transfer") assert.equal(payment.amount, "9007199254.740993");
  await recheckImport(rpc, input, planned, false, checked, result.value);
  assert.ok(state.reads >= 4 && state.simulated >= 2);
  assert.equal(bank.sent.length, 0);
});

for (const [name, change] of [
  ["type byte", d => { d[165] = 1; }], ["unknown extension", d => { d[166] = 99; }],
  ["high type byte", d => { d[167] = 1; }], ["length", d => { d[168] = 1; }], ["high length", d => { d[169] = 1; }],
  ["fee", d => { d[166] = ExtensionType.TransferFeeAmount; }], ["hook", d => { d[166] = ExtensionType.TransferHookAccount; }],
  ["frozen state", d => { d[108] = 2; }], ["uninitialized", d => { d[108] = 0; }],
  ["mint", d => { d[0] = d[0]! ^ 1; }], ["embedded owner", d => { d[32] = d[32]! ^ 1; }],
  ["delegate option", d => { d[73] = 1; }], ["native option", d => { d[109] = 3; }],
  ["close authority option", d => { d[130] = 2; }],
] as [string, (data: Buffer) => void][]) test("Token-2022 rejects a changed " + name + " on either account", async () => {
  for (const role of ["source", "target"] as const) {
    const { f, plan, state } = local();
    change(f.rows.get(f[role])!.data);
    await assert.rejects(plan(), { code: "unsupported" });
    assert.equal(state.simulated, 0);
  }
});

for (const [name, change] of [
  ["noncanonical extended account", () => {}],
  ["classic program", f => { f.rows.get(f.target)!.owner = TOKEN_PROGRAM; }],
  ["truncated suffix", f => { const t = f.rows.get(f.target)!; t.data = t.data.subarray(0, 169); }],
  ["another extension", f => { const t = f.rows.get(f.target)!; t.data = Buffer.concat([t.data, t.data.subarray(166)]); }],
  ["mint extension", f => { const m = f.rows.get(f.mint)!; m.data = Buffer.concat([m.data, Buffer.alloc(90)]); m.data[165] = 1; }],
  ["wrong precision", f => { f.rows.get(f.mint)!.data[44] = 9; }],
  ["other program mint", f => { f.rows.get(f.mint)!.owner = TOKEN_PROGRAM; }],
] as [string, (f: PackedPayment) => void][]) test("Token-2022 refuses " + name, async () => {
  const { f, plan } = local({ arbitraryRecipient: name.startsWith("noncanonical") });
  change(f);
  await assert.rejects(plan(), { code: "unsupported" });
});

test("Token-2022 rejects a simulated owner change, stripped ImmutableOwner or extra extensions", async () => {
  for (const create of [false, true]) {
    const { state, rpc, f, plan } = local({ create });
    const planned = await plan();
    for (const target of [f.source, f.target]) for (const mutate of ["owner", "stripped", "extra"]) {
      state.after = account => {
        if (account.address !== target) return;
        const data = Buffer.from(account.dataB64, "base64");
        if (mutate === "owner") data[32] = data[32]! ^ 1;
        account.dataB64 = (mutate === "stripped" ? data.subarray(0, 165) :
          mutate === "extra" ? Buffer.concat([data, Buffer.alloc(4)]) : data).toString("base64");
      };
      assert.notEqual((await simulateImport(rpc, planned, creator)).verdict, "confirmed");
    }
  }
});

test("Token-2022 binds both providers and the complete source and destination state through release", async () => {
  const { f, plan, state, rpc, input, bank } = local();
  const planned = await plan();
  const checked = await simulateImport(rpc, planned, creator);
  const prepared = await prepareImport(rpc, input, planned, false);
  assert.ok(prepared.ok);
  const release = () => recheckImport(rpc, input, planned, false, checked, prepared.value);
  state.disagree = true;
  await assert.rejects(release());
  state.disagree = false;
  for (const [key, offset] of [[f.source, 64], [f.target, 64], [f.mint, 4]] as const) {
    const data = f.rows.get(key)!.data;
    data[offset] = data[offset]! ^ 1;
    await assert.rejects(release());
    data[offset] = data[offset]! ^ 1;
  }
  f.rows.get(f.target)!.data = tokenData(f.owner, 103n, false);
  await assert.rejects(release());
  assert.equal(bank.sent.length, 0);
});
