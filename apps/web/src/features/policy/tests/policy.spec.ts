/**
 * S23 Policy acceptance on the offline data set at 1280 x 800 and 390 x 844.
 * Targets come from docs/design/screens/cut23/S23-policy.md. The wallet is a wallet-standard test
 * wallet with a fixed Ed25519 key (harness.tsx).
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";

const HARNESS = "/src/features/policy/tests/harness.html";
const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= 900;

test.beforeEach(async ({ page }) => {
  await page.route((url) => !["localhost", "127.0.0.1"].includes(url.hostname), (route) => route.abort());
});

async function box(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

async function open(page: Page, state: string, extra = ""): Promise<void> {
  await page.goto(`${HARNESS}?state=${state}${extra}`);
  await expect(page.getByTestId("s23")).toBeVisible();
  if (state === "error") await expect(page.getByTestId("s23-error")).toBeVisible();
  else if (state !== "loading") await expect(page.getByTestId("s23")).not.toHaveAttribute("aria-busy", "true");
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** Wait until the sign sheet finishes rising and the hold button is enabled and stationary. */
async function settleHold(page: Page): Promise<Locator> {
  const btn = page.getByTestId("s23-hold");
  await expect(btn).toBeVisible();
  await expect(btn).toBeEnabled();
  await page.getByTestId("s23-sign-sheet").evaluate(async (dlg) => {
    await Promise.all(dlg.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined)));
    const target = dlg.querySelector<HTMLElement>('[data-testid="s23-hold"]');
    if (!target) return;
    let prev = target.getBoundingClientRect().top;
    for (let i = 0; i < 60; i++) {
      await new Promise<void>((r) => requestAnimationFrame(() => r()));
      const cur = target.getBoundingClientRect().top;
      if (Math.abs(cur - prev) < 0.5) break;
      prev = cur;
    }
  });
  await btn.scrollIntoViewIfNeeded();
  return btn;
}

async function signIn(page: Page, attempts = 1) {
  const action = page.getByTestId("s23-sign");
  await expect(action).toHaveText("Sign in to review");
  await action.click();
  const button = page.getByTestId("member-sign-hold");
  await expect(button).toBeEnabled();
  await button.scrollIntoViewIfNeeded();
  await button.focus();
  await page.keyboard.down("Space");
  try {
    await expect(page.getByTestId("member-sign-in")).toHaveCount(0);
  } finally {
    await page.keyboard.up("Space");
  }
  await expect(action).toHaveText(/^Review /);
  await expect(page.getByTestId("s23-sign-sheet")).toHaveCount(0);
  const counts = await page.evaluate(() => window.__s23.host.counters);
  expect(counts).toMatchObject({ sessionRequests: attempts, signedLogins: attempts, policyPrompts: 0, puts: 0, posts: 0, publicAuth: 0, violations: 0 });
}

async function review(page: Page) {
  await signIn(page);
  await page.getByTestId("s23-sign").click();
  await expect(page.getByTestId("s23-sign-sheet")).toBeVisible();
}

async function hold(page: Page): Promise<void> {
  const btn = await settleHold(page);
  const b = await box(btn);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  try {
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="s23-hold"]');
        const dlg = document.querySelector('[data-testid="s23-sign-sheet"]');
        return !el || el.getAttribute("data-phase") === "done" || dlg?.classList.contains("is-closing") === true;
      },
      undefined,
      { timeout: 5000 },
    );
  } finally {
    await page.mouse.up();
  }
}

test("two breaches lead; ten policy fields, four on-chain rows, in that order", async ({ page }) => {
  await open(page, "default");
  await expect(page.getByTestId("s23-summary")).toContainText("2 breaches");
  const policy = page.getByTestId("s23-group-policy");
  for (const id of ["monthlySpend", "runway", "singleAsset", "executionDiscount", "providerSpread", "poolImpact", "hedgeBand", "leverage", "agentMayPropose", "agentDailyProposals"]) {
    await expect(policy.locator(`[data-testid^="s23-rule-${id}"]`).first()).toBeVisible();
  }
  const chain = page.getByTestId("s23-group-onchain").locator('[data-testid^="s23-rule-"]');
  await expect(chain).toHaveCount(4);
  await expect(page.getByTestId("s23-rule-threshold")).toContainText("2 of 3");
  await expect(page.getByTestId("s23-rule-singleAsset-SOL")).toHaveAttribute("data-state", "breach");
  await expect(page.getByTestId("s23-rule-singleAsset-SOL")).toContainText("Breach");
  await expect(page.getByTestId("s23-rule-hedgeBand-SOL")).toContainText("SOL 35% hedged");
  await expect(page.getByTestId("s23-rule-runway")).toContainText("7.6 months");
  // groups in order, tags by group
  const g = await box(policy);
  const c = await box(page.getByTestId("s23-group-onchain"));
  expect(g.y).toBeLessThan(c.y);
  // Onyx Tag id="policy" uses tone "ink" and variant "dashed" (packages/ui-web tags.ts).
  await expect(policy.locator(".os-tag--ink.os-tag--dashed").first()).toHaveText("Policy");
  await expect(page.getByTestId("s23-rule-timeLock").locator(".os-tag--ink")).toHaveText("On-chain");
});

test("numeric targets: summary and first row on the screen, row heights, one filled button, columns", async ({ page }) => {
  await open(page, "default");
  const vh = page.viewportSize()!.height;
  const summary = await box(page.getByTestId("s23-summary"));
  const first = await box(page.getByTestId("s23-rule-monthlySpend"));
  const desktop = isDesktop(page);
  // Onyx desktop bar is layout.topBar (72 vs 60) and head buttons are layout.controlHeightSmall (48 vs 38).
  const desktopBarShift = (tokens.layout.topBar - 60) / vh;
  const desktopRowShift = (tokens.layout.topBar - 60 + tokens.layout.controlHeightSmall - 38) / vh;
  expect(summary.y / vh).toBeLessThanOrEqual(desktop ? 0.18 + desktopBarShift + 0.01 : 0.23);
  expect(first.y / vh).toBeLessThanOrEqual(desktop ? 0.3 + desktopRowShift + 0.01 : 0.34);
  for (const id of ["runway", "singleAsset-SOL", "leverage"]) {
    const r = await box(page.getByTestId(`s23-rule-${id}`));
    expect(r.height).toBeGreaterThanOrEqual((desktop ? 52 : 64) - 2);
  }
  // exactly one filled button in the view state
  await expect(page.locator(".s23 .os-btn--primary")).toHaveCount(1);
  if (desktop) {
    const main = await box(page.locator(".pl-main"));
    const side = await box(page.locator(".pl-side"));
    const total = main.width + side.width;
    expect(Math.abs(main.width / total - 0.62 / 1.0)).toBeLessThan(0.03);
    expect(side.x).toBeGreaterThan(main.x + main.width);
    const hedgeCur = await box(page.getByTestId("s23-rule-hedgeBand-SOL").locator(".pl-rule__cur"));
    const hedgeLim = await box(page.getByTestId("s23-rule-hedgeBand-SOL").locator(".pl-rule__lim"));
    expect(hedgeCur.x + hedgeCur.width).toBeLessThanOrEqual(hedgeLim.x);
    const spendRow = page.locator('[data-testid^="s23-rule-spendingLimit"]').first();
    const spendCur = await box(spendRow.locator(".pl-rule__cur"));
    const spendLim = await box(spendRow.locator(".pl-rule__lim"));
    expect(spendCur.x + spendCur.width).toBeLessThanOrEqual(spendLim.x);
  } else {
    // one column: the version card is last
    const v = await box(page.getByTestId("s23-version-card"));
    const o = await box(page.getByTestId("s23-group-onchain"));
    expect(v.y).toBeGreaterThan(o.y);
  }
});

test("price ages follow both clocks and the limit for each source", async ({ page }) => {
  const now = 1_796_385_604_000;
  await page.clock.setFixedTime(now);
  await open(page, "price-age");
  const source = (symbol: string) => page.getByTestId(`s23-price-${symbol}`).locator(".os-src");
  await expect(source("SOL")).toHaveText("Pyth 1 min");
  await expect(source("USDC")).toHaveText("Coingecko 2 min");
  await expect(source("OTK")).toHaveText("Coingecko time invalid");
  await page.clock.setFixedTime(now + 1);
  await expect(source("SOL")).toHaveText("Pyth 1 min old");
  await expect(source("USDC")).toHaveText("Coingecko 2 min old");
  await expect(source("OTK")).toHaveText("Coingecko time invalid");
});

test("the attribution sits directly under Prices used and links where the file says", async ({ page }) => {
  await open(page, "default");
  const prices = await box(page.getByTestId("s23-prices"));
  const attribution = page.getByTestId("s23-attribution");
  const a = await box(attribution);
  expect(a.y).toBeGreaterThanOrEqual(prices.y + prices.height);
  expect(a.y - (prices.y + prices.height)).toBeLessThan(40);
  await expect(attribution).toContainText("Powered by Coingecko API");
  const link = attribution.getByRole("link");
  await expect(link).toHaveAttribute("href", "https://www.coingecko.com/en/api/");
  await expect(link).toHaveAttribute("target", "_blank");
  expect((await box(link)).height).toBeGreaterThanOrEqual(44);
  await expect(page.locator('[data-testid^="s23-attribution"]')).toHaveCount(1);
  // the long-tail token shows mark beside liquidity value and the gap
  await expect(page.getByTestId("s23-tail-OTK")).toContainText("−16.7%");
  await expect(page.getByTestId("s23-price-SOL")).toContainText("Coingecko");
});

test("edit, sign with the injected wallet, reload: the same policy hash", async ({ page }) => {
  await open(page, "single", "&keep=1");
  const before = await page.getByTestId("s23-hash").getAttribute("data-hash");
  await page.getByTestId("s23-edit").click();
  await expect(page.locator(".s23 .os-btn--primary")).toHaveCount(1);
  await page.getByTestId("s23-field-maxSingleAssetPct").fill("85");
  await review(page);
  await expect(page.getByTestId("s23-hold")).toBeVisible();
  await hold(page);
  await expect(page.getByTestId("s23-toast")).toHaveText("Policy v4 is active");
  await expect(page.getByTestId("s23-version")).toHaveText("v4");
  const signed = await page.getByTestId("s23-hash").getAttribute("data-hash");
  expect(signed).toMatch(/^[0-9a-f]{64}$/);
  expect(signed).not.toBe(before);
  // the rows re-evaluate in place: SOL at 81% now holds against 85%
  await expect(page.getByTestId("s23-rule-singleAsset-SOL")).toHaveAttribute("data-state", "pass");
  // A one-signature squadron also breaches the two-voter floor.
  await expect(page.getByTestId("s23-rule-threshold")).toHaveAttribute("data-state", "breach");
  await expect(page.getByTestId("s23-summary")).toContainText("2 breaches");

  // The page's own address is the app's route, so a reload opens the test page again at its state, keeping what was stored.
  await page.goto(`${HARNESS}?state=single&keep=1`);
  await expect(page.getByTestId("s23")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s23-version")).toHaveText("v4");
  expect(await page.getByTestId("s23-hash").getAttribute("data-hash")).toBe(signed);
  await expect(page.getByTestId("s23-attribution")).toBeVisible();
});

test("a field error shows next to the field and nothing opens; Min above max says so", async ({ page }) => {
  await open(page, "default");
  await page.getByTestId("s23-edit").click();
  await page.getByTestId("s23-field-maxSingleAssetPct").fill("101");
  await page.getByTestId("s23-field-hedgeBand-SOL-min").fill("70");
  await page.getByTestId("s23-sign").click();
  await expect(page.getByTestId("s23-field-maxSingleAssetPct-error")).toHaveText("Enter a number from 1 to 100.");
  await expect(page.getByTestId("s23-field-hedgeBand-SOL-min-error")).toHaveText("Min is above max.");
  await expect(page.getByTestId("s23-hold")).toHaveCount(0);
  await page.getByTestId("s23-cancel").click();
  await expect(page.getByTestId("s23-rule-singleAsset-SOL")).toBeVisible();
});

test("a hold released early signs nothing", async ({ page }) => {
  await open(page, "default");
  await page.getByTestId("s23-edit").click();
  await review(page);
  const btn = await settleHold(page);
  const b = await box(btn);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  try {
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>('[data-testid="s23-hold"]');
      return el?.getAttribute("data-phase") === "holding" && Number(el.style.getPropertyValue("--os-p")) > 0.1;
    });
  } finally {
    await page.mouse.up();
  }
  await expect(btn).toHaveAttribute("data-phase", "idle");
  await expect(page.getByTestId("s23-toast")).toHaveCount(0);
  await expect(page.getByTestId("s23-version")).toHaveText("v3");
});

test("a refused wallet prompt says Not sent and offers Try again; the policy stays v3", async ({ page }) => {
  await open(page, "default", "&refuse=1");
  await page.getByTestId("s23-edit").click();
  await review(page);
  await hold(page);
  await expect(page.getByTestId("s23-sign-failed")).toContainText("Not sent");
  await expect(page.getByTestId("s23-sign-retry")).toBeVisible();
  await expect(page.getByTestId("s23-version")).toHaveText("v3");
});

test("an unavailable hosted agent offers retry without creating a policy", async ({ page }) => {
  await open(page, "unavailable");
  await expect(page.getByTestId("s23-error")).toContainText("This server doesn’t offer the hosted agent for this squadron.");
  await expect(page.getByTestId("s23-retry")).toBeVisible();
  for (const id of ["s23-empty", "s23-edit", "s23-sign", "s23-export"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
});

test("all rules hold, no policy, loading, error with retry", async ({ page }) => {
  await open(page, "allhold");
  await expect(page.getByTestId("s23-summary")).toContainText("All rules hold");
  await page.goto(`${HARNESS}?state=empty`);
  await expect(page.getByTestId("s23-empty")).toContainText("No policy");
  await expect(page.getByTestId("s23-empty")).toContainText("Set the rules the agent follows.");
  await expect(page.getByRole("button", { name: "Create policy" })).toHaveCount(1);

  await page.goto(`${HARNESS}?state=loading`);
  await expect(page.getByTestId("s23")).toHaveAttribute("aria-busy", "true");
  const screen = page.getByRole("region", { name: "Policy", exact: true });
  await expect(screen.getByRole("heading", { name: "Policy", level: 1 })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Loading policy rules" })).toHaveCount(1);
  expect(await screen.ariaSnapshot()).not.toMatch(/All rules hold|Checked|v0|\$|Vault|Coingecko|version|button|link/i);
  await expect(screen.locator(".pl-grid")).toHaveAttribute("inert", "");
  // the skeleton is the final layout: the same rows exist before the data
  await expect(page.locator('[data-testid^="s23-rule-"]').first()).toBeVisible();
  const heightLoading = (await box(page.getByTestId("s23-group-policy"))).height;
  await page.evaluate(() => window.__s23.release());
  await expect(page.getByTestId("s23")).not.toHaveAttribute("aria-busy", "true");
  const heightLoaded = (await box(page.getByTestId("s23-group-policy"))).height;
  // two rows are added for the second asset and the breach words; the policy rows themselves do not move
  expect(Math.abs(heightLoaded - heightLoading)).toBeLessThan(200);

  await page.goto(`${HARNESS}?state=error`);
  await expect(page.getByTestId("s23-error")).toContainText("Could not read the policy.");
  await expect(screen).not.toHaveAttribute("aria-busy", "true");
  await expect(screen.getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("s23-summary")).toHaveCount(0);
  await page.evaluate(() => window.__s23.recover());
  await page.getByTestId("s23-retry").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("s23-summary")).toContainText("2 breaches");
  await expect(page.getByTestId("s23-error")).toHaveCount(0);
  await expect(screen.getByRole("heading", { name: "Policy", level: 1 })).toBeFocused();
});

test("prices wait separately without announcing fabricated values or hiding ready rules", async ({ page }) => {
  await open(page, "prices-pending");
  const prices = page.getByTestId("s23-prices");
  await expect(prices.getByRole("status")).toHaveText("Loading prices…");
  await expect(prices.getByRole("list")).toHaveAttribute("aria-busy", "true");
  expect(await prices.ariaSnapshot()).not.toMatch(/SOL|\$|Pool|Coingecko/);
  await expect(prices).not.toContainText(/SOL|\$|Pool|Coingecko/);
  await expect(page.getByTestId("s23-summary")).toContainText("2 breaches");
  const edit = page.getByRole("button", { name: "Edit policy" });
  await edit.focus();
  await page.evaluate(() => window.__s23.release());
  await expect(prices.getByRole("status")).toHaveCount(0);
  await expect(prices.getByRole("list")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s23-price-SOL")).toContainText("Coingecko");
  await expect(edit).toBeFocused();
});

test("a paused refresh labels the previous rules without a current verdict", async ({ page, context }) => {
  await open(page, "allhold");
  await expect(page.getByTestId("s23-summary")).toContainText("All rules hold");
  await context.setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await page.evaluate(() => window.__s23.client.refetchQueries());
  await expect(page.getByTestId("s23-error")).toContainText("Offline");
  await expect(page.getByTestId("s23")).not.toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("s23-previous")).toContainText("Last verified rules");
  await expect(page.getByTestId("s23-summary")).toHaveCount(0);
  await expect(page.getByTestId("s23-edit")).toHaveCount(0);
  await context.setOffline(false);
  await expect(page.getByTestId("s23-error")).toHaveCount(0);
  await expect(page.getByTestId("s23-summary")).toContainText("All rules hold");
});

test("stale: the last read stays with the error line; watch only and non-members cannot edit", async ({ page }) => {
  await open(page, "default");
  await page.evaluate(() => window.__s23.failNow());
  await expect(page.getByTestId("s23-error")).toBeVisible();
  await expect(page.getByTestId("s23-rule-runway")).toBeVisible();
  await expect(page.getByTestId("s23-edit")).toHaveCount(0);

  await page.goto(`${HARNESS}?state=watch`);
  await expect(page.getByTestId("s23-why")).toContainText("Connect a wallet to edit");
  await expect(page.getByTestId("s23-edit")).toHaveCount(0);
  await expect(page.getByTestId("s23-export")).toBeVisible();

  await page.goto(`${HARNESS}?state=nonmember`);
  await expect(page.getByTestId("s23-why")).toContainText("Only voting members can sign a policy.");
  await expect(page.getByTestId("s23-edit")).toHaveCount(0);
});

test("agent on an older version, and an agent that can vote", async ({ page }) => {
  for (const [state, text] of [["agentold", "The last agent run used a different policy"], ["agentcurrent", "Last agent run used v3"]] as const) {
    await open(page, state);
    await expect(page.getByTestId("s23-agent-version")).toHaveCount(0);
    expect(await page.evaluate(() => window.__s23.host.counters.runReads)).toBe(0);
    await page.getByTestId("s23-edit").click();
    await signIn(page);
    await expect(page.getByTestId("s23-agent-version")).toHaveText(text);
    expect(await page.evaluate(() => window.__s23.host.counters.runReads)).toBe(1);
  }
  await page.goto(`${HARNESS}?state=wrongperm`);
  const row = page.getByTestId("s23-rule-agentPermission");
  await expect(row).toContainText("Can vote");
  await expect(row).toHaveAttribute("data-state", "breach");
  await expect(page.getByTestId("s23-summary")).toContainText("3 breaches");
});

test("export writes the stored policy as JSON", async ({ page }) => {
  await open(page, "default");
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("s23-export").click()]);
  expect(download.suggestedFilename()).toMatch(/^policy-v3-[0-9a-f]{8}\.json$/);
});

test("320 px reflow keeps rows on their lines", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await open(page, "default");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test("creation and a second human signature promote one exact version while the active policy stays visible", async ({ page }) => {
  await open(page, "default");
  const before = await page.getByTestId("s23-hash").getAttribute("data-hash");
  await page.getByTestId("s23-edit").click();
  await page.getByTestId("s23-field-maxSingleAssetPct").fill("85");
  await review(page);
  const sheet = page.getByTestId("s23-sign-sheet");
  await expect(sheet.getByTestId("s23-diff")).toContainText("60% → 85%");
  await expect(sheet).toContainText("2 voting signatures");
  const proof = await sheet.getByTestId("s23-message").textContent();
  const hash = await sheet.getByTestId("s23-sign-hash").getAttribute("data-hash");
  expect(proof).toContain(hash);
  await hold(page);
  await expect(page.getByTestId("s23-pending")).toContainText("1 of 2 signatures");
  await expect(page.getByTestId("s23-pending")).toContainText("You’ve signed");
  await expect(page.getByTestId("s23-pending-hash")).toHaveAttribute("data-hash", hash!);
  await expect(page.getByTestId("s23-hash")).toHaveAttribute("data-hash", before!);
  await expect(page.getByTestId("s23-version")).toHaveText("v3");
  await expect(page.getByTestId("s23-rule-singleAsset-SOL")).toHaveAttribute("data-state", "breach");
  await expect(page.getByTestId("s23-sign")).toHaveCount(0);
  expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({
    memberships: 4, puts: 1, posts: 0, policyPrompts: 1, publicAuth: 0, violations: 0, lastMessage: proof, lastHash: hash,
  });

  await open(page, "default", "&keep=1&actor=treasurer");
  await expect(page.getByTestId("s23-pending")).toContainText("Version 3 remains active");
  await expect(page.getByTestId("s23-edit")).toHaveCount(0);
  await review(page);
  await expect(sheet).toContainText("Co-sign policy");
  await expect(sheet.getByTestId("s23-sign-hash")).toHaveAttribute("data-hash", hash!);
  expect(await sheet.getByTestId("s23-message").textContent()).toBe(proof);
  await hold(page);
  await expect(page.getByTestId("s23-version")).toHaveText("v4");
  await expect(page.getByTestId("s23-active-count")).toContainText("2 of 2 signatures");
  await expect(page.getByTestId("s23-hash")).toHaveAttribute("data-hash", hash!);
  await expect(page.getByTestId("s23-pending")).toHaveCount(0);
  await expect(page.getByTestId("s23-rule-singleAsset-SOL")).toHaveAttribute("data-state", "pass");
  expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({
    memberships: 4, puts: 0, posts: 1, policyPrompts: 1, publicAuth: 0, violations: 0,
    payloadKeys: ["hash", "sig", "signedBy"], lastMessage: proof, lastHash: hash,
  });
});

test("a first policy remains pending without any active rules", async ({ page }) => {
  await open(page, "empty");
  await page.getByTestId("s23-edit").click();
  await review(page);
  await hold(page);
  await expect(page.getByTestId("s23-pending")).toContainText("v1 awaiting signatures");
  await expect(page.getByTestId("s23-pending")).toContainText("No policy is active yet");
  for (const id of ["s23-edit", "s23-sign", "s23-version", "s23-empty", "s23-summary"]) await expect(page.getByTestId(id)).toHaveCount(0);
});

test("expired, unverified, inconsistent or altered pending versions never reach a wallet", async ({ page }) => {
  for (const state of ["expired", "unverified", "duplicate", "tampered", "pending-version"]) {
    await open(page, state, "&actor=treasurer");
    if (state === "expired" || state === "unverified") await expect(page.getByTestId("s23-pending")).toContainText("v4 " + state);
    else await expect(page.getByTestId("s23-error")).toBeVisible();
    for (const id of ["s23-edit", "s23-sign", "member-sign-in"]) await expect(page.getByTestId(id)).toHaveCount(0);
    expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({ signedLogins: 0, policyPrompts: 0, publicAuth: 0 });
  }
});

test("no service, no human vote and custom servers stay read-only without a login prompt", async ({ page }) => {
  for (const state of ["unset", "no-vote", "mixed", "custom"]) {
    await open(page, state);
    if (state === "unset") await expect(page.getByTestId("s23-error")).toContainText("No server");
    else {
      await expect(page.getByTestId("s23-version")).toHaveText("v3");
      await expect(page.getByTestId("s23-why")).toContainText(state === "no-vote" ? "voting members" : "custom servers");
    }
    for (const id of ["s23-edit", "s23-sign", "member-sign-in"]) await expect(page.getByTestId(id)).toHaveCount(0);
    expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({ sessionRequests: 0, policyPrompts: 0, violations: 0 });
  }
});

test("ticker text cannot turn OTK into a stablecoin", async ({ page }) => {
  await open(page, "spoof");
  await expect(page.getByTestId("s23-tail-OTK")).toContainText("−16.7%");
  await expect(page.getByTestId("s23-price-USDC")).toHaveCount(1);
});

test("sign-in refusal cannot submit a policy or silently start an authorization", async ({ page }) => {
  await open(page, "default", "&decline-login=1");
  await page.getByTestId("s23-edit").click();
  await page.getByTestId("s23-sign").click();
  const button = page.getByTestId("member-sign-hold");
  await expect(button).toBeEnabled();
  await button.focus();
  await page.keyboard.down("Space");
  try {
    await expect(page.getByTestId("member-sign-in").getByRole("alert")).toBeVisible();
  } finally { await page.keyboard.up("Space"); }
  await expect(page.getByTestId("s23-sign-sheet")).toHaveCount(0);
  expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({ signedLogins: 1, sessionRequests: 0, policyPrompts: 0, puts: 0, posts: 0 });
});

for (const [fault, text] of [
  ["membership", "membership changed"],
  ["mismatch", "two RPC providers"],
  ["genesis", "different network"],
  ["replace", "membership changed"],
  ["failed", "confirm the policy"],
  ["forged", "didn’t verify"],
  ["conflict", "signatures changed"],
  ["server", "didn’t confirm the result"],
  ["echo", "didn’t confirm the result"],
] as const) {
  test("blocks or safely reports a policy request with " + fault, async ({ page }) => {
    await open(page, "default");
    await page.getByTestId("s23-edit").click();
    await review(page);
    await page.evaluate(async (f) => {
      if (f === "replace") await window.__s23.host.replace();
      else window.__s23.host.setFault(f);
    }, fault);
    await hold(page);
    await expect(page.getByTestId("s23-sign-failed")).toContainText(text);
    const submitted = ["conflict", "server", "echo"].includes(fault);
    expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({
      puts: submitted ? 1 : 0, posts: 0, publicAuth: 0, violations: 0,
      policyPrompts: submitted || fault === "forged" ? 1 : 0,
    });
    await expect(page.getByTestId("s23-toast")).toHaveCount(0);
    await expect(page.getByTestId("s23-version")).toHaveText("v3");
    if (fault === "echo" || fault === "replace") {
      await page.getByTestId("s23-sign-retry").click();
      await expect(page.getByTestId("s23-pending")).toBeVisible();
      await expect(page.getByTestId("s23-edit")).toHaveCount(0);
    }
  });
}

for (const change of ["replacement", "changed-votes", "disconnected", "reconnected", "network", "expired"] as const) {
  test("no signature is delivered after the wallet opens and the session becomes " + change, async ({ page }) => {
    const now = 1_796_385_604_000;
    if (change === "expired") await page.clock.setFixedTime(now);
    await open(page, "pending", "&actor=treasurer");
    await review(page);
    await page.evaluate(() => window.__s23.host.setFault("hold"));
    await hold(page);
    await page.waitForFunction(() => window.__s23.host.counters.policyPrompts === 1);
    if (change === "expired") await page.clock.setFixedTime(now + 5 * 60_000);
    await page.evaluate(async value => {
      const { host, disconnect } = window.__s23;
      if (value === "replacement") await host.replace();
      if (value === "changed-votes") host.setFault("membership");
      if (value === "network") {
        const key = "opensquadron.settings.v1";
        localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), network: "devnet" }));
      }
      if (value === "disconnected" || value === "reconnected") disconnect();
      if (value === "reconnected") window.__s23.reconnect();
      host.release();
    }, change);
    if (change === "disconnected" || change === "reconnected" || change === "expired") {
      await expect(page.getByTestId("s23-sign-sheet")).toHaveCount(0);
      if (change === "expired") await expect(page.getByTestId("s23-sign")).toHaveText("Sign in to review");
    } else await expect(page.getByTestId("s23-sign-failed")).toBeVisible();
    expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({ puts: 0, posts: 0, policyPrompts: 1, violations: 0 });
    await expect(page.getByTestId("s23-version")).toHaveText("v3");
  });
}

test("an interrupted policy hold leaves the same account a clear path to a fresh sign-in", async ({ page }) => {
  await open(page, "pending", "&actor=treasurer");
  await review(page);
  const button = await settleHold(page);
  await button.focus();
  await page.keyboard.down("Space");
  try {
    await page.evaluate(() => { window.__s23.disconnect(); window.__s23.reconnect(); });
    await expect(page.getByTestId("s23-sign-sheet")).toHaveCount(0);
  } finally { await page.keyboard.up("Space"); }
  await expect(page.getByTestId("s23-version")).toHaveText("v3");
  const sign = page.getByTestId("s23-sign");
  await expect(sign).toHaveText("Sign in to review");
  const toast = page.getByTestId("s23-toast");
  await expect(toast).toContainText("Your sign-in ended");
  await expect(toast).toBeInViewport({ ratio: 1 });
  if (!isDesktop(page)) {
    const notice = await box(toast);
    expect(notice.y + notice.height).toBeLessThanOrEqual((await box(sign)).y);
  }
  expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({ policyPrompts: 0, puts: 0, posts: 0 });
  await signIn(page, 2);
  await sign.click();
  await hold(page);
  await expect(page.getByTestId("s23-version")).toHaveText("v4");
  expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({ signedLogins: 2, policyPrompts: 1, puts: 0, posts: 1 });
  await expect(toast).toHaveText("Policy v4 is active");
  await expect(toast).toHaveCount(0, { timeout: 6_000 });
});

test("a revoked grant cannot retry a write without a new sign-in and review", async ({ page }) => {
  await open(page, "default");
  await page.getByTestId("s23-edit").click();
  await review(page);
  await page.evaluate(() => window.__s23.host.setFault("refused"));
  await hold(page);
  await expect(page.getByTestId("s23-sign-sheet")).toHaveCount(0);
  await expect(page.getByTestId("s23-sign")).toHaveText("Sign in to review");
  await expect(page.getByTestId("s23-version")).toHaveText("v3");
  expect(await page.evaluate(() => window.__s23.host.counters)).toMatchObject({
    sessionRequests: 1, policyPrompts: 1, puts: 1, posts: 0, violations: 0,
  });
});

test("a remembered active version prevents a later missing policy from enabling a replacement", async ({ page }) => {
  await open(page, "default");
  await expect(page.getByTestId("s23-version")).toHaveText("v3");
  await page.evaluate(() => localStorage.removeItem("s23.local-policy.tests"));
  await open(page, "empty", "&keep=1");
  await expect(page.getByTestId("s23-error")).toContainText("previously verified");
  await expect(page.getByTestId("s23-edit")).toHaveCount(0);
  await expect(page.getByTestId("s23-empty")).toHaveCount(0);
});

test("unpriced balances do not show a cached liquidity estimate and repricing uses the displayed quote", async ({ page }) => {
  await open(page, "missing-price");
  await expect(page.getByTestId("s23-price-OTK")).toContainText("Price unavailable");
  await expect(page.getByTestId("s23-tail-OTK")).toHaveCount(0);
  await open(page, "repriced");
  await expect(page.getByTestId("s23-price-OTK")).toContainText("$0.2000");
  await expect(page.getByTestId("s23-tail-OTK")).toContainText("$10,000");
  await expect(page.getByTestId("s23-tail-OTK")).toContainText("−9.1%");
});
