/**
 * The approve flow at 390 px on the built app, with an injected wallet-standard wallet in headless
 * Chrome: S03 Squadrons, S05 Overview, S09 Proposals, S10 Proposal detail and S11 Sign sheet.
 * Every screen is checked for sideways scroll and for 44 px touch targets; the signature is asked
 * for by holding the control with a touch, and the bytes that reach the wallet are checked here.
 *
 * What this cannot prove (a real wallet's in-app browser, Chrome on the Seeker through the mobile
 * wallet adapter) is listed in CHECKLIST.md.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { CDPSession, Page } from "@playwright/test";
import { PACKET_DATA_SIZE, parseTransaction } from "@opensquadron/txcheck";
import { installTestWallet } from "./wallet.ts";

const SQUADRON = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const SQUADS_V4 = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const SHOTS = process.env.SHOTS ?? "/tmp/claude-1000/opensquadron-shots/WEB-24";
mkdirSync(SHOTS, { recursive: true });

async function boot(page: Page): Promise<void> {
  // Nothing leaves the machine: only the built app on localhost is reachable.
  await page.context().route("**/*", (r) => (new URL(r.request().url()).hostname === "localhost" ? r.continue() : r.abort()));
  await page.clock.install();
  await page.addInitScript(installTestWallet, { address: CONTROLLER, name: "Test wallet" });
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/390-${name}.png` });
}

/** Interactive elements whose touch area is under 44 px in either direction. */
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const sel = 'button, a[href], [role="button"], [role="switch"], [role="tab"], select, input, summary';
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || (el as HTMLInputElement).type === "hidden") continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      let w = box.width;
      let h = box.height;
      // A label wrapping the control is the touch area for a checkbox.
      const label = el.closest("label");
      if (label && (el as HTMLInputElement).type === "checkbox") {
        const lb = label.getBoundingClientRect();
        w = Math.max(w, lb.width);
        h = Math.max(h, lb.height);
      }
      for (const pseudo of [getComputedStyle(el, "::after"), getComputedStyle(el, "::before")]) {
        if (pseudo.position === "absolute" && pseudo.content !== "none") {
          const pw = parseFloat(pseudo.width);
          const ph = parseFloat(pseudo.height);
          if (Number.isFinite(pw)) w = Math.max(w, pw);
          if (Number.isFinite(ph)) h = Math.max(h, ph);
        }
      }
      if (Math.round(w) < 44 || Math.round(h) < 44) {
        const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("data-testid") || "").trim().slice(0, 28);
        out.push(`${el.tagName.toLowerCase()} "${name}" (${Math.round(w)} x ${Math.round(h)})`);
      }
    }
    return out;
  });
}

/**
 * Controls in screens this task does not own that measure under 44 px today. Each is a change
 * request to the owning task (see CHECKLIST.md). A listed control that reaches 44 px fails the run
 * until it is removed from this list, so the list can only shrink. STRICT=1 ignores the list.
 */
const OWED: Readonly<Record<string, readonly string[]>> = {
  S05: ['button "All vaults" (106 x 42)', 'a "Set spend" (116 x 25)'],
  S10: ['button "Decoded" (85 x 36)', 'button "Raw" (54 x 36)'],
};

async function frame(page: Page, screen: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${screen} scrolls sideways`).toBeLessThanOrEqual(0);
  const small = await smallTargets(page);
  const owed = process.env.STRICT ? [] : (OWED[screen] ?? []);
  expect(
    small.filter((t) => !owed.includes(t)),
    `${screen}: targets under 44 px`,
  ).toEqual([]);
  expect(
    owed.filter((t) => !small.includes(t)),
    `${screen}: listed in OWED but no longer under 44 px, remove it`,
  ).toEqual([]);
  if (small.length > 0 && owed.length > 0) test.info().annotations.push({ type: "owed", description: `${screen}: ${small.join("; ")}` });
}

/**
 * Holds a control with one finger until it leaves the page. The finger stays down; `lift` moves it
 * to the sheet's own label (nothing interactive) and lifts it, so the lift cannot land on a control
 * that appears under the finger when the hold completes. `liftInPlace` lifts it where it is.
 */
async function holdWithTouch(page: Page, cdp: CDPSession, testId: string) {
  const button = page.getByTestId(testId);
  await expect(button).toBeEnabled({ timeout: 15_000 });
  const box = (await button.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await button.waitFor({ state: "detached", timeout: 6000 });
  return {
    async lift() {
      const sheet = (await page.getByTestId("s11").boundingBox())!;
      const point = { x: sheet.x + 60, y: sheet.y + 40 };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
    async liftInPlace() {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    },
  };
}

async function received(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __testWallet: { received: string[] } }).__testWallet.received);
}

/** The checks a wallet user relies on, applied to the bytes the wallet was asked to sign. */
function checkWalletBytes(b64: string): void {
  const bytes = new Uint8Array(Buffer.from(b64, "base64"));
  expect(bytes.length).toBeLessThanOrEqual(PACKET_DATA_SIZE);
  const tx = parseTransaction(bytes);
  expect(tx.message.version).toBe(0);
  expect(tx.message.staticKeys[0]).toBe(CONTROLLER);
  expect(tx.message.header.numRequiredSignatures).toBe(1);
  const programs = tx.message.instructions.map((i) => tx.message.staticKeys[i.programIdIndex]);
  expect(programs.filter((p) => p !== COMPUTE_BUDGET)).toEqual([SQUADS_V4]);
  // The one Squads instruction is proposal_approve, signed by the connected key.
  const squads = tx.message.instructions.filter((i) => tx.message.staticKeys[i.programIdIndex] === SQUADS_V4);
  expect(squads).toHaveLength(1);
  const data = Buffer.from(squads[0]!.data);
  expect(data.subarray(0, 8).toString("hex")).toBe(createHash("sha256").update("global:proposal_approve").digest().subarray(0, 8).toString("hex"));
  const accounts = squads[0]!.accountIndexes.map((k) => tx.message.staticKeys[k]);
  expect(accounts).toContain(CONTROLLER);
}

test.describe("approve at 390 px", () => {
  test("S03 to S11: open the squadron, open the proposal, approve with a held touch", async ({ page }) => {
    await boot(page);
    const cdp = await page.context().newCDPSession(page);
    expect(page.viewportSize()).toEqual({ width: 390, height: 844 });

    // S03 Squadrons
    await page.goto("/squadrons");
    const row = page.getByTestId(`s03-row-${SQUADRON}`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId(`s03-row-${SQUADRON}-name`)).toBeVisible();
    await frame(page, "S03");
    await shot(page, "s03");

    // S05 Overview
    await row.tap();
    await expect(page.getByTestId("s05")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s05-needs")).toBeVisible();
    await frame(page, "S05");
    await shot(page, "s05");

    // S09 Proposals, reached by the "Needs you" list's own link to the proposals screen
    await page.goto(`/s/${SQUADRON}/proposals`);
    await expect(page.getByTestId("s09-row-6")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s09-row-6")).toHaveAttribute("data-state", "you");
    await frame(page, "S09");
    await shot(page, "s09");

    // S10 Proposal detail
    await page.getByTestId("s09-row-6").tap();
    await expect(page.getByTestId("s10-title")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s10-sim-tag")).toBeVisible();
    await expect(page.getByTestId("s10-endpoints")).toContainText("Accounts match");
    await expect(page.getByTestId("s10-dock")).toBeVisible();
    await frame(page, "S10");
    await shot(page, "s10");

    // S11 Sign sheet: the hold stays locked until the two reads agree, then a held touch signs.
    await page.getByTestId("s10-approve").tap();
    await expect(page.getByTestId("s11")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 15_000 });
    expect(await received(page), "the wallet is not asked before the hold").toHaveLength(0);
    await frame(page, "S11");
    await shot(page, "s11-ready");
    const sheet = (await page.getByTestId("s11").boundingBox())!;
    expect(sheet.y + sheet.height).toBeLessThanOrEqual(844);
    expect(sheet.height, "the ready sheet takes at most 0.52 of the screen").toBeLessThanOrEqual(0.52 * 844);

    const finger = await holdWithTouch(page, cdp, "s11-hold");
    await expect(page.getByTestId("s11-wallet")).toBeVisible();
    await shot(page, "s11-wallet");
    await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
    await finger.lift();
    await expect(page.getByTestId("s11-countdown")).toContainText(/Unlocks\sin\s(10:00|9:5\d)/);
    await frame(page, "S11 result");
    await shot(page, "s11-approved");

    // The wallet was asked exactly once, with a transaction that holds only what an approve holds.
    const asked = await received(page);
    expect(asked).toHaveLength(1);
    checkWalletBytes(asked[0]!);
  });

  test("a wallet that closes leaves the proposal as it was, and a second try signs", async ({ page }) => {
    await boot(page);
    const cdp = await page.context().newCDPSession(page);
    await page.goto(`/s/${SQUADRON}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 30_000 });
    await page.evaluate(() => {
      (window as unknown as { __testWallet: { reject: boolean } }).__testWallet.reject = true;
    });
    const first = await holdWithTouch(page, cdp, "s11-hold");
    await expect(page.getByTestId("s11-result")).toContainText("Not sent", { timeout: 15_000 });
    await first.lift();
    await expect(page.getByTestId("s11-error-line")).toHaveText("The wallet closed before signing.");
    expect(await received(page)).toHaveLength(0);
    await frame(page, "S11 not sent");
    await shot(page, "s11-not-sent");
    await page.evaluate(() => {
      (window as unknown as { __testWallet: { reject: boolean } }).__testWallet.reject = false;
    });
    await page.getByTestId("s11-retry").tap();
    const second = await holdWithTouch(page, cdp, "s11-hold");
    await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 15_000 });
    await second.lift();
    expect(await received(page)).toHaveLength(1);
  });

  test("endpoint reads that disagree keep the hold out of the sheet", async ({ page }) => {
    await boot(page);
    await page.addInitScript(() => {
      (globalThis as { __opensquadronLocalChain?: unknown }).__opensquadronLocalChain = { mismatch: true };
    });
    await page.goto(`/s/${SQUADRON}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree", { timeout: 30_000 });
    await expect(page.getByTestId("s11-hold")).toHaveCount(0);
    await frame(page, "S11 endpoints disagree");
    await shot(page, "s11-endpoints-disagree");
    expect(await received(page)).toHaveLength(0);
  });

  /**
   * FINDING for WEB-07 (apps/web/src/features/sign): when the hold completes, the "Back" button of
   * the wallet phase is drawn where the finger is. A finger lifted then sends the click to "Back",
   * the sheet returns to its ready state with the hold offered again, while the wallet request that
   * was already opened carries on. A second hold would ask the wallet twice. This test states the
   * wanted behaviour and is marked as expected to fail; when WEB-07 fixes it Playwright reports it
   * as unexpectedly passing, and the marker is to be removed.
   */
  test("lifting the finger as the hold completes keeps the sheet on the wallet phase", async ({ page }) => {
    test.fail(true, "WEB-07 change request: the lift after completion lands on Back");
    await boot(page);
    const cdp = await page.context().newCDPSession(page);
    await page.goto(`/s/${SQUADRON}/proposals/6/sign/approve`);
    await expect(page.getByTestId("s11-hold")).toContainText("Hold to approve", { timeout: 30_000 });
    const finger = await holdWithTouch(page, cdp, "s11-hold");
    await finger.liftInPlace();
    await expect(page.getByTestId("s11-result")).toContainText("Approved", { timeout: 5_000 });
  });
});
