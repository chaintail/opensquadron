/** The release web app runs as shipped, including its startup registry, live data provider
 * and proposal builders. Only transport responses are local. The wallet refuses every request. */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { installFixtureWallet, type WalletBridgeState } from "../support/wallet.ts";
import { PHOENIX_EMBER_STATE, PHOENIX_USDC_MINT } from "@opensquadron/venue-phoenix";
import { OTHER_DELEGATE } from "@opensquadron/venue-phoenix/testing";
import { fromRaw } from "@opensquadron/risk";
import { receiptKey } from "../../src/features/hedge/engine/receipt.ts";
import { endpoints, venueLedger, type State } from "./venueLedger.ts";

type Ledger = Awaited<ReturnType<typeof venueLedger>>;

async function preview(context: BrowserContext, url: string, state: State, mismatch = false, outsider = false) {
  const { origin, hostname } = new URL(url);
  expect(["localhost", "127.0.0.1"]).toContain(hostname);
  const ledger = await venueLedger(state);
  const { stats, multisig, member, price } = ledger;
  stats.mismatch = mismatch;
  const errors: string[] = [];
  const native = "So11111111111111111111111111111111111111112";
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const req = route.request();
    const target = new URL(req.url());
    if (target.origin === origin && req.method() === "GET") return route.continue();
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };
    const side = endpoints.indexOf(target.origin);
    if (side >= 0 && req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (side >= 0 && req.method() === "POST") {
      try {
        const body = req.postDataJSON();
        const answer = Array.isArray(body) ? await Promise.all(body.map(item => ledger.rpc(side, item))) : await ledger.rpc(side, body);
        return route.fulfill({ headers, contentType: "application/json",
          body: JSON.stringify(answer).replace(/"lamports":"(\d+)"/g, '"lamports":$1') });
      } catch (e) {
        errors.push((e as Error).message.slice(0, 220));
        return route.abort();
      }
    }
    if (target.origin === "https://lite-api.jup.ag" && target.pathname === "/price/v3" && req.method() === "GET") {
      const ids = target.searchParams.get("ids")!.split(",");
      if (ids.every(id => [native, PHOENIX_USDC_MINT].includes(id))) {
        return route.fulfill({ headers, contentType: "application/json",
          body: `{"${native}":{"usdPrice":${price}},"${PHOENIX_USDC_MINT}":{"usdPrice":1}}` });
      }
    }
    stats.refused.push(req.method() + " " + target.hostname + target.pathname);
    return route.abort();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, web]) => {
    if (location.origin !== web || localStorage.getItem("opensquadron.settings.v1")) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "", explorer: "solscan",
    }));
  }, [...endpoints, origin]);
  const page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message.slice(0, 220)));
  const wallet = { name: "Read-only proposal preview", address: outsider ? OTHER_DELEGATE : member };
  await page.addInitScript({ content: `(${installFixtureWallet.toString()})(${JSON.stringify(wallet)});
    const control = window.__e2eWallet;
    control.attempts = 0;
    Object.defineProperty(control, "reject", { get() { control.attempts++; return true; } });` });
  await page.clock.install({ time: ledger.now });
  const go = async (screen: string) => { await page.goto(`/s/${multisig}/${screen}`); };
  const verify = async () => {
    const walletState = await page.evaluate(() => {
      const control = (window as Window & { __e2eWallet?: WalletBridgeState & { attempts: number } }).__e2eWallet;
      return control && { signed: control.signed, attempts: control.attempts, lastSignedB64: control.lastSignedB64 };
    });
    console.log("venue", JSON.stringify({ state, stats, errors, unsigned: walletState?.signed === 0 }));
    expect(errors).toEqual([]);
    expect(stats.refused).toEqual([]);
    expect(stats.traders.every(n => n > 0)).toBe(true);
    expect(walletState).toEqual({ attempts: 0, signed: 0, lastSignedB64: null });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  };
  return { ledger, page, go, verify };
}

async function choosePhoenix(page: Page) {
  await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Ready");
  const use = page.getByTestId("s20-venue-phoenix-use");
  await use.focus();
  await page.keyboard.press("Enter");
  const input = page.getByTestId("s20-ratio-input");
  await input.fill("50");
  await input.press("ArrowLeft");
  await input.press("ArrowRight");
  await expect(page.getByTestId("s20-ratio-value")).toHaveText("50%");
  await expect(page.getByTestId("s20-result-venue")).toContainText("at Phoenix");
  await expect(page.getByTestId("s20-create")).toBeEnabled();
}

async function review(page: Page, ledger: Ledger) {
  await choosePhoenix(page);
  await page.getByTestId("s20-create").click();
  const sheet = page.getByTestId("s20-sign");
  await expect(sheet).toContainText(ledger.vault);
  await expect(sheet).toContainText(ledger.member);
  await expect(sheet).toContainText("Approval and execution are separate");
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  expect(ledger.stats.simulations).toBeGreaterThan(0);
}

test("an unregistered vault can inspect setup without a wallet request", async ({ context, baseURL }) => {
  const { page, go, verify } = await preview(context, baseURL!, "missing");
  try {
    await go("hedge");
    await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Needs setup");
    await page.getByTestId("s20-venue-phoenix-setup").click();
    await expect(page.getByTestId("s20-setup")).toContainText("Register Vault 0 as a Phoenix trader");
    await expect(page.getByTestId("s20-setup")).toContainText("Phoenix co-signs and submits");
    await expect(page.getByTestId("s20-setup-start")).toBeEnabled();
  } finally { await verify(); }
});

test("a restricted trader can review a permission repair without creating an account", async ({ context, baseURL }) => {
  const { page, go, verify } = await preview(context, baseURL!, "restricted");
  try {
    await go("hedge");
    await expect(page.getByTestId("s20-venue-phoenix-status")).toHaveText("Access required");
    await expect(page.getByTestId("s20-venue-phoenix-use")).toHaveCount(0);
    await page.getByRole("button", { name: "Update access" }).click();
    await expect(page.getByTestId("s20-setup")).toContainText("No new account rent is required");
    await expect(page.getByTestId("s20-setup")).not.toContainText("0.0084");
    await expect(page.getByTestId("s20-setup-start")).toBeEnabled();
  } finally { await verify(); }
});

test("a finalized trader disagreement closes the previous review until paired reads recover", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "funded");
  try {
    await go("hedge");
    await review(page, ledger);
    ledger.stats.finalizedMismatch = true;
    await page.clock.fastForward(46_000);
    await expect.poll(() => ledger.stats.disagreements).toBeGreaterThan(0);
    const status = page.getByTestId("s20-venue-phoenix-status");
    await expect(status).toHaveText("Not read");
    await expect(page.getByTestId("s20-sign")).not.toBeVisible();
    await expect(page.getByTestId("s20-create")).toBeDisabled();
    await expect(page.getByTestId("s20-venue-phoenix-setup")).toHaveCount(0);
    await expect(page.getByTestId("s20-result-venue")).toContainText("at Phoenix");
    ledger.stats.finalizedMismatch = false;
    await page.getByTestId("s20-venue-phoenix-retry").click();
    await expect(status).toHaveText("Ready");
    await expect(page.getByTestId("s20-create")).toBeEnabled();
    await expect(page.getByTestId("s20-sign")).not.toBeVisible();
  } finally { await verify(); }
});

test("a missing SOL orderbook never enables setup and the repaired market can be checked again", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "missing");
  try {
    ledger.stats.bookMissing = true;
    await go("hedge");
    const status = page.getByTestId("s20-venue-phoenix-status");
    await expect(status).toHaveText(/Not read|Unavailable/);
    await expect(page.getByTestId("s20-venue-phoenix-setup")).toHaveCount(0);
    await expect(page.getByTestId("s20-venue-phoenix-use")).toHaveCount(0);
    ledger.stats.bookMissing = false;
    await page.getByTestId("s20-venue-phoenix-retry").click();
    await expect(status).toHaveText("Needs setup");
  } finally { await verify(); }
});

test("the review retries after missing priority fees without opening the wallet", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "funded");
  try {
    await go("hedge");
    await choosePhoenix(page);
    ledger.stats.noFees = true;
    await page.getByTestId("s20-create").click();
    const error = page.getByTestId("s20-sign-error");
    await expect(error).toContainText("No recent priority fees");
    await expect(page.getByTestId("s20-hold")).toHaveCount(0);
    ledger.stats.noFees = false;
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("s20-order")).toContainText(ledger.trader);
    await expect(page.getByTestId("s20-hold")).toBeEnabled();
  } finally { await verify(); }
});

test("idle Phoenix collateral is discoverable from Assets and separate from a position", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "funded");
  try {
    await go("assets");
    const link = page.getByTestId(/^s06-venue-phoenix(?:-[0-9]+)?$/);
    await expect(link).toHaveCount(1);
    await expect(link).toContainText("50.00");
    await expect(link).toHaveAttribute("href", `/s/${ledger.multisig}/positions`);
    await link.click();
    await expect(page.getByTestId("s19-idle-phoenix-0")).toContainText("50 USD");
    await expect(page.getByTestId("s19-venue-phoenix")).toHaveCount(0);
    await page.getByTestId("s19-empty").getByRole("link", { name: "Hedge planner" }).click();
    await review(page, ledger);
    await expect(page.getByTestId("s20-order")).toContainText("Shared margin needed");
  } finally { await verify(); }
});

test("an idle trader can have debt without open positions", async ({ context, baseURL }) => {
  const { page, go, verify } = await preview(context, baseURL!, "debt");
  try {
    await go("positions");
    const margin = page.getByTestId("s19-idle-phoenix-0");
    await expect(margin).toContainText("Phoenix debt");
    await expect(margin).toContainText("-1.000001 USD");
    await expect(margin).toContainText("negative balance");
    await expect(page.getByTestId("s19-return-0")).toHaveCount(0);
    await expect(page.getByTestId("s19-venue-phoenix")).toHaveCount(0);
  } finally { await verify(); }
});

for (const width of [1360, 390]) {
  test(`a Phoenix margin return from Assets has an exact destination, cost and expiry at ${width}`, async ({ context, baseURL }) => {
    const { page, ledger, go, verify } = await preview(context, baseURL!, "funded");
    try {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 880 });
      await go("assets");
      await page.getByTestId(/^s06-venue-phoenix(?:-[0-9]+)?$/).click();
      const button = page.getByTestId("s19-return-0");
      await expect(button).toBeEnabled();
      await button.focus();
      await page.keyboard.press("Enter");
      const sheet = page.getByTestId("s19-return-sheet");
      await expect(sheet).toBeVisible();
      await expect(sheet).toContainText("50 USDC");
      await expect(sheet).toContainText("59.844 USDC");
      await expect(page.getByTestId("s19-return-target")).toHaveText(ledger.ata);
      for (const key of [ledger.vault, ledger.member, ledger.trader, ledger.intermediate, PHOENIX_EMBER_STATE]) {
        await expect(sheet).toContainText(key);
      }
      await expect(sheet).toContainText("exactly 50 Phoenix tokens");
      await expect(sheet).toContainText("no remaining delegation");
      await expect(sheet).toContainText("500000 quote lots");
      await expect(sheet).toContainText("60 s");
      await expect(sheet).toContainText("No USDC moves now");
      await expect(sheet).toContainText("may fail if Phoenix queues");
      expect(ledger.stats.returnProbes).toEqual([1, 1]);
      const [cost, other] = ledger.stats.outerFees;
      expect(cost).toEqual(other);
      expect(BigInt(cost!)).toBeGreaterThan(0n);
      await expect(sheet).toContainText(`${fromRaw(cost!, 9)} SOL from your wallet`);
      const hold = page.getByTestId("s19-return-hold");
      await expect(hold).toBeEnabled();
      await hold.scrollIntoViewIfNeeded();
      const fits = await sheet.evaluate(element => Array.from(element.querySelectorAll("dd,li,button")).every(node => {
        const rect = node.getBoundingClientRect();
        return rect.left >= -1 && rect.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1;
      }));
      expect(fits).toBe(true);
      if (width === 390) await page.keyboard.press("Escape");
      else await page.clock.fastForward(61_000);
      await expect(sheet).not.toBeVisible();
      await expect(page.getByTestId("s19-return-hold")).toHaveCount(0);
    } finally { await verify(); }
  });
}

test("a Phoenix margin return waits for cleared orders, an empty queue and two exact deltas", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "funded");
  try {
    await go("positions");
    const check = page.getByTestId("s19-return-0");
    for (const [flag, words] of [["orders", "pending orders"], ["queue", "queue withdrawals"],
      ["shortReturn", "full USDC return"]] as const) {
      ledger.stats[flag] = true;
      await check.click();
      const message = page.getByTestId("s19-return-error");
      await expect(message).toContainText(words);
      await expect(message.getByRole("link", { name: "Check proposals" })).toHaveAttribute("href", `/s/${ledger.multisig}/proposals?tab=active`);
      await expect(page.getByTestId("s19-return-hold")).toHaveCount(0);
      ledger.stats[flag] = false;
    }
    await check.click();
    await expect(page.getByTestId("s19-return-hold")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s19-return-sheet")).not.toBeVisible();
  } finally { await verify(); }
});

test("a pending Phoenix margin return in another tab cancels review and cannot repeat after reload", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "funded");
  try {
    await go("positions");
    await page.getByTestId("s19-return-0").click();
    await expect(page.getByTestId("s19-return-sheet")).toBeVisible();
    await page.evaluate(key => {
      localStorage.setItem(key, JSON.stringify({ step: "return", venue: "phoenix", index: "1",
        signature: "1".repeat(63) + "2", lastValidBlockHeight: 150 }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, receiptKey(ledger.multisig));
    await expect(page.getByTestId("s19-return-hold")).toHaveCount(0);
    const result = page.getByTestId("perps-result");
    await expect(result).toContainText("Awaiting confirmation");
    await page.reload();
    await expect(result).toContainText("only covers proposal creation");
    await expect(page.getByTestId("s19-idle-phoenix-0")).toBeVisible();
    await expect(page.getByTestId("s19-return-0")).toHaveCount(0);
    expect(ledger.stats.returnProbes).toEqual([1, 1]);
  } finally { await verify(); }
});

test("a nonmember cannot review a Phoenix margin return", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "funded", false, true);
  try {
    await go("positions");
    await expect(page.getByTestId("s19-idle-phoenix-0")).toContainText("proposal permission");
    await expect(page.getByTestId("s19-return-0")).toHaveCount(0);
    expect(ledger.stats.returnProbes).toEqual([0, 0]);
  } finally { await verify(); }
});

test("paired trader disagreement blocks close until the same owner can be read again", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "positions", true);
  try {
    await go("positions");
    const error = page.getByTestId("s19-error");
    await expect(error).toBeVisible();
    await expect(page.getByTestId("s19-venue-phoenix")).toHaveCount(0);
    expect(ledger.stats.disagreements).toBeGreaterThan(0);
    ledger.stats.mismatch = false;
    await error.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByTestId("s19-venue-phoenix").getByRole("button", { name: /Close .* for Vault/ })).toHaveCount(2);
  } finally { await verify(); }
});

for (const state of ["empty", "funded"] as const) {
  test(`a registered ${state} trader reaches the correct proposal review at 50%`, async ({ context, baseURL }) => {
    const { page, ledger, go, verify } = await preview(context, baseURL!, state);
    try {
      await go("hedge");
      await review(page, ledger);
      const order = page.getByTestId("s20-order");
      if (state === "empty") {
        await expect(order).toContainText("Transfer to Phoenix");
        await expect(order).toContainText("21.5 USDC");
        await expect(order).toContainText(ledger.trader);
        await expect(order).not.toContainText("Minimum price");
        await expect(page.getByTestId("s20-deposit-first")).toContainText("only deposits collateral");
      } else {
        await expect(order).toContainText("SOL short");
        await expect(order).toContainText(ledger.trader);
        await expect(order).toContainText("1 SOL short");
        await expect(order).toContainText("64.44 USD");
        await expect(order).toContainText("21.5 USDC");
        await expect(order).toContainText("50 bps");
        await expect(order).toContainText("0.022554 USD");
        await expect(page.getByTestId("s20-sign")).toContainText("existing shared Phoenix margin");
        await expect(order).not.toContainText("Transfer to Phoenix");
        await expect(page.getByTestId("s20-deposit-first")).toHaveCount(0);
      }
    } finally { await verify(); }
  });
}

test("two markets in one trader keep distinct close reviews", async ({ context, baseURL }) => {
  const { page, ledger, go, verify } = await preview(context, baseURL!, "positions");
  try {
    await go("positions");
    const section = page.getByTestId("s19-venue-phoenix");
    await expect(section).toContainText("Equity counts it once");
    for (const position of ledger.held) {
      const row = section.getByRole("row").filter({ hasText: position.symbol + "-PERP" });
      await row.getByRole("button", { name: "Close" }).click();
      const sheet = page.getByTestId("s19-close-sheet");
      await expect(sheet.locator('[data-kind="perp.close"]')).toHaveAttribute("data-account", ledger.trader);
      await expect(sheet).toContainText(`${position.sizeBase} ${position.symbol} · 100%`);
      await expect(sheet).toContainText(`${position.symbol}-PERP · ${position.side}`);
      await expect(sheet).toContainText(`${position.notionalUsd} USD`);
      if (position.closeFeeUsd) await expect(sheet).toContainText(`${position.closeFeeUsd} USD`);
      await expect(sheet).toContainText(ledger.vault);
      await expect(sheet).toContainText("Approval and execution are separate");
      await page.keyboard.press("Escape");
      await expect(sheet).not.toBeVisible();
    }
  } finally { await verify(); }
});
