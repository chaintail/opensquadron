/** Extra browser gates for the shared desktop and narrow layout, device signatures,
 * venue account proof and recovery. All RPC and wallet activity stays in local memory. */
import { expect, test, type Page } from "@playwright/test";
import { quote as quotePhoenix, phoenixTraderAddress } from "@opensquadron/venue-phoenix";
import { makeTraderAccount } from "@opensquadron/venue-phoenix/testing";
import { injectWallet } from "./wallet.ts";
import { ledgerData } from "../ledger.ts";
import { receiptKey } from "../engine/receipt.ts";
import { phoenixChain } from "../fixtures/phoenixChain.ts";

const pagePath = "/src/features/hedge/e2e/harness.html";
const member = ledgerData().snapshot.members[0]!.key;

test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => new URL(route.request().url()).hostname === "localhost" ? route.continue() : route.abort());
  await injectWallet(page, member);
});

async function hold(page: Page) {
  const button = page.getByTestId("s20-hold");
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.down("Space");
  await page.waitForTimeout(1400);
  await page.keyboard.up("Space");
}

async function fit(page: Page, selector: string) {
  const problems = await page.locator(selector).evaluate(root => {
    const failures: string[] = [];
    const report = (el: HTMLElement) => el.getAttribute("data-testid") ?? el.className ?? el.tagName;
    for (const el of root.querySelectorAll<HTMLElement>("button, input, .s20-kv > *, .s20-vc, .s20-plan, .s20-between, .s20-step, .s20-facts b, .s20-sc > *, .s20-res, .os-display")) {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height || el.closest("dialog:not([open])")) continue;
      const style = getComputedStyle(el);
      if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0 && style.display !== "inline") {
        failures.push(report(el) + " overflows (" + el.scrollWidth + "/" + el.clientWidth + ")");
      }
      if (el.matches("button:not(:disabled), input") && Math.min(rect.height, rect.width) < 40) {
        failures.push(report(el) + " target " + Math.round(rect.width) + "x" + Math.round(rect.height));
      }
      if (!el.closest(".s20-scs") && (rect.left < -1 || rect.right > innerWidth + 1)) failures.push(report(el) + " outside screen");
    }
    if (document.documentElement.scrollWidth > innerWidth + 1) failures.push("document");
    return failures;
  });
  expect(problems).toEqual([]);
}

test("narrow screen, large text, keyboard focus and high contrast", async ({ page }) => {
  await page.setViewportSize({ width: test.info().project.name === "phone" ? 320 : 390, height: 740 });
  await page.emulateMedia({ forcedColors: "active", reducedMotion: "reduce" });
  await page.goto(pagePath + "?theme=night");
  await expect(page.getByTestId("s20-create")).toBeEnabled();
  await page.addStyleTag({ content: ".s20 :is(button,dt,dd,.os-t-caption,.os-t-placard,.os-t-body) {font-size: 125% !important}" });
  await page.getByTestId("s20-ratio-input").press("ArrowLeft");
  await expect(page.getByTestId("s20-ratio-value")).toHaveText("49%");
  await fit(page, ".s20");
  await page.getByTestId("s20-create").click();
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  await fit(page, '[data-testid="s20-sign"] .s20-sign');
  await page.getByTestId("s20-hold").press("Space");
  expect(await page.evaluate(() => (window as any).__s20Signed.length)).toBe(0);
});

test("hosted display with a false balance cannot trigger a wallet", async ({ page }) => {
  await page.goto(pagePath + "?case=stale-balance&hosted");
  await page.getByTestId("s20-create").click();
  await expect(page.getByTestId("s20-sign-error")).toBeVisible();
  expect(await page.evaluate(() => (window as any).__s20Signed.length)).toBe(0);
});

test("preview stays read only and a bad wallet signature does not yield a receipt", async ({ page }) => {
  await page.goto(pagePath);
  await page.getByTestId("s20-exposure-edit").click();
  const field = page.getByRole("textbox", { name: /what-if/i });
  await field.fill("10");
  await field.press("Enter");
  await expect(page.getByTestId("s20-create")).toHaveCount(0);
  await page.getByRole("button", { name: "Reset", exact: true }).click();
  await page.evaluate(() => Object.assign(window, { __s20Corrupt: true }) && true);
  await page.getByTestId("s20-create").click();
  await hold(page);
  await expect(page.getByTestId("s20-sign-error")).toBeVisible();
  await expect(page.getByTestId("perps-result")).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.includes(".perps.")))).toBe(false);
});

test("a pending proposal can be checked after reload without another wallet or broadcast", async ({ page }) => {
  const mode = test.info().project.name === "phone" ? "&hosted" : "";
  await page.goto(pagePath + "?case=pending" + mode);
  await page.getByTestId("s20-create").click();
  await hold(page);
  await expect(page.getByTestId("perps-result")).toContainText("Awaiting confirmation");
  const entry = await page.evaluate(() => {
    const raw = localStorage.getItem(Object.keys(localStorage).find(k => k.includes(".perps."))!)!;
    const proof = JSON.parse(raw);
    if (proof.signature !== (window as any).__s20Pending) throw Error("Signature mismatch");
    return proof;
  });
  expect(Object.keys(entry).sort()).toEqual(["index", "lastValidBlockHeight", "signature", "step", "venue"]);
  await page.goto(pagePath + "?case=resume" + mode);
  await expect(page.getByTestId("perps-result")).toContainText("Awaiting confirmation");
  await page.evaluate(signature => { (window as any).__s20Resume = signature; }, entry.signature);
  await page.getByRole("button", { name: "Check status", exact: true }).click();
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #3 created");
  expect(await page.evaluate(() => [(window as any).__s20Signed.length, Boolean((window as any).__s20Pending)])).toEqual([0, false]);
});

test("network changes before and during proposal status never retire a pending hedge", async ({ page }) => {
  await page.goto(pagePath + "?case=pending");
  await page.getByTestId("s20-create").click();
  await page.evaluate(() => {
    const control = window as Window & { __s20Resume?: string; __s20Lookups?: number; wrongAt?: number };
    control.__s20Resume = "sent";
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input) === "https://test-vault-b.invalid" && (control.__s20Lookups ?? 0) >= (control.wrongAt ?? 1)) {
        return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init!.body)).id,
          result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
      }
      return original(input, init);
    };
  });
  await hold(page);
  const receipt = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.includes(".perps.")));
  const lookups = () => page.evaluate(() => (window as any).__s20Lookups as number);
  const status = page.getByTestId("perps-result");
  const check = status.getByRole("button", { name: "Check status", exact: true });
  await expect(status).toContainText("Awaiting confirmation");
  const saved = await receipt();
  expect(saved).toHaveLength(1);
  expect(await lookups()).toBe(1);
  await check.click();
  await expect(status).toContainText("different network");
  expect(await lookups()).toBe(1);
  await page.evaluate(() => { (window as any).wrongAt = 2; });
  await check.click();
  await expect.poll(lookups).toBe(2);
  await expect(status).toContainText("different network");
  expect(await receipt()).toEqual(saved);
  await page.evaluate(() => { (window as any).wrongAt = 99; });
  await check.click();
  await expect(status).toContainText("Proposal #3 created");
  expect(await receipt()).toEqual([]);
  expect(await page.evaluate(() => (window as any).__s20Signed.length)).toBe(1);
});

test("an unreadable receipt blocks review until reconciled", async ({ page }) => {
  const key = receiptKey(ledgerData().snapshot.multisig);
  await page.addInitScript(key => localStorage.setItem(key, "{"), key);
  await page.goto(pagePath + "?case=resume");
  await expect(page.getByText(/saved receipt is unreadable/)).toBeVisible();
  await expect(page.getByTestId("s20-create")).toBeDisabled();
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe("{");
  expect(await page.evaluate(() => (window as any).__s20Signed.length)).toBe(0);
});

test("a settings change during status cannot link an old proposal from another network", async ({ page }) => {
  const key = receiptKey(ledgerData().snapshot.multisig);
  const signature = "1".repeat(63) + "2";
  const saved = JSON.stringify({ signature, venue: "phoenix", step: "open", index: "3", lastValidBlockHeight: 100 });
  await page.addInitScript(({ key, saved }) => localStorage.setItem(key, saved), { key, saved });
  await page.goto(pagePath + "?case=resume");
  const notice = page.getByTestId("perps-result");
  await expect(notice).toContainText("Awaiting confirmation");
  await page.evaluate(signature => {
    const control = window as Window & { __s20Resume?: string; __s20Lookups?: number };
    control.__s20Resume = signature;
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (String(input) === "https://test-vault-b.invalid" && control.__s20Lookups) {
        window.fetch = original;
        const key = "opensquadron.settings.v1";
        const newValue = JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), network: "devnet" });
        localStorage.setItem(key, newValue);
        window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
        await new Promise(resolve => requestAnimationFrame(resolve));
      }
      return original(input, init);
    };
  }, signature);
  await notice.getByRole("button", { name: "Check status" }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => page.evaluate(async key => (await navigator.locks.query()).held?.some(lock => lock.name === key), key)).toBe(false);
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(saved);
  await expect(page.getByRole("button", { name: "Review proposal #3" })).toHaveCount(0);
  expect(await page.evaluate(() => [(window as any).__s20Signed.length, Boolean((window as any).__s20Pending)])).toEqual([0, false]);
});

test("Phoenix checks its trader before signing, in direct and hosted settings", async ({ page }) => {
  const phone = test.info().project.name === "phone";
  const { snapshot } = ledgerData(), vault = snapshot.vaults[0]!.address;
  const rpc = phoenixChain(snapshot, makeTraderAccount({
    authority: vault, address: phoenixTraderAddress(vault, 0, 0), collateralQuoteLots: phone ? 0n : 80_000_000n,
  }));
  const quote = await quotePhoenix({ rpc, now: Date.now() }, {
    notionalUsd: "6", collateralUsd: "10", maxSlippageBps: 50, symbol: "SOL", side: "short",
  });
  await page.exposeFunction("__s20PhoenixRead", (addresses: string[]) => rpc.readVerified(addresses));
  await page.addInitScript(mark => { (window as any).__s20PhoenixMark = mark; }, quote.expectedPrice);
  await page.goto(pagePath + (phone ? "?hosted&theme=night" : "?theme=day"));
  await page.getByTestId("s20-venue-phoenix-use").click();
  await expect(page.getByTestId("s20-create")).toBeEnabled();
  await expect(page.getByTestId("s20-result-venue")).toContainText("at Phoenix");
  await fit(page, ".s20");
  const dir = process.env.S20_PROOF_DIR;
  if (dir) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: dir + "/hedge-" + (phone ? "phone" : "desktop") + ".png", animations: "disabled" });
  }
  await page.getByTestId("s20-create").click();
  await expect(page.getByTestId("s20-hold")).toBeEnabled();
  await expect(page.getByTestId("s20-sign")).toContainText("Approval and execution are separate steps.");
  await expect(page.getByTestId("s20-order")).toContainText(phone ? "Transfer to Phoenix" : "SOL short");
  await fit(page, '[data-testid="s20-sign"] .s20-sign');
  if (dir) await page.screenshot({ path: dir + "/review-" + (phone ? "phone" : "desktop") + ".png", animations: "disabled" });
  await hold(page);
  await expect(page.getByTestId("perps-result")).toContainText("Proposal #3 created");
  await expect(page.getByTestId("perps-result")).toContainText(phone ? "collateral deposit" : "Phoenix short");
  expect(await page.evaluate(() => (window as any).__s20Signed.length)).toBe(1);
});

test("stale spot, future marks and stale carry never appear as current information", async ({ page }) => {
  for (const kase of ["old-source", "future-market"]) {
    await page.goto(pagePath + "?case=" + kase);
    await expect(page.getByText("Price expired. This is a preview.")).toBeVisible();
    await expect(page.getByTestId("s20-create")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Refresh", exact: true }).first()).toBeVisible();
  }
  await page.goto(pagePath + "?case=old-carry");
  await expect(page.getByTestId("s20-create")).toBeEnabled();
  await expect(page.getByTestId("s20-result-carry")).toHaveText("—");
});
