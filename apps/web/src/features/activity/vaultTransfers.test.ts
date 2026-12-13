import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/squads";
import { GENESIS_HASH } from "../../app/cluster.ts";
import type { AccountBalance } from "../../data/api/index.ts";
import { key, signer, signature, sol, token, solChange, tokenChange, innerToken, rpcJson, reference, MINT, TOKEN, OTHER, settings } from "./e2e/vaultSource.ts";
import { readTransfers, type TransferRecord, type TransferRequest } from "./readTransfers.ts";
import { netChange, tokenTargets, transferVaults, validTransferSignature, type TransferTarget } from "./vaultTransfers.ts";

const multisig = key(9);
const vault = { index: 1, address: vaultPda(multisig, 1) };
const target = { kind: "sol", address: vault.address } as const;
const source = signer.toBase58();
const selected: TransferTarget = { kind: "token", address: TOKEN, owner: vault.address, associated: false, frozen: false,
  program: TOKEN_PROGRAM, decimals: 6, mint: MINT, slot: 800 };
const tokenBalance: AccountBalance = {
  holder: "vault", owner: vault.address, vaultIndex: 1, amount: "425",
  asset: { symbol: "NOT A TRUSTED LABEL", mint: MINT, decimals: 6 },
  tokenAccount: { address: TOKEN, associated: false, program: TOKEN_PROGRAM, slot: 800, state: "initialized" },
};
const sig = (seed = 1): TransferRequest => ({ kind: "signature", signature: signature(seed) });
const recent = { kind: "recent" } as const;

type Call = { method: string; params: unknown[]; url: string; secondary: boolean; init: RequestInit };
function providers(t: TestContext) {
  const calls: Call[] = [];
  const state = {
    wrong: false,
    reply: (_call: Call): unknown => sol(vault.address),
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init.body));
    const secondary = url === settings.rpcSecondary;
    const call = { method, url, secondary, params, init };
    calls.push(call);
    const result = method === "getGenesisHash"
      ? GENESIS_HASH[secondary && state.wrong ? "devnet" : "mainnet-beta"] : await state.reply(call);
    if (result instanceof Response) return result;
    return new Response(rpcJson({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json" } });
  });
  const read = (request: TransferRequest = sig(), scope: TransferTarget = target, signal = new AbortController().signal) =>
    readTransfers(settings, scope, request, signal);
  return { calls, state, read };
}

function evidence(row: TransferRecord | undefined) {
  assert.ok(row && "evidence" in row);
  return row.evidence;
}

test("select only canonical current vaults and exact paired accounts, including split holdings", () => {
  const first = { index: 0, address: vaultPda(multisig, 0) };
  const snapshot = { multisig, vaults: [vault, first] };
  assert.deepEqual(transferVaults(snapshot, multisig, "all"), [first, vault]);
  assert.deepEqual(transferVaults(snapshot, multisig, 1), [vault]);
  assert.deepEqual(transferVaults(snapshot, OTHER, 1), []);
  assert.deepEqual(transferVaults({ multisig, vaults: [vault, vault] }, multisig, 1), []);
  assert.deepEqual(transferVaults({ multisig, vaults: [{ ...vault, address: OTHER }] }, multisig, 1), []);
  const proof = tokenBalance.tokenAccount!;
  const ata = associatedTokenAddress(vault.address, MINT);
  const rows = tokenTargets(vault, [tokenBalance,
    { ...tokenBalance, tokenAccount: { ...proof, address: ata, associated: true, state: "frozen" } }]);
  assert.deepEqual(rows, [selected, { ...selected, address: ata, associated: true, frozen: true }]);
  assert.equal(tokenTargets(vault, [tokenBalance, tokenBalance]), null);
  const { tokenAccount: _, ...unverified } = tokenBalance;
  for (const row of [unverified, { ...tokenBalance, amount: "18446744073709551616" }, { ...tokenBalance, vaultIndex: 0 }, { ...tokenBalance, owner: OTHER },
    { ...tokenBalance, tokenAccount: { ...proof, slot: 0 } }, { ...tokenBalance, tokenAccount: { ...proof, associated: true } },
    { ...tokenBalance, tokenAccount: { ...proof, program: MINT } }]) assert.equal(tokenTargets(vault, [row]), null);
  assert.deepEqual(tokenTargets(vault, [{ ...tokenBalance, tokenAccount: { ...proof, state: "unsupported" } }]), []);
});

test("a pasted signature checks both genesis hashes and only that finalized transaction, without projection caches", async t => {
  const { calls, read } = providers(t);
  const row = (await read()).records[0]!;
  assert.deepEqual(evidence(row), { kind: "instruction", amount: "9007199.254740993", raw: "9007199254740993",
    direction: "Incoming", source, destination: vault.address });
  assert.ok("slot" in row && row.slot === 19999 && row.blockTime === 1_796_385_299_000);
  assert.equal(row.signature, signature(1));
  assert.deepEqual(calls.map(c => c.method), ["getGenesisHash", "getGenesisHash", "getTransaction", "getTransaction"]);
  for (const url of [settings.rpcPrimary, settings.rpcSecondary]) {
    const pair = calls.filter(c => c.url === url);
    assert.equal(pair.length, 2);
    assert.deepEqual(pair[1]?.params, [signature(1), { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: 1 }]);
  }
  for (const { init } of calls) {
    assert.equal(init.cache, "no-store");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(new Headers(init.headers).has("X-OpenSquadron-Projection"), false);
  }
});

test("exact TransferChecked amounts and both directions for static legacy and v0, including Token-2022", async t => {
  const { state, read } = providers(t);
  for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
    for (const incoming of [true, false]) {
      const from = incoming ? OTHER : TOKEN;
      const to = incoming ? TOKEN : OTHER;
      const raw = token(from, to, program);
      if (!incoming) {
        raw.version = 0;
        Object.assign(raw.transaction.message, { addressTableLookups: [] });
      }
      state.reply = () => raw;
      const result = await read(sig(2), { ...selected, program });
      assert.deepEqual(evidence(result.records[0]), {
        kind: "instruction", raw: "18446744073709551615", amount: "18446744073709.551615",
        direction: incoming ? "Incoming" : "Outgoing", source: from, destination: to,
      });
    }
  }
});

test("reject bad signature lengths, zeros, and wrong clusters before any transaction request", async t => {
  const { state, read, calls } = providers(t);
  for (const text of ["", "1".repeat(64), "2".repeat(64), "2".repeat(89), "I".repeat(80), signature(1) + " "]) {
    assert.equal(validTransferSignature(text), false);
    assert.equal((await read({ kind: "signature", signature: text })).issue, "invalid");
  }
  assert.equal(calls.length, 0);
  state.wrong = true;
  assert.equal((await read()).issue, "network");
  assert.deepEqual(calls.map(c => c.method), ["getGenesisHash", "getGenesisHash"]);
});

test("unknown, failed, unrelated, mixed or unsupported calls never yield a direct instruction amount", async t => {
  const { state, read } = providers(t);
  const incoming = sol(vault.address);
  const ix = incoming.transaction.message.instructions[0]!;
  const partial = structuredClone(incoming);
  partial.transaction.message.instructions.push(ix);
  const malformed = structuredClone(incoming);
  malformed.transaction.message.instructions[0]!.data += "1";
  const noHeader = structuredClone(incoming);
  Object.assign(noHeader.transaction.message, { header: undefined });
  const permissions = structuredClone(incoming);
  permissions.transaction.message.header.numReadonlyUnsignedAccounts = 2;
  const inner = structuredClone(incoming);
  inner.meta.innerInstructions.push({ index: 0, instructions: [ix] });
  const offCurve = structuredClone(incoming);
  offCurve.transaction.message.accountKeys[0] = vaultPda(multisig, 2);
  for (const row of [sol(OTHER), partial, malformed, permissions, inner, offCurve, noHeader, sol(vault.address, 1, 0n),
    { ...incoming, meta: null }, { ...incoming, meta: { err: null } }, { ...incoming, meta: { err: "Invalid" } }]) {
    state.reply = () => row;
    const result = evidence((await read()).records[0]);
    assert.ok(result.kind !== "instruction" && !("amount" in result));
  }
  for (const row of [token(OTHER, key(11)), token(TOKEN, OTHER, TOKEN_2022_PROGRAM),
    token(TOKEN, OTHER, TOKEN_PROGRAM, 5), token(TOKEN, OTHER, TOKEN_PROGRAM, 6, key(12))]) {
    state.reply = () => row;
    assert.notEqual(evidence((await read(sig(2), selected)).records[0]).kind, "instruction");
  }
});
test("paired missing, inconsistent and malformed history stays distinct and does not disclose provider secrets", async t => {
  const { state, read } = providers(t);
  const row = sol(vault.address);
  for (const [reply, issue] of [
    [() => null, "missing"],
    [({ secondary }: Call) => secondary ? null : row, "different"],
    [({ secondary }: Call) => secondary ? { ...row, blockTime: 2 } : row, "different"],
    [({ secondary }: Call) => secondary ? sol(vault.address, 1, 2n) : row, "different"],
    [() => sol(vault.address, 2), "invalid"],
    [() => ({ ...row, meta: { innerInstructions: [] } }), "invalid"],
  ] as const) {
    state.reply = reply;
    assert.deepEqual((await read()).records, [{ signature: signature(1), issue }]);
  }
  state.reply = () => ({ ...row, blockTime: null });
  const entry = (await read()).records[0]!;
  assert.ok("blockTime" in entry && entry.blockTime === null && entry.evidence.kind === "instruction");
  for (const time of [0, -1, Number.MAX_SAFE_INTEGER, Math.floor(Date.now() / 1000) + 3600]) {
    state.reply = () => ({ ...row, blockTime: time });
    assert.deepEqual((await read()).records, [{ signature: signature(1), issue: "invalid" }]);
  }
  state.reply = () => { throw new Error(settings.rpcPrimary); };
  const result = await read();
  assert.deepEqual(result.records, [{ signature: signature(1), issue: "offline" }]);
  assert.doesNotMatch(JSON.stringify(result), /token=|history-one/);
});

test("only three finalized references are requested and each is proved independently against slot and outcome", async t => {
  const { calls, state, read } = providers(t);
  const rows = [1, 2, 3].map(n => sol(vault.address, n));
  const list = rows.map(reference);
  list[1]!.slot -= 1;
  list[2]!.err = "Failure";
  state.reply = c => c.method === "getSignaturesForAddress" ? list : rows.find(r => r.transaction.signatures[0] === c.params[0]);
  const result = await read(recent);
  assert.equal(result.records.length, 3);
  assert.equal(evidence(result.records[0]).kind, "instruction");
  assert.deepEqual(result.records.slice(1), [2, 3].map(n => ({ signature: signature(n), issue: "different" })));
  assert.deepEqual(calls.filter(c => c.method === "getSignaturesForAddress").map(c => c.params),
    [0, 1].map(() => [vault.address, { commitment: "finalized", limit: 3 }]));
  assert.deepEqual(calls.filter(c => c.method === "getTransaction").map(c => c.params[0]), [1, 1, 2, 2, 3, 3].map(signature));
  calls.length = 0;
  state.reply = c => c.secondary ? list.slice(1) : list;
  assert.equal((await read(recent)).issue, "different");
  assert.equal(calls.some(c => c.method === "getTransaction"), false);
  state.reply = () => [];
  const empty = await read(recent);
  assert.deepEqual(empty.records, []);
  assert.equal(empty.issue, undefined);
});

test("outages halt the bounded sequence, preserving existing evidence and labelling skipped rows", async t => {
  const { calls, state, read } = providers(t);
  const rows = [1, 2, 3].map(n => sol(vault.address, n));
  state.reply = c => c.method === "getSignaturesForAddress" ? rows.map(reference) :
    c.params[0] === signature(1) ? rows[0] : new Response("", { status: 429 });
  const result = await read(recent);
  assert.equal(evidence(result.records[0]).kind, "instruction");
  assert.deepEqual(result.records.slice(1), [
    { signature: signature(2), issue: "limited" }, { signature: signature(3), issue: "unchecked" },
  ]);
  assert.equal(calls.some(c => c.params[0] === signature(3)), false);
});

test("cancelling mid-read aborts transport and prevents later records", async t => {
  const { state, calls, read } = providers(t);
  const controller = new AbortController();
  state.reply = c => {
    if (c.method === "getSignaturesForAddress") return [1, 2].map(n => reference(sol(vault.address, n)));
    controller.abort();
    return sol(vault.address);
  };
  await assert.rejects(read(recent, target, controller.signal), { name: "AbortError" });
  assert.ok(calls.find(c => c.method === "getTransaction")?.init.signal?.aborted);
  assert.ok(calls.every(c => c.params[0] !== signature(2)));
});
test("net changes preserve one unit, exact u64 levels and measured zero independently of direct instructions", () => {
  const max = "18446744073709551615", prev = "18446744073709551614";
  const change = (beforeRaw: string, afterRaw: string, account: TransferTarget) => netChange(
    { kind: "observed", beforeRaw, afterRaw }, account,
  );
  assert.deepEqual(change(prev, max, target), { raw: "1", sign: "+", amount: "0.000000001" });
  assert.deepEqual(change(max, prev, selected), { raw: "1", sign: "−", amount: "0.000001" });
  assert.deepEqual(change(max, max, target), { raw: "0", sign: "", amount: "0" });
  assert.deepEqual(change(max, "0", selected), { raw: max, sign: "−", amount: "18446744073709.551615" });
  assert.equal(change("0", "1", { ...selected, decimals: 255 }).amount, "0." + "0".repeat(254) + "1");
});

test("one finalized signature shows a v0 inner token gain without inferring either transfer account", async t => {
  const { state, calls, read } = providers(t);
  const mixed = innerToken(vault.address);
  state.reply = () => mixed;
  const result = (await read(sig(3), selected)).records[0];
  assert.ok(result && "balance" in result);
  assert.deepEqual(result.balance, { kind: "observed", beforeRaw: "9007199254740993", afterRaw: "9007199255740994" });
  assert.equal(result.evidence.kind, "unknown");
  assert.doesNotMatch(JSON.stringify(result), new RegExp(OTHER + "|token=|history-one"));
  assert.deepEqual(calls.map(c => c.method), ["getGenesisHash", "getGenesisHash", "getTransaction", "getTransaction"]);
  const changedOwner = innerToken(key(12));
  state.reply = () => changedOwner;
  const altered = (await read(sig(3), selected)).records[0];
  assert.ok(altered && "balance" in altered);
  assert.deepEqual(altered.balance, { kind: "unavailable", reason: "identity" });
});

test("checked instruction and net credit remain distinct through known, unknown and disputed records", async t => {
  const { state, read } = providers(t);
  const account = { ...selected, program: TOKEN_2022_PROGRAM };
  const deposit = tokenChange(vault.address, 0n, 999_999n, account.program);
  state.reply = () => deposit;
  const item = (await read(sig(2), account)).records[0];
  assert.ok(item && "balance" in item && item.evidence.kind === "instruction");
  assert.equal(item.evidence.raw, "1000001");
  assert.deepEqual(item.balance, { kind: "observed", beforeRaw: "0", afterRaw: "999999" });
  const first = { ...deposit, meta: { ...deposit.meta, preTokenBalances: [] } };
  state.reply = () => first;
  const missing = (await read(sig(2), account)).records[0];
  assert.ok(missing && "balance" in missing && missing.evidence.kind === "instruction");
  assert.deepEqual(missing.balance, { kind: "unavailable", reason: "token-before" });
  state.reply = call => call.secondary ? first : deposit;
  assert.deepEqual((await read(sig(2), account)).records, [{ signature: signature(2), issue: "different" }]);
});

test("a mismatch between the reference and balance transaction suppresses net and instruction data", async t => {
  const { state, read } = providers(t);
  const row = solChange(vault.address, 9_007_199_254_740_993n, 1n);
  for (const patch of [{ slot: row.slot - 1 }, { err: "failed" }]) {
    state.reply = c => c.method === "getSignaturesForAddress" ? [{ ...reference(row), ...patch }] : row;
    assert.deepEqual((await read(recent)).records, [{ signature: signature(1), issue: "different" }]);
  }
});
