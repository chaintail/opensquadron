/** Reusable keyboard and touch steps for the two local payment request rehearsals. */
import { expect, type Browser, type Locator, type Page } from "@playwright/test";
import { USDC } from "@opensquadron/testkit";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import type { Asset, RequestLedger } from "./requestLedger.ts";

const mint = USDC.toBase58();

export function user(browser: Browser, baseURL: string, touch: boolean) {
  return browser.newContext({
    baseURL, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block", isMobile: touch, hasTouch: touch,
    viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    permissions: ["clipboard-write", "clipboard-read"],
  });
}

export async function activate(control: Locator, touch: boolean) {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  if (touch) await control.tap();
  else await control.press("Enter");
}

export async function openSource(page: Page, run: RequestLedger, asset: Asset, touch: boolean) {
  const { chain, source } = run.ledger;
  const path = "/s/" + chain.multisig;
  if (asset === "USDC") {
    await page.goto(path + "/assets?vault=0");
    await activate(page.getByTestId("s06-open-" + mint), touch);
    await expect(page.getByTestId("s06-account-note-0")).toContainText("4 USDC in the associated account. 8 USDC held separately.");
    await activate(page.getByTestId("s06-detail-send-0"), touch);
    await expect(page.getByTestId("s07-source-breakdown")).toContainText(source.toBase58());
    await expect(page.getByTestId("s07-balance")).toContainText("4.00 USDC available");
  } else {
    await page.goto(path + "/send?vault=0&mint=SOL");
    await expect(page.getByTestId("s07-balance")).toContainText("SOL balance");
  }
  await expect(page.getByTestId("s07-recipient")).toBeEditable();
}

export async function paste(page: Page, text: string, touch: boolean) {
  // Transport only the copied plain text across the browser-context boundary.
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await activate(page.getByTestId("s07-paste"), touch);
}

export async function confirmation(page: Page, run: RequestLedger, asset: Asset, text: string, touch: boolean) {
  await paste(page, text, touch);
  const sheet = page.getByTestId("s07-request");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("Mainnet");
  await expect(sheet).toContainText(/approve and execute/i);
  await expect(page.getByTestId("s07-request-amount")).toHaveText(run.amount(asset) + " " + asset);
  await expect(page.getByTestId("s07-request-owner")).toHaveText(run.owner);
  if (asset === "USDC") {
    await expect(page.getByTestId("s07-request-mint")).toHaveText(mint);
    await expect(page.getByTestId("s07-request-source")).toHaveText(run.ledger.source.toBase58());
  } else {
    await expect(page.getByTestId("s07-request-mint")).toHaveCount(0);
    await expect(page.getByTestId("s07-request-source")).toHaveCount(0);
  }
  await expect(page.getByTestId("s07-recipient")).toHaveValue("");
  await expect(page.getByTestId("s07-amount")).toHaveValue("");
  await expect(page.getByTestId("s07-sign")).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
}

export async function review(page: Page, run: RequestLedger, asset: Asset, touch: boolean) {
  await activate(page.getByTestId("s07-request-copy"), touch);
  await expect(page.getByTestId("s07-request")).toHaveCount(0);
  await expect(page.getByTestId("s07-payment-origin")).toContainText("Solana Pay");
  await expect(page.getByTestId("s07-recipient")).toHaveValue(run.owner);
  await expect(page.getByTestId("s07-recipient-2")).toHaveCount(0);
  await expect(page.getByTestId("s07-amount")).toHaveValue(run.amount(asset));
  await expect(page.getByTestId("s07-amount")).toBeEditable();
  await expect(page.getByTestId("s07-memo")).toHaveValue("");
  await expect(page.getByTestId("s07-create")).toBeEnabled();
  await expect(page.getByTestId("s07-sign")).toHaveCount(0);
  await activate(page.getByTestId("s07-create"), touch);
  const payee = page.getByTestId("s07-review-recipient");
  await expect(payee).toHaveCount(1);
  await expect(payee).toContainText(run.owner);
  await expect(payee).toContainText(run.amount(asset) + " " + asset);
  await expect(page.getByTestId("s07-sign")).toContainText("Vault 0 · Mainnet");
  await expect(page.getByTestId("s07-sign")).toContainText(run.ledger.chain.vault);
  if (asset === "USDC") {
    await expect(payee).toContainText(run.destination.toBase58());
    await expect(page.getByTestId("s07-review-source")).toHaveText(run.ledger.source.toBase58());
    await expect(page.getByTestId("s07-review-mint")).toHaveText(mint);
  }
  await page.getByTestId("s07-hold").click({ trial: true });
  await assertNoHorizontalOverflow(page);
}
