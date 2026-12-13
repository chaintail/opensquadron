/** The built phone journey. See CHECKLIST.md for the remaining device-only checks. */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { approvePath, bootPhone, squadron } from "./wallet.ts";
import type { PhoneWallet } from "./wallet.ts";

async function frame(page: Page, screen: string) {
  const bounds = await page.evaluate(async () => {
    await document.fonts.ready;
    const small: string[] = [];
    const sel = 'button, a[href], [role="button"], [role="switch"], [role="tab"], select, textarea, input, summary';
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || style.visibility === "hidden" || (el as HTMLInputElement).type === "hidden") continue;
      const sizes = [{ width: box.width, height: box.height }];
      const label = el.closest("label");
      if (label && (el as HTMLInputElement).type === "checkbox") sizes.push(label.getBoundingClientRect());
      for (const part of ["::after", "::before"]) {
        const pseudo = getComputedStyle(el, part);
        if (pseudo.position === "absolute" && pseudo.content !== "none" && pseudo.pointerEvents !== "none") {
          sizes.push({ width: parseFloat(pseudo.width), height: parseFloat(pseudo.height) });
        }
      }
      if (!sizes.some(area => area.width >= 44 && area.height >= 44)) {
        const name = (el.dataset.testid || el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 52);
        small.push(`${el.tagName} ${name} ${sizes.map(s => s.width + "×" + s.height).join(" / ")}`);
      }
    }
    const doc = document.documentElement;
    return { width: doc.clientWidth, excess: doc.scrollWidth - doc.clientWidth, small };
  });
  expect(bounds, screen + " must fit the viewport with 44 px touch targets").toEqual({
    width: page.viewportSize()!.width, excess: 0, small: [],
  });
}

async function navigateToReview(page: Page, wallet: PhoneWallet) {
  // The recorded address is for display only. Add the multisig derived from the same fixture's
  // create key, with the ephemeral member, so S03 through S11 agree on one squadron and one voter.
  await page.goto("/squadrons");
  await page.getByTestId("s03-add").tap();
  await page.getByTestId("s03-add-paste").tap();
  await page.getByTestId("s03-input").fill(squadron);
  await expect(page.getByTestId("s03-preview")).toContainText(squadron);
  await page.getByTestId("s03-preview-add").tap();
  const row = page.getByTestId(`s03-row-${squadron}`);
  await expect(page.getByTestId(`s03-row-${squadron}-name`)).toBeVisible();
  await frame(page, "S03");
  await row.getByRole("link").tap();

  const base = `/s/${squadron}`;
  const active = base + "/proposals?tab=active";
  await expect(page).toHaveURL(base);
  await expect(page.getByTestId("s05-needs")).toBeVisible();
  await expect(page.getByTestId("s05-all-proposals")).toHaveAttribute("href", active);
  await frame(page, "S05");
  await page.getByTestId("s05-all-proposals").tap();

  await expect(page).toHaveURL(active);
  const proposal = page.getByTestId("s09-row-6");
  await expect(proposal).toHaveAttribute("data-state", "you");
  await frame(page, "S09");
  await proposal.tap();

  await expect(page).toHaveURL(base + "/proposals/6?tab=active");
  await expect(page.getByTestId("s10-title")).toContainText("SOL");
  await expect(page.getByTestId("s10-sim-tag")).toBeVisible();
  await expect(page.getByTestId("s10-endpoints")).toContainText("Accounts match");
  await expect(page.getByTestId("s10-dock")).toBeVisible();
  const approve = page.getByTestId("s10-approve");
  // Detail uses the recorded market snapshot. The signing world checks its own fresh mark.
  await expect(page.getByTestId("s10-price-gate")).toContainText("Current prices could not be verified");
  await expect(approve).toBeDisabled();
  await expect(page.getByTestId("s10-ack")).not.toBeChecked();
  await frame(page, "S10");
  await page.getByTestId("s10-ack").tap();
  await expect(approve).toBeEnabled();
  expect(await wallet.calls()).toBe(0);
  await approve.tap();
}

async function ready(page: Page, wallet: PhoneWallet, calls = 0) {
  await expect(page).toHaveURL(approvePath);
  const sheet = page.getByTestId("s11");
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("#6");
  await expect(sheet).toContainText("Close a short SOL-PERP position on Jupiter");
  await expect(page.getByTestId("s11-key")).toContainText(wallet.member.slice(0, 4));
  await expect(page.getByTestId("s11-rows")).toContainText("2 of 2 approvals");
  const hold = page.getByTestId("s11-hold");
  await expect(hold).toContainText("Hold to approve");
  await expect(hold).toBeEnabled();
  await frame(page, "S11 ready");
  const viewport = page.viewportSize()!;
  const box = (await sheet.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(box.height, "the ready sheet occupies at most 52% of the screen").toBeLessThanOrEqual(0.52 * viewport.height);
  const target = (await hold.boundingBox())!;
  expect(target.y + target.height / 2, "the hold belongs in thumb reach").toBeGreaterThanOrEqual(0.8 * viewport.height);
  const expand = page.getByTestId("s11-expand");
  const details = page.getByRole("region", { name: "Proposal details and warnings" });
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(expand).toHaveAttribute("aria-controls", (await details.getAttribute("id"))!);
  await expand.tap();
  await expect(expand).toHaveAttribute("aria-expanded", "true");
  const action = page.getByTestId("s11-action-0");
  await expect(action).toHaveAttribute("data-kind", "perp.close");
  await expect(action).toContainText("Size 241.85 USD");
  await expect(action).toContainText("Limit price 139.60 USD");
  await action.scrollIntoViewIfNeeded();
  await expect(action).toBeInViewport();
  await frame(page, "S11 expanded");
  await expand.tap();
  await expect(expand).toHaveAttribute("aria-expanded", "false");
  await expect(hold).toBeInViewport({ ratio: 1 });
  const tap = await hold.evaluateHandle(el => {
    const input: string[] = [];
    el.addEventListener("pointerdown", event => {
      if (event.isTrusted && event instanceof PointerEvent) input.push(event.pointerType);
    }, { capture: true, once: true });
    return input;
  });
  await hold.tap(); // A normal tap must never sign.
  expect(await tap.jsonValue()).toEqual(["touch"]);
  await tap.dispose();
  await expect(hold).toHaveAttribute("data-phase", "idle");
  expect(await wallet.calls()).toBe(calls);
}

async function holdAndLift(page: Page, wallet: PhoneWallet, count: number) {
  const button = page.getByTestId("s11-hold");
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport({ ratio: 1 });
  const input = page.context().browser()!.browserType().name() === "chromium" ? "touch" : "keyboard";
  // Capture the actual browser event, not the emulated viewport's advertised capabilities.
  const trace = await button.evaluateHandle(el => {
    const inputs: string[] = [];
    const clicks: string[] = [];
    const signal = new AbortController();
    const options = { signal: signal.signal, capture: true };
    el.addEventListener("pointerdown", e => {
      if (e.isTrusted && e instanceof PointerEvent) inputs.push(e.pointerType);
    }, options);
    el.addEventListener("keydown", e => {
      if (e.isTrusted && e instanceof KeyboardEvent && e.key === " ") inputs.push("keyboard");
    }, options);
    document.addEventListener("click", e => {
      if (e.target instanceof Element) clicks.push(e.target.closest("[data-testid]")?.getAttribute("data-testid") ?? "other");
    }, options);
    return () => {
      signal.abort();
      return { inputs, clicks };
    };
  });
  const session = input === "touch" ? await page.context().newCDPSession(page) : null;
  const b = (await button.boundingBox())!;
  if (session) {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }],
    });
  } else {
    await button.focus();
    await page.keyboard.down("Space");
  }
  try {
    await expect(button).toHaveAttribute("data-phase", "holding");
    expect(await wallet.calls()).toBe(count - 1);
    await expect(page.getByTestId("s11-wallet")).toContainText("Confirm in Phone test wallet");
  } finally {
    if (session) {
      // Release in place, including when Back has appeared under the finger.
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await session.detach();
    } else await page.keyboard.up("Space");
  }
  await wallet.inspect(count);
  const events = await trace.evaluate(read => read());
  await trace.dispose();
  expect(events.inputs).toEqual([input]);
  expect(events.clicks, "Lifting a completed hold must not activate Back").not.toContain("s11-back");
  await frame(page, "S11 wallet");
  await expect(page.getByTestId("s11-wallet")).toBeVisible();
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  expect(wallet.signed).toHaveLength(0);
}

async function confirm(page: Page, wallet: PhoneWallet, count: number) {
  wallet.answer(true);
  await expect(page.getByTestId("s11-result")).toContainText("Approved");
  await expect(page.getByTestId("s11-countdown")).toContainText(/Unlocks\sin\s(10:00|9:5\d)/);
  await expect(page.getByTestId("s11-formation")).toContainText(/2\sof\s2/);
  await expect(page.getByTestId("s11-explorer")).toHaveAttribute("href", new RegExp("/tx/" + wallet.signed[0]));
  await frame(page, "S11 approved");
  await page.getByTestId("s11-done").tap();
  await expect(page.getByTestId("s11")).toBeHidden();
  await expect(page.getByTestId("sign-dock-countdown")).toBeVisible();
  await expect(page.getByTestId("sign-execute")).toHaveCount(0);
  await wallet.finish(count);
}

test("S03 to S11 with one reviewed approval and release in place", async ({ page, baseURL }) => {
  const wallet = await bootPhone(page, baseURL!);
  await navigateToReview(page, wallet);
  await ready(page, wallet);
  await holdAndLift(page, wallet, 1);
  await confirm(page, wallet, 1);
});

test("wallet refusal preserves the reviewed proposal and requires another hold", async ({ page, baseURL }) => {
  const wallet = await bootPhone(page, baseURL!);
  await page.goto(approvePath);
  await ready(page, wallet);
  await holdAndLift(page, wallet, 1);
  wallet.answer(false);
  await expect(page.getByTestId("s11-result")).toContainText("Not sent");
  await expect(page.getByTestId("s11-error-line")).toHaveText("The wallet closed before signing.");
  await expect(page.getByTestId("s11-signature")).toHaveCount(0);
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  expect(wallet.signed).toHaveLength(0);
  await frame(page, "S11 refused");
  await page.getByTestId("s11-retry").tap();
  await ready(page, wallet, 1);
  await holdAndLift(page, wallet, 2);
  await confirm(page, wallet, 2);
});

test("a separate Back tap cancels the wallet request and ignores its late signature", async ({ page, baseURL }) => {
  const wallet = await bootPhone(page, baseURL!);
  await page.goto(approvePath);
  await ready(page, wallet);
  await holdAndLift(page, wallet, 1);
  await page.getByTestId("s11-back").tap();
  await expect(page.getByTestId("s11-wallet")).toHaveCount(0);
  await expect(page.getByTestId("s11-hold")).toBeVisible();
  // The wallet can still complete an in-flight request after Back. Its signed bytes
  // belong to the cancelled review and must not produce a pending or settled vote.
  wallet.answer(true);
  await expect(page.getByTestId("s11-hold")).toBeEnabled();
  await expect(page.getByTestId("s11-signature")).toHaveCount(0);
  await expect(page.getByTestId("s11-result")).toHaveCount(0);
  await page.getByTestId("s11").getByRole("button", { name: "Close", exact: true }).tap();
  await expect(page.getByTestId("sign-approve")).toBeEnabled();
  await expect(page.getByTestId("sign-dock-countdown")).toHaveCount(0);
  expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.sign.pending.")))).toBe(false);
  await wallet.finish(1);
});

test("disagreeing endpoint bytes leave no approval control or wallet prompt", async ({ page, baseURL }) => {
  const wallet = await bootPhone(page, baseURL!, true);
  await page.goto(approvePath);
  await expect(page.getByTestId("s11-blocked")).toContainText("Endpoints disagree");
  await expect(page.getByTestId("s11-hold")).toHaveCount(0);
  await frame(page, "S11 disagreement");
  await wallet.finish(0);
});
