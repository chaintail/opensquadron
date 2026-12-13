/** Run against a pinned local release preview and disposable paired ledger only. */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { USDC } from "@opensquadron/testkit";
import { assertNoHorizontalOverflow, holdToConfirm } from "../support/page.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { sourceBrowser } from "./sourceBrowser.ts";
import { initial, sourceLedger, type SourceLedger } from "./sourceLedger.ts";

test("paired reads withhold a stale source, frozen account, empty account or closed associated account", async ({ browser, baseURL }) => {
  const chain = await startRehearsalChain();
  let context: BrowserContext | undefined;
  try {
    const ledger = sourceLedger(chain);
    context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    const { state, read, tab } = await sourceBrowser(context, baseURL!, ledger);
    const { page, wallet } = await tab();
    const path = `/s/${chain.multisig}`;
    const selection = `${path}/send?vault=0&mint=${USDC.toBase58()}&network=mainnet-beta&source=`;
    const key = ledger.source.toBase58();
    const raw = chain.svm.getAccount(ledger.source)!;
    await page.goto(selection + ledger.other.toBase58());
    await expect(page.getByTestId("s07-missing")).toContainText("selected source account is unavailable");
    await expect(page.getByTestId("s07-amount")).toHaveCount(0);
    const before = read.map(row => row.source);
    chain.setSecondaryTamper(key);
    await page.goto(selection + key);
    await expect(page.getByTestId("s07-error")).toBeVisible();
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
    read.forEach((row, i) => expect(row.source).toBeGreaterThan(before[i]!));
    chain.setSecondaryTamper(null);
    for (const [condition, reason] of [["frozen", "account is frozen"], ["empty", "account is empty"],
        ["closed", "No funded associated account was found"]] as const) {
      const data = Buffer.from(raw.data);
      if (condition === "frozen") data[108] = 2;
      else data.writeBigUInt64LE(0n, 64);
      chain.svm.setAccount(ledger.source, { ...raw, data, lamports: condition === "closed" ? 0n : raw.lamports });
      await page.goto(path + "/assets?vault=0");
      await page.getByTestId("s06-open-" + USDC.toBase58()).click();
      await expect(page.getByTestId("s06-exact")).toHaveText(condition === "frozen" ? "12 USDC" : "8 USDC");
      await expect(page.getByTestId("s06-account-note-0")).toContainText(reason);
      await expect(page.getByTestId("s06-detail-send-0")).toHaveCount(0);
      await expect(page.getByTestId("s06-detail-swap-0")).toHaveCount(0);
      await page.goto(selection + key);
      await expect(page.getByTestId("s07-missing")).toContainText(reason);
      await expect(page.getByTestId("s07-amount")).toHaveCount(0);
      await expect(page.getByTestId("s07-create")).toHaveCount(0);
    }
    chain.svm.setAccount(ledger.source, raw);
    ledger.check(false);
    expect(state.attempts + state.requests + state.forbidden + state.errors + state.simulations).toBe(0);
    expect(wallet.signedSignatures).toHaveLength(0);
  } finally {
    try { await context?.close(); }
    finally { await chain.close(); }
  }
});

async function review(page: Page, ledger: SourceLedger, touch: boolean) {
  const { chain, source, recipients } = ledger;
  const asset = USDC.toBase58();
  const start = `/s/${chain.multisig}`;
  const send = `${start}/send?vault=0&mint=${asset}`;
  const pinned = `${send}&source=${source.toBase58()}&network=mainnet-beta`;
  await page.goto(start + "/assets?vault=0");
  const detail = page.getByTestId(`s06-open-${asset}`);
  if (touch) await detail.tap();
  else await detail.press("Enter");
  await expect(page.getByTestId("s06-exact")).toHaveText("12 USDC");
  await expect(page.getByTestId("s06-account-note-0")).toContainText("4 USDC in the associated account. 8 USDC held separately.");
  await expect(page.getByTestId("s06-associated-0")).toHaveText(source.toBase58());
  const swap = page.getByTestId("s06-detail-swap-0");
  await expect(swap).toHaveAccessibleName("Swap up to 4 USDC from the associated account in Vault 0");
  await expect(swap).toHaveAttribute("href", `${start}/swap?vault=0&from=${asset}&source=${source.toBase58()}&network=mainnet-beta`);
  const link = page.getByTestId("s06-detail-send-0");
  await expect(link).toHaveAttribute("href", pinned);
  if (touch) await link.tap();
  else await link.press("Enter");
  await expect(page.getByTestId("s07-balance")).toContainText("4.00 USDC available");
  await expect(page.getByTestId("s07-source-breakdown")).toContainText(source.toBase58());
  await page.getByTestId("s07-quick-max").click();
  await expect(page.getByTestId("s07-amount")).toHaveValue("4");
  for (const [i, recipient] of recipients.entries()) {
    if (i) await page.getByTestId("s07-add").click();
    const suffix = i ? "-2" : "";
    await page.getByTestId("s07-recipient" + suffix).fill(recipient.key.toBase58());
    await page.getByTestId("s07-amount" + suffix).fill(i ? "2.000001" : recipient.amount);
  }
  await expect(page.getByTestId("s07-create")).toBeDisabled();
  await page.getByTestId("s07-amount-2").fill(recipients[1]!.amount);
  await expect(page.getByTestId("s07-preview-after")).toContainText("0.999999 USDC");
  await expect.poll(async () => await page.getByTestId("s07-create").isEnabled() ? "ready" :
    page.locator('[data-testid="s07-stop"],[role="alert"]').allTextContents()).toBe("ready");
  await page.getByTestId("s07-create").click();
  await expect(page.getByTestId("s07-review-source")).toHaveText(source.toBase58());
  await expect(page.getByTestId("s07-review-balance")).toHaveText("4.00 USDC");
  const entries = page.getByTestId("s07-review-recipient");
  await expect(entries).toHaveCount(2);
  for (const [i, recipient] of recipients.entries()) {
    await expect(entries.nth(i)).toContainText(recipient.key.toBase58());
    await expect(entries.nth(i)).toContainText(recipient.amount);
  }
  await expect(page.getByTestId("s07-review-total")).toContainText("3.000001 USDC");
  await assertNoHorizontalOverflow(page);
  await page.getByTestId("s07-hold").click({ trial: true });
  ledger.check(false);
}

async function hold(page: Page, touch: boolean) {
  if (!touch) return holdToConfirm(page, "s07-hold");
  const button = page.getByTestId("s07-hold");
  const { x, y, width, height } = (await button.boundingBox())!;
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
    });
    try { await button.waitFor({ state: "detached", timeout: 8_000 }); }
    finally { await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
  } finally { await session.detach(); }
}

for (const change of [false, true]) test(change
  ? "390px • a one-unit source change at the wallet stops submission"
  : "desktop • recover the accepted two-payment proposal without a second signature", async ({ browser, baseURL }) => {
  const chain = await startRehearsalChain();
  let context: BrowserContext | undefined;
  try {
    const ledger = sourceLedger(chain);
    context = await browser.newContext({
      baseURL, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block",
      viewport: change ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: change, hasTouch: change,
    });
    const { state, read, tab } = await sourceBrowser(context, baseURL!, ledger);
    const { page, wallet } = await tab();
    const start = `/s/${chain.multisig}`;
    const receipt = "opensquadron.send.pending.v1:Mainnet:" + chain.multisig;
    await test.step("Only the 4 USDC associated balance is available from the 12 USDC holding", async () => {
      await review(page, ledger, change);
      for (const origin of read) expect(origin.source && origin.mint && origin.other).toBeGreaterThan(0);
      expect(state.attempts + state.requests + state.forbidden + state.errors).toBe(0);
      expect(state.simulations).toBeGreaterThan(0);
    });
    state.allowSign = true;
    state.allowWrite = !change;
    state.changeAtWallet = change;
    state.hideConfirmation = !change;
    await hold(page, change);
    await expect.poll(async () => wallet.signedSignatures.length ? "signed" : {
      attempts: state.attempts, notice: await page.locator("[role=alert]").allTextContents(),
    }).toEqual("signed");
    expect(wallet.signedSignatures).toHaveLength(1);
    if (change) {
      await expect(page.getByTestId("s07-sign-stopped")).toContainText(/changed|balance differs/i);
      await expect(page.getByTestId("s07-hold")).toHaveCount(0);
      expect(state.requests).toBe(0);
      expect(await page.evaluate(key => localStorage.getItem(key) === null, receipt)).toBe(true);
      ledger.check(false, initial + 1n);
    } else {
      await expect.poll(async () => state.hidden ? "interrupted" : {
        writes: state.requests, denied: state.forbidden, alerts: await page.locator("[role=alert]").allTextContents(),
      }).toEqual("interrupted");
      ledger.check(true);
      expect(state.writes.size).toBe(1);
      await page.close();
      const before = state.requests;
      state.allowWrite = state.allowSign = state.hideConfirmation = false;
      await test.step("The original receipt resolves in another tab with no new wallet or write request", async () => {
        const back = await tab(true);
        const fresh = back.page;
        await fresh.goto(start);
        await fresh.getByTestId("resume-send").click();
        const recovery = fresh.getByTestId("s07-recovery");
        await expect(recovery).toContainText("#" + ledger.index);
        const original = await fresh.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null"), receipt);
        expect(original?.signature === wallet.signedSignatures[0]).toBe(true);
        await recovery.getByRole("button", { name: "Check status" }).click();
        await expect(fresh).toHaveURL(new URL(start + "/proposals/" + ledger.index, baseURL).href);
        await expect(fresh.getByTestId("s10")).toHaveAttribute("data-status", "active");
        expect(await fresh.evaluate(key => localStorage.getItem(key) === null, receipt)).toBe(true);
        expect(back.wallet.signedSignatures).toHaveLength(0);
        expect(state.requests).toBe(before);
        for (const pair of read) expect(pair.returned).toBeGreaterThan(0);
        ledger.check(true);
      });
    }
    expect(state.attempts).toBe(1);
    expect(state.errors + state.forbidden).toBe(0);
    console.log("Account proof", JSON.stringify({ change, read, attempts: state.attempts, signatures: state.signatures.length,
      requests: state.requests, unique: state.writes.size, hidden: state.hidden, errors: state.errors, forbidden: state.forbidden }));
  } finally {
    try { await context?.close(); }
    finally { await chain.close(); }
  }
});
