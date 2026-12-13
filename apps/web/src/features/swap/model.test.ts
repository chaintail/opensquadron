import test from "node:test";
import assert from "node:assert/strict";
import { WSOL_MINT } from "@opensquadron/swap";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import type { AccountBalance } from "../../data/api/index.ts";
import type { JupiterQuoteResponse } from "@opensquadron/swap";
import { amountOf, choices, choosePair, impact, quickAmount, rate, routeFees, selectionProblem, sourceKey, swapSelection, SOL, unit, USDC } from "./model.ts";
import { fixture, SLOT } from "./e2e/fixture.ts";

function splitRows() {
  const { vault, source, multisig } = fixture();
  const associated = {
    asset: USDC, holder: "vault" as const, vaultIndex: 0, owner: vault, amount: "4000000",
    tokenAccount: { address: source, program: TOKEN_PROGRAM, state: "initialized" as const, slot: SLOT, associated: true },
  };
  const separate = {
    ...associated, amount: "8000000", tokenAccount: { ...associated.tokenAccount, address: multisig, associated: false },
  };
  return { associated, separate, vault, source };
}

test("paired associated balance alone funds a direct swap regardless of row order", () => {
  const { associated, separate, vault } = splitRows();
  for (const rows of [[associated, separate], [separate, associated]]) {
    const [sell, buy] = choosePair(choices(rows, 0, vault), USDC.mint, "SOL");
    assert.equal(sell.raw, "4000000");
    assert.equal(sell.totalRaw, "12000000");
    assert.deepEqual(sell.account, {
      address: associated.tokenAccount.address, program: TOKEN_PROGRAM, slot: SLOT, totalRaw: "12000000",
    });
    assert.equal(sell.sourceProblem, undefined);
    assert.equal(quickAmount(sell, buy, "25"), "1");
    assert.equal(quickAmount(sell, buy, "50"), "2");
    assert.equal(quickAmount(sell, buy, "100"), "4");
    assert.equal(amountOf("4", sell).raw, "4000000");
    assert.ok(amountOf("4.000001", sell).problem);
    const [external] = choosePair(choices(rows, 0, vault, "request"), USDC.mint, "SOL");
    assert.match(amountOf("2", external).problem!, /split/);
  }
});

test("an exact balance above 2^53 and another whole account never round into a larger sale", () => {
  const { associated, separate, vault } = splitRows();
  const [sell, buy] = choosePair(choices([{ ...associated, amount: "9007199254740993" },
    { ...separate, amount: "18446744073709551615" }], 0, vault), USDC.mint, "SOL");
  assert.equal(sell.totalRaw, "18455751272964292608");
  assert.equal(quickAmount(sell, buy, "100"), "9007199254.740993");
  assert.equal(quickAmount(sell, buy, "50"), "4503599627.370496");
  assert.ok(amountOf("9007199254.740994", sell).problem);
});

test("a zero SOL row cannot hide the only usable source or replace an explicit selection", () => {
  const { associated, separate, vault } = splitRows();
  const empty: AccountBalance = { asset: SOL, owner: vault, vaultIndex: 0, holder: "vault", amount: "0" };
  const list = choices([empty, separate, associated], 0, vault);
  assert.equal(choosePair(list, null, null)[0].raw, "4000000");
  assert.equal(choosePair(list, "SOL", null)[0].raw, "0");
  assert.match(choosePair(choices([empty, separate], 0, vault), null, null)[0].sourceProblem!, /separately/);
});

test("unavailable and ambiguous sources block quoting, including reused addresses in another group", () => {
  const { associated: a, separate: b, vault } = splitRows();
  const change = (overrides: Partial<NonNullable<AccountBalance["tokenAccount"]>>) =>
    ({ ...a, tokenAccount: { ...a.tokenAccount, ...overrides } });
  const cases: [AccountBalance[], RegExp][] = [
    [[b], /separately/], [[b, { ...a, amount: "0" }], /empty/],
    [[change({ state: "frozen" }), b], /frozen/], [[change({ state: "unsupported" }), b], /support/],
    [[{ ...a, tokenAccount: undefined }], /verify/], [[a, a], /verify/],
    [[a, { ...a, vaultIndex: 1 }], /verify/], [[a, { ...a, asset: { ...USDC, mint: WSOL_MINT } }], /verify/],
    [[a, { ...b, tokenAccount: undefined }], /verify/], [[{ ...a, owner: b.tokenAccount.address }], /vault/],
    [[{ ...a, asset: { ...USDC, decimals: 9 } }], /decimals/],
    [[a, { ...b, asset: { ...USDC, decimals: 8 } }], /decimals/],
    [[change({ slot: -1 })], /verify/], [[change({ associated: false })], /verify/],
    [[change({ address: b.tokenAccount.address })], /verify/], [[change({ address: vault })], /verify/],
    [[change({ program: TOKEN_2022_PROGRAM })], /verify/], [[change({ program: TOKEN_2022_PROGRAM }), b], /verify/],
    [[change({ program: TOKEN_2022_PROGRAM, address: associatedTokenAddress(vault, USDC.mint, TOKEN_2022_PROGRAM) })], /verify/],
  ];
  for (const [rows, reason] of cases) {
    const [sell, buy] = choosePair(choices(rows, 0, vault), USDC.mint, "SOL");
    assert.equal(sell.account, undefined);
    assert.equal(sell.raw, "0");
    assert.equal(quickAmount(sell, buy, "100"), "0");
    assert.match(amountOf("1", sell).problem!, reason);
  }
});

test("a correctly derived Token-2022 account stays outside the supported swap routes", () => {
  const { associated: a, separate, vault } = splitRows();
  const mint = separate.tokenAccount.address;
  const [sell] = choosePair(choices([{
    ...a, asset: { ...USDC, mint }, tokenAccount: { ...a.tokenAccount, program: TOKEN_2022_PROGRAM,
      address: associatedTokenAddress(vault, mint, TOKEN_2022_PROGRAM) },
  }], 0, vault), mint, USDC.mint);
  assert.equal(sell.raw, "0");
  assert.match(sell.receiveProblem!, /Token-2022/);
  assert.match(amountOf("1", sell).problem!, /Token-2022/);
  assert.notEqual(unit(sell.asset), "USDC");
});

test("the source key binds a token account and an empty verified destination is still available", () => {
  const { associated, separate, vault } = splitRows();
  const mint = separate.tokenAccount.address;
  const [sell, buy] = choosePair(choices([{
    ...associated, asset: { ...USDC, mint }, tokenAccount: { ...associated.tokenAccount,
      address: associatedTokenAddress(vault, mint) },
  }, { ...associated, amount: "0" }], 0, vault), mint, USDC.mint);
  assert.equal(sell.raw, "4000000");
  assert.equal(sell.account?.program, TOKEN_PROGRAM);
  assert.equal(buy.receiveProblem, undefined);
  assert.ok(buy.sourceProblem);
  const key = sourceKey(vault, sell, "mainnet-beta");
  assert.ok(key.includes(sell.account!.address));
  assert.notEqual(key, sourceKey(vault, sell, "devnet"));
  assert.notEqual(key, sourceKey(vault, { ...sell, account: undefined }, "mainnet-beta"));
});

test("the selected source, vault, network and token form a single pin", () => {
  const { associated, separate, source, vault } = splitRows();
  const path = `vault=0&from=${USDC.mint}&source=${source}&network=mainnet-beta`;
  for (const bad of ["&network=mainnet-beta", "&source=" + source, "&from=SOL", "&vault=1"]) {
    assert.ok(swapSelection(path + bad).reason);
  }
  for (const bad of ["vault=0&", "from=" + USDC.mint + "&", "source=" + source + "&", "&network=mainnet-beta", source]) {
    assert.ok(swapSelection(path.replace(bad, "")).reason);
  }
  assert.ok(swapSelection(path.replace(USDC.mint, "SOL")).reason);
  assert.ok(swapSelection(path.replace("mainnet-beta", "devnet")).reason);
  const selected = swapSelection(path);
  const [sell, buy] = choosePair(choices([associated, separate], 0, vault), selected.from, selected.to);
  assert.equal(selected.reason, null);
  assert.equal(selected.source, source);
  assert.equal(selected.network, "mainnet-beta");
  assert.equal(selectionProblem(sell, buy, selected.from, selected.to, selected.source), null);
  assert.match(selectionProblem(sell, buy, selected.from, selected.to, separate.tokenAccount.address)!, /associated/);
});

test("typed amounts never lose precision, truncate extra digits or turn bad text into money", () => {
  const choice = { asset: SOL, raw: "18446744073709551615" };
  assert.equal(amountOf("18446744073.709551615", choice).raw, choice.raw);
  assert.equal(amountOf("18446744073.709551616", choice).raw, undefined);
  assert.equal(amountOf(".000000001", choice).raw, "1");
  assert.equal(amountOf("0002.", choice).raw, "2000000000");
  for (const text of ["0", "1e4", "1.0000000001", "9".repeat(150), "-4", "+5", "1.2.3"]) {
    assert.equal(amountOf(text, choice).raw, undefined, text);
  }
});

test("vault choices exclude venue and other vault balances and cannot swap SOL against its wrapper", () => {
  const { vault } = fixture();
  const row = { asset: SOL, raw: "12000000000", holder: "vault" as const, vaultIndex: 2, owner: vault, amount: "12000000000" };
  const list = choices([row, { ...row, vaultIndex: 1, asset: USDC }, { ...row, holder: "jupiter", asset: USDC },
    { ...row, asset: { mint: WSOL_MINT, symbol: "USDC", decimals: 9 }, tokenAccount: {
      address: associatedTokenAddress(vault, WSOL_MINT), program: TOKEN_PROGRAM, slot: SLOT,
      associated: true, state: "initialized",
    }}], 2, vault);
  const duplicate = choices([row, row], 2, vault)[0]!;
  assert.equal(duplicate.totalRaw, "24000000000");
  assert.equal(duplicate.raw, "0");
  assert.ok(choices([{ ...row, owner: "different", asset: USDC }], 2, vault)[0]?.sourceProblem);
  const [sell, buy] = choosePair(list, "SOL", WSOL_MINT);
  assert.equal(buy.asset.mint, USDC.mint);
  assert.equal(buy.raw, "0");
  assert.equal(unit(list[1]!.asset), "wSOL");
  const unheld = list.filter(c => c.raw === "0").map(c => unit(c.asset)).sort();
  assert.deepEqual(unheld, ["BTC", "ETH", "OTK", "USDC", "USDT"]);
  const bitcoin = list.find(c => unit(c.asset) === "BTC")!.asset;
  assert.equal(unit({ ...bitcoin, symbol: "USDC" }), "BTC");
  assert.notEqual(unit({ ...bitcoin, decimals: 6 }), "BTC");
  assert.equal(quickAmount(sell, buy, "50"), "6");
  assert.equal(quickAmount(sell, buy, "100"), "11.99503056");
});

test("rates and impact are exact decimals and missing fees are never shown as zero", () => {
  const { input } = fixture();
  assert.equal(rate(input, "32438799"), "1 USDC ≈ 0.016219399 SOL");
  assert.equal(impact({ priceImpactPct: "0.000001" } as JupiterQuoteResponse), "<0.01%");
  assert.equal(impact({ priceImpactPct: "0.015" } as JupiterQuoteResponse), "1.5%");
  assert.equal(impact({} as JupiterQuoteResponse), "Unavailable");
  const q = { routePlan: [{ swapInfo: {} }] } as unknown as JupiterQuoteResponse;
  assert.equal(routeFees(q, input), "Not itemized");
});

test("explicit vault and token selections are never silently replaced", () => {
  for (const search of ["?vault=", "vault=01", "vault=256", "vault=-1", "vault=2.5", "vault=0&vault=1",
    "from=SOL&from=SOL", "to=", "from=usdc", "to=SOL&to=SOL", "from=0"]) {
    assert.ok(swapSelection(search).reason, search);
  }
  assert.deepEqual(swapSelection("?vault=255&from=SOL&to=" + USDC.mint), {
    vault: "255", from: "SOL", to: USDC.mint, reason: null,
  });
  const list = [{ asset: SOL, raw: "10000" }, { asset: USDC, raw: "500" }];
  const check = (from: string | null, to: string | null) => selectionProblem(...choosePair(list, from, to), from, to);
  assert.match(check("missing", null)!, /sell/);
  assert.match(check(null, "missing")!, /receiving/);
  assert.match(check("SOL", WSOL_MINT)!, /different/);
  assert.match(check(USDC.mint, USDC.mint)!, /different/);
  assert.equal(check(null, "SOL"), null);
  assert.equal(choosePair(list, null, "SOL")[0].asset.mint, USDC.mint);
  assert.equal(check("SOL", USDC.mint), null);
});

test("source-free split reports and inconsistent decimals cannot be quoted", () => {
  const row = { asset: USDC, holder: "vault" as const, vaultIndex: 2, owner: "test", amount: "5000000" };
  const duplicate = choices([row, row], 2, "test")[0]!;
  assert.match(amountOf("1", duplicate).problem!, /split/);
  const mismatch = choices([{ ...row, asset: { ...USDC, decimals: 9 } }], 2, "test")[0]!;
  assert.match(amountOf("1", mismatch).problem!, /decimals/);
  assert.equal(amountOf("1", choices([row], 2, "test", "request")[0]!).raw, "1000000");
  assert.equal(amountOf("1", choices([row], 2, "test")[0]!).raw, undefined);
});
