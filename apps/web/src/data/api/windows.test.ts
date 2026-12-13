import { test } from "node:test";
import assert from "node:assert/strict";
import { createFixtureProvider, createFixtureData, FIXTURE_MULTISIG } from "../fixture/index.ts";
import { combineHistory, historyPage, ledgerLifetime, readRoster, readDecisions, readAccountBalances, readVenueAccounts } from "./windows.ts";
import { TOKEN_PROGRAM_ID } from "@opensquadron/contracts";
import type { AccountBalance, DataProvider, DataReadContext } from "./provider.ts";
import { nextSearch } from "./roster.ts";
import type { RosterSearch } from "./roster.ts";

const signal = new AbortController().signal;
const source = createFixtureProvider();
function intercept(effect: (context: DataReadContext) => void): DataProvider {
  return { read(name, params, ctx) {
    effect(ctx);
    return source.read(name, params, ctx);
  } };
}

test("a nonpaging source keeps its original complete rows", async () => {
  const full = await historyPage(source, FIXTURE_MULTISIG, null, signal);
  assert.equal(full.before, null);
  assert.ok(Number.isSafeInteger(full.requestedAt) && full.requestedAt <= Date.now());
  assert.equal(full.checkedOpen, true);
  assert.deepEqual(full.rows, createFixtureData().proposals);
});

test("page bounds remain exact u64s, strictly decrease and cannot switch squadrons", async () => {
  const big = "18446744073709551615";
  const next = "18446744073709551614";
  const reader = intercept(ctx => ctx.history!.report(next, false));
  assert.equal((await historyPage(reader, FIXTURE_MULTISIG, big, signal)).before, next);
  for (const cursor of ["0", "", "100.1", "01", "18446744073709551616", next]) {
    await assert.rejects(historyPage(reader, FIXTURE_MULTISIG, cursor, signal));
  }
  await assert.rejects(historyPage(source, FIXTURE_MULTISIG, "2", signal), /page changed/);
  const other = createFixtureData();
  other.proposals[0]!.multisig = other.snapshot.members[0]!.key;
  await assert.rejects(historyPage(createFixtureProvider(other), FIXTURE_MULTISIG, null, signal), /page changed/);
});

test("an older slice cannot replace a previously displayed active decision", () => {
  const row = createFixtureData().proposals[0]!;
  const head = { ...row, index: "9007199254740992" };
  const newer = { ...row, index: "9007199254740993" };
  assert.deepEqual(combineHistory([
    { rows: [head, newer], before: newer.index, checkedOpen: true, requestedAt: 111 },
    { rows: [{ ...head, status: "cancelled" }, row], before: null, checkedOpen: false, requestedAt: 222 },
  ]), [newer, head, row]);
});

test("only an opted-in roster can receive separate unavailable keys, and cancellation takes priority", async () => {
  const failed = createFixtureData().snapshot.members[0]!.key;
  const available = await readRoster(intercept(ctx => {
    ctx.unavailableSquadron!(failed);
    ctx.unavailableSquadron!(failed);
  }), signal);
  assert.deepEqual(available.unavailable, [failed]);
  assert.ok(available.rows.length);
  const ctrl = new AbortController();
  await assert.rejects(readRoster(intercept(() => ctrl.abort()), ctrl.signal), { name: "AbortError" });
  await assert.rejects(historyPage(source, FIXTURE_MULTISIG, null, ctrl.signal), { name: "AbortError" });
});

test("available rosters explicitly request discovery coverage, strict reads do not", async () => {
  const contexts: DataReadContext[] = [];
  const provider = intercept(context => contexts.push(context));
  await provider.read("useSquadrons", {}, { signal });
  await readRoster(provider, signal);
  assert.equal("discovery" in contexts[0]!, false);
  assert.equal("discovery" in contexts[1]!, true);
});

const rosterOwner = { mode: "wallet" as const, key: createFixtureData().snapshot.members[0]!.key };
const initialSearch = { owner: rosterOwner, window: { start: 0, next: 20, end: 20, limit: 512, pageSize: 20 } };

test("a partial continuation keeps its verified rows, and retry starts at the missed layout", async () => {
  const first = await readRoster(intercept(ctx => ctx.discovery!.report(initialSearch)), signal);
  assert.equal(nextSearch(first.search), "next");
  const missing = createFixtureData().snapshot.members[1]!.key;
  const cause = new Error("Provider busy");
  const data = createFixtureData();
  data.snapshot.multisig = data.snapshot.members[2]!.key;
  const other = createFixtureProvider(data);
  const partial = await readRoster({ read(name, params, ctx) {
    const { request } = ctx.discovery!;
    assert.equal(request.kind, "next");
    ctx.unavailableSquadron!(missing);
    ctx.discovery!.report({ ...initialSearch, memberError: cause, window: { ...initialSearch.window, start: 20, next: 23, end: 40 } });
    return other.read(name, params, ctx);
  } }, signal, { previous: first, advance: true });
  assert.deepEqual(partial.rows.map(r => r.multisig), [FIXTURE_MULTISIG, data.snapshot.multisig]);
  assert.equal(nextSearch(partial.search), "retry");
  assert.equal(partial.search?.memberError, cause);
  assert.deepEqual(partial.unavailable, [missing]);
  const after = await readRoster(intercept(ctx => {
    assert.equal(ctx.discovery!.request.kind, "retry");
    ctx.discovery!.exclude(data.snapshot.multisig);
    ctx.discovery!.report({ ...initialSearch, window: { ...initialSearch.window, start: 23, next: 40, end: 40 } });
  }), signal, { previous: partial, advance: true });
  assert.equal(nextSearch(after.search), "next");
  assert.deepEqual(after.rows, first.rows);
  assert.deepEqual(after.unavailable, [missing]);
  await readRoster(intercept(ctx => {
    const request = ctx.discovery!.request;
    assert.equal(request.kind, "recheck");
    assert.deepEqual(request.addresses, [FIXTURE_MULTISIG, missing]);
    ctx.discovery!.report(request.previous);
  }), signal, { previous: after });
});

test("a direct-only retry preserves member coverage and a reached rank cap offers no further scan", async () => {
  const owner = { ...rosterOwner, mode: "watch" as const };
  const search = { owner, window: { start: 0, next: 6, end: 6, limit: 6, pageSize: 20 } };
  const first = await readRoster(intercept(ctx => ctx.discovery!.report({ ...search, directError: new Error() })), signal);
  assert.equal(nextSearch(first.search), "retry");
  const done = await readRoster(intercept(ctx => ctx.discovery!.report({ ...search, direct: "matched" })), signal,
    { expected: owner, previous: first, advance: true });
  assert.equal(nextSearch(done.search), undefined);
  await assert.rejects(readRoster(source, signal, { previous: done, advance: true }), /No further/);
});

test("a roster never joins mismatched owners, skipped positions or unreported pages", async () => {
  const first = await readRoster(intercept(ctx => ctx.discovery!.report(initialSearch)), signal);
  const attempts: RosterSearch[] = [
    { ...initialSearch, owner: { ...rosterOwner, mode: "watch" } },
    { ...initialSearch, owner: { ...rosterOwner, key: FIXTURE_MULTISIG } },
    ...[{ start: 21 }, { end: 42, next: 42 }, { limit: 511 }, { next: 31 }, { pageSize: 21 }, { next: Infinity }]
      .map(delta => ({ ...initialSearch, window: { ...initialSearch.window, start: 20, next: 40, end: 40, ...delta } })),
  ];
  for (const state of attempts) await assert.rejects(readRoster(intercept(ctx => ctx.discovery!.report(state)), signal,
    { previous: first, advance: true }));
  await assert.rejects(readRoster(source, signal, { previous: first, advance: true }), /Missing discovery/);
  await assert.rejects(readRoster(source, signal, { expected: null, previous: first, advance: true }), /account changed/);
  const delayed = new AbortController();
  const pending = readRoster(intercept(ctx => ctx.discovery!.report(initialSearch)), delayed.signal);
  delayed.abort();
  await assert.rejects(pending, { name: "AbortError" });
});

test("strict pending reads have no page or partial coverage and accept older providers", async () => {
  const reader = intercept(ctx => {
    assert.equal(ctx.decisionsOnly, true);
    assert.equal(ctx.history, undefined);
  });
  const all = await source.read("useProposals", { multisig: FIXTURE_MULTISIG }, { signal });
  const decisions = await readDecisions(reader, FIXTURE_MULTISIG, signal);
  assert.deepEqual(decisions, all);
  assert.ok(decisions.some(row => row.status === "executed"));
  await assert.rejects(readDecisions(reader, FIXTURE_MULTISIG, AbortSignal.abort()), { name: "AbortError" });
});

test("an idle venue balance belongs to one position observation and never becomes a spendable holding", async () => {
  const data = createFixtureData();
  const token = data.overview.balances[1]!;
  const idle = { ...token, holder: "phoenix" as const, amount: "50000000", valueUsd: "50" };
  const reader = (active: boolean, repeat = false): DataProvider => {
    const local = createFixtureProvider({ ...data, positions: active
      ? [{ ...data.positions[0]!, venue: "phoenix", owner: idle.owner }] : [] });
    return { read(name, params, context) {
      if (name === "usePositions") {
        context.idleBalances?.([idle]);
        if (repeat) context.idleBalances?.([idle]);
      }
      return local.read(name, params, context);
    } };
  };
  const accounts = await readVenueAccounts(reader(false), FIXTURE_MULTISIG, signal);
  assert.deepEqual(accounts.positions, []);
  assert.deepEqual(accounts.idle, [idle]);
  const tokens = await reader(false).read("useBalances", { multisig: FIXTURE_MULTISIG }, { signal });
  assert.ok(!tokens.some(row => row.valueUsd === "50" && row.holder === "phoenix"));
  await assert.rejects(readVenueAccounts(reader(true), FIXTURE_MULTISIG, signal), /reconciled/);
  await assert.rejects(readVenueAccounts(reader(false, true), FIXTURE_MULTISIG, signal), /Duplicate/);
  assert.deepEqual((await readVenueAccounts(source, FIXTURE_MULTISIG, signal)).idle, []);
});

test("only matching Activity observations share a display window and slow reads use up that window", () => {
  const state = { data: { requestedAt: 1000, scope: "same" }, dataUpdatedAt: 8000 };
  assert.equal(ledgerLifetime(state, "same", 60_000, 22_000), 53_000);
  assert.equal(ledgerLifetime(state, "same", 600_000, 12_000), 53_000);
  assert.equal(ledgerLifetime(state, "same", 15_000, 10_000), 8_000);
  assert.equal(ledgerLifetime(state, "newer-head", 60_000, 10_000), 0);
  assert.equal(ledgerLifetime({ dataUpdatedAt: 8000 }, "same", 60_000, 10_000), 0);
  assert.equal(ledgerLifetime(state, "same", 60_000, 7999), 0);
  for (const dataUpdatedAt of [999, 61_000, 92_000, NaN]) {
    assert.equal(ledgerLifetime({ ...state, dataUpdatedAt }, "same", 60_000, 100_000), 0);
  }
});

test("source accounts are bound to the exact vault and token in one read", async () => {
  const data = createFixtureData();
  const params = { multisig: FIXTURE_MULTISIG };
  const read = (p: DataProvider) => readAccountBalances(p, params, signal);
  const rows = data.overview.balances.filter(b => b.holder === "vault");
  const local = createFixtureProvider({ ...data, overview: { ...data.overview, balances: rows } });
  const proof: AccountBalance[] = rows.map(b => b.asset.mint === "SOL" ? b : { ...b,
    tokenAccount: { address: b.owner, program: TOKEN_PROGRAM_ID, associated: true, state: "initialized", slot: 721 } });
  let calls = 0;
  const report = (accounts: AccountBalance[], repeat = false): DataProvider => ({
    read(name, query, ctx) {
      calls++;
      assert.equal(name, "useBalances");
      ctx.tokenAccounts?.(accounts);
      if (repeat) ctx.tokenAccounts?.(accounts);
      return local.read(name, query, ctx);
    },
  });
  assert.deepEqual(await read(report(proof)), proof);
  assert.equal(calls, 1);
  assert.deepEqual(await read(local), rows);
  assert.deepEqual(await read(source), data.overview.balances);
  await assert.rejects(read(report(proof, true)), /Duplicate/);
  await assert.rejects(read(report([...proof].reverse())), /reconciled/);
  await assert.rejects(read(report(proof.slice(1))), /reconciled/);
  const first = proof.find(b => b.tokenAccount)!;
  for (const other of [
    { amount: "13" }, { owner: FIXTURE_MULTISIG }, { holder: "phoenix" as const }, { vaultIndex: 3 },
    { asset: { ...first.asset, decimals: 2 } }, { asset: { ...first.asset, mint: FIXTURE_MULTISIG } },
    { tokenAccount: { ...first.tokenAccount!, slot: -1 } },
    { tokenAccount: { ...first.tokenAccount!, program: FIXTURE_MULTISIG } },
  ]) {
    await assert.rejects(read(report(proof.map(b => b === first ? { ...b, ...other } : b))), /reconciled/);
  }
  await assert.rejects(read(report(proof.map(b => b.tokenAccount ? { ...b, tokenAccount: first.tokenAccount! } : b))), /reconciled/);
  await assert.rejects(readAccountBalances(report(proof), params, AbortSignal.abort()), { name: "AbortError" });
});
