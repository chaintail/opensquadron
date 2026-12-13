/** Paired production UI journeys. The desktop path holds eight separate configuration actions. */
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { clock, limitBrowser, type LimitBrowser } from "./limitBrowser.ts";
import { cap, limitLedger, raw, type Change, type Step } from "./limitLedger.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";

const label = "Supplies manager", payee = "Stationery vendor";
const base = (user: LimitBrowser) => "/s/" + user.run.chain.multisig;
const path = (user: LimitBrowser, change: Change) => base(user) + "/proposals/" + user.run.index(change);

async function contains(row: Locator, expected: string[]) {
  await expect(row).toBeVisible();
  for (const text of expected) await expect(row).toContainText(text);
}

async function members(user: LimitBrowser, active: boolean) {
  const { page, run } = user;
  await page.goto(base(user) + "/members");
  await expect(page.getByTestId("s12-member-" + user.wallet.address + "-you")).toBeVisible();
  await expect(page.getByTestId("s12-timelock")).toContainText("60 s");
  const spending = page.getByTestId("s12-spending-limits");
  const spender = page.getByTestId("s12-member-" + run.spender.toBase58());
  if (active) {
    await contains(page.getByTestId("s12-limit-0"), [cap + " SOL", "every 7 days", "Vault 0"]);
    await expect(spender).toContainText("spend without a vote");
    await expect(spending).toContainText("without a vote or the time lock");
  } else {
    await expect(spending).toContainText("No spending limits are set");
    await expect(spender).not.toContainText("spend without a vote");
  }
}

async function current(user: LimitBrowser, active: boolean) {
  const { page, run } = user;
  await expect(page.getByTestId("s31")).toHaveAttribute("data-state", "ready");
  await expect(page.getByTestId("s31-add")).toBeEnabled();
  if (active) {
    const card = page.getByTestId("s31-limit-0");
    await contains(card, ["Vault 0", "every 7 days", cap + " SOL", "Recorded remaining", "Membership stays the same"]);
    await expect(card.getByText(cap + " SOL", { exact: true })).toHaveCount(2);
    await expect(page.getByTestId("s31-limit-1")).toHaveCount(0);
    await expect(page.getByTestId("s31-address-0")).toHaveText(run.address().toBase58());
    await expect(page.getByTestId("s31-spenders-0")).toContainText(run.spender.toBase58());
    await expect(page.getByTestId("s31-recipients-0")).toContainText(run.recipient.toBase58());
    await expect(card).not.toContainText("Any address");
    const keys = page.getByTestId("s31-keys-0");
    await keys.locator("summary").press("Enter");
    await contains(keys, [run.chain.vault, "604,800 seconds", "Native SOL", raw + " lamports per cap"]);
    await keys.locator("summary").press("Enter");
  } else {
    await expect(page.getByTestId("s31-empty")).toContainText("No spending limits");
    await expect(page.locator("article.s31-limit")).toHaveCount(0);
    await expect(page.getByTestId("s31-search")).toHaveCount(0);
  }
  run.checkLimit(active);
  await assertNoHorizontalOverflow(page);
}

async function openLimits(user: LimitBrowser, active: boolean, touch = false) {
  await members(user, active);
  const link = user.page.getByTestId("s12-limits-link");
  if (touch) await link.tap();
  else await link.press("Enter");
  await current(user, active);
}

async function reviewCreate(user: LimitBrowser, change: Change) {
  const { run, page } = user;
  const row = page.getByTestId("wc-sign-action-0");
  await contains(row, [cap + " SOL", raw + " lamports", "every 7 days", "Vault 0",
    run.chain.vault, run.spender.toBase58(), run.recipient.toBase58()]);
  if (change === "remove") await expect(row).toContainText(run.address().toBase58());
  await expect(row).not.toContainText(label);
  await expect(row).not.toContainText(payee);
  await expect(page.getByTestId("wc-sign-action-1")).toHaveCount(0);
  await contains(page.getByTestId("wc-cost"), [run.creator.toBase58(), "Two endpoints simulated the proposal"]);
  await expect(page.getByTestId("wc-hold")).toBeEnabled();
}

async function propose(user: LimitBrowser, touch = false) {
  const { page, run } = user;
  await openLimits(user, false, touch);
  const start = page.getByTestId("s31-add");
  if (touch) await start.tap();
  else await start.press("Enter");
  await expect(page.getByTestId("s31-vault")).toHaveValue("0");
  await expect(page.getByTestId("s31-token")).toHaveValue("SOL");
  await page.getByTestId("s31-amount").fill(cap);
  await expect(page.getByTestId("s31-units")).toHaveText(raw + " lamports");
  await page.getByTestId("s31-period").selectOption("week");
  await page.getByTestId("s31-member-" + run.spender.toBase58()).check();
  await expect(page.getByTestId("s31-unrestricted")).not.toBeChecked();
  const review = page.getByTestId("s31-review");
  await expect(review).toBeDisabled();
  await page.getByTestId("s31-destinations").fill(run.recipient.toBase58());
  await contains(page.getByTestId("s31-form"), ["1 approved recipient", "2 approvals", "60 s wait"]);
  if (touch) await review.tap();
  else await review.press("Enter");
  await reviewCreate(user, "add");
  expect(user.stats.attempts + user.stats.broadcasts).toBe(0);
  run.unchanged();
}

async function saveNames(user: LimitBrowser) {
  const { page, run } = user;
  await page.goto("/addressbook");
  await expect(page.getByTestId("ab-scope")).toContainText("Mainnet · Wallet");
  for (const [name, key] of [[label, run.spender], [payee, run.recipient]] as const) {
    await page.getByTestId("ab-label").fill(name);
    await page.getByTestId("ab-address").fill(key.toBase58());
    await page.getByTestId("ab-submit").press("Enter");
    await expect(page.getByTestId("ab-row").filter({ hasText: name })).toHaveCount(1);
  }
}

async function findAndRemove(user: LimitBrowser) {
  const { page, run } = user;
  const before = user.stats.attempts;
  await page.getByRole("button", { name: "Find a key" }).press("Enter");
  const field = page.getByTestId("s31-search");
  await field.fill(run.recipient.toBase58());
  await expect(page.getByTestId("s31-count")).toContainText("Spender on 0 · Named recipient on 1");
  await page.getByTestId("s31-filter").selectOption("spend");
  await expect(page.getByTestId("s31-no-matches")).toBeVisible();
  await field.fill(label.toUpperCase());
  await contains(page.getByTestId("s31-spenders-0"), [label, run.spender.toBase58(), "Match"]);
  await expect(page.getByTestId("s31-count")).toContainText("Spender on 1 · Named recipient on 0");
  await page.getByTestId("s31-filter").selectOption("receive");
  await field.fill(payee);
  await contains(page.getByTestId("s31-recipients-0"), [payee, run.recipient.toBase58(), "Match"]);
  const remove = page.getByTestId("s31-remove-0");
  await expect(remove).toHaveAccessibleName(new RegExp(run.address().toBase58()));
  await remove.press("Enter");
  await reviewCreate(user, "remove");
  expect(user.stats.attempts).toBe(before);
  run.checkLimit(true);
}

async function reviewDecision(user: LimitBrowser, change: Change, step: Exclude<Step, "create">) {
  const { page, run } = user;
  const before = user.stats.attempts;
  const execute = step === "execute";
  await expect(page.getByTestId("s10")).toHaveAttribute("data-status", execute ? "approved" : "active");
  const terms = [cap + " SOL per week from vault 0", run.spender.toBase58(), run.recipient.toBase58()];
  if (change === "remove") terms.push(run.address().toBase58());
  await contains(page.getByTestId("s10-actions"), [change === "add" ? "Add a spending limit" : "Remove a spending limit", ...terms]);
  const decision = page.getByTestId(execute ? "s10-execute" : "s10-approve");
  if (!execute) {
    await expect(decision).toBeDisabled();
    await page.getByTestId("s10-ack").check();
  }
  await expect(decision).toBeEnabled();
  await decision.press("Enter");
  const review = page.getByTestId("s11-action-0");
  await expect(review).toHaveAttribute("data-kind", "config");
  await contains(review, terms);
  await expect(page.getByTestId("s11-action-1")).toHaveCount(0);
  await expect(review).not.toContainText(label);
  await expect(review).not.toContainText(payee);
  if (change === "add") await contains(page.getByTestId("s11-access"), ["Spend directly", run.spender.toBase58()]);
  await expect(page.getByTestId("s11-flag-config")).toBeVisible();
  await expect(page.getByTestId("s11-hold")).toBeDisabled();
  await page.getByTestId("s11-ack").check();
  expect(user.stats.attempts).toBe(before);
  await user.sign(change, step);
}

async function lifecycle(first: LimitBrowser, second: LimitBrowser, change: Change) {
  const { run } = first;
  const active = change === "remove";
  await test.step("Create without voting and check the first approval independently", async () => {
    await first.sign(change, "create");
    await reviewDecision(first, change, "first");
    await openLimits(first, active);
  });
  await test.step("Independently review, approve, then check that the time lock still prevents execution", async () => {
    await second.page.goto(path(second, change));
    await reviewDecision(second, change, "second");
    await second.page.goto(path(second, change));
    await expect(second.page.getByTestId("s10-countdown")).toBeVisible();
    await expect(second.page.getByTestId("s10-execute")).toHaveCount(0);
    const { status } = run.check(change, "second");
    expect(status.__kind).toBe("Approved");
    if (status.__kind !== "Approved") throw new Error("Missing approval timestamp");
    expect(run.chain.svm.getClock().unixTimestamp - BigInt(status.timestamp.toString())).toBe(1n);
  });
  await test.step("Release the delay, execute, and refresh the other wallet’s still-open limits page", async () => {
    run.chain.advanceClock({ secs: 65n, slots: 165n });
    await second.page.clock.setSystemTime(clock(run));
    await second.page.reload();
    await reviewDecision(second, change, "execute");
    await first.page.clock.setSystemTime(clock(run));
    await first.page.getByTestId("s31").getByRole("button", { name: "Refresh", exact: true }).press("Enter");
    await current(first, !active);
    await openLimits(second, !active);
    if (!active) {
      await expect(second.page.getByTestId("s31-limit-0")).not.toContainText(label);
      await second.page.getByTestId("s31-mine").click();
      await expect(second.page.getByTestId("s31-search")).toHaveValue(run.spender.toBase58());
      await expect(second.page.getByTestId("s31-spenders-0")).toContainText("My wallet");
      await expect(second.page.getByTestId("s31-count")).toContainText("Spender on 1 · Named recipient on 0");
    }
  });
  return record(second, change);
}

async function record(user: LimitBrowser, change: Change) {
  const { page } = user;
  await page.goto(path(user, change));
  await expect(page.getByTestId("s10")).toHaveAttribute("data-status", "executed");
  for (const id of ["s10-approve", "s10-execute", "s10-cancel", "s10-reject"]) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  const history = page.getByTestId("s10-actions");
  await expect(history).toContainText(change === "add" ? "Add a spending limit" : "Remove a spending limit");
  await assertNoHorizontalOverflow(page);
  return history.innerText();
}

test("390px touch • stop after a wallet reply when endpoints diverge, recover with new review", async ({ browser, baseURL }) => {
  const chain = await startRehearsalChain();
  let context: BrowserContext | undefined;
  try {
    const run = limitLedger(chain);
    context = await browser.newContext({ baseURL, serviceWorkers: "block", isMobile: true, hasTouch: true,
      viewport: { width: 390, height: 844 } });
    const first = await limitBrowser(context, baseURL!, run, "creator");
    await propose(first, true);
    await first.sign("add", "create", true, true);
    expect(await first.page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.members.pending.")))).toBe(false);
    await first.page.getByTestId("wc-sign-retry").tap();
    await reviewCreate(first, "add");
    expect(first.stats.broadcasts).toBe(0);
    await first.sign("add", "create", true);
    await expect(first.page.getByTestId("s10")).toHaveAttribute("data-status", "active");
    expect(first.stats.attempts).toBe(2);
    expect(first.stats.writes.size).toBe(1);
  } finally {
    try { await context?.close(); }
    finally { await chain.close(); }
  }
});

test("desktop • two people grant and revoke a weekly allowance to one recipient", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const chain = await startRehearsalChain();
  const contexts: BrowserContext[] = [];
  const newUser = async () => {
    const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: 1280, height: 800 } });
    contexts.push(context);
    return context;
  };
  try {
    const run = limitLedger(chain);
    const first = await limitBrowser(await newUser(), baseURL!, run, "creator");
    const second = await limitBrowser(await newUser(), baseURL!, run, "spender");
    await test.step("Save local labels and review the exact addresses and raw cap", async () => {
      await saveNames(first);
      await propose(first);
    });
    const added = await lifecycle(first, second, "add");
    await test.step("Find the same on-chain limit by full wallet and local labels to review removal", async () => {
      await findAndRemove(first);
    });
    const removed = await lifecycle(first, second, "remove");
    await members(first, false);
    const revisited = await record(second, "add");
    for (const user of [first, second]) {
      expect(user.stats.attempts).toBe(4);
      expect(user.stats.writes.size).toBe(4);
      expect(user.stats.denied + user.stats.errors).toBe(0);
      for (const [i, row] of user.reads.entries()) {
        expect(row.genesis).toBeGreaterThan(0);
        expect(row.listings).toBeGreaterThan(0);
        // Creation estimates payer cost on both endpoints. Vote and execution
        // compute sizing uses the primary RPC while account evidence stays paired.
        if (user === first || i === 0) expect(row.simulations).toBeGreaterThan(0);
        expect(row.keys.has(run.address().toBase58())).toBe(true);
      }
    }
    expect(new Set([...first.stats.writes, ...second.stats.writes]).size).toBe(8);
    run.check("remove", "execute");
    await test.step("Read immutable grant and revocation terms after the account is gone", async () => {
      for (const history of [added, removed, revisited]) {
        expect.soft(history).not.toMatch(/Now:|After:|No change:|action fails|2 spending limits/);
        expect.soft(history).toContain(run.address().toBase58());
      }
      expect.soft(revisited).toBe(added);
      for (const term of [cap + " SOL", "week", "vault 0", run.spender.toBase58(), run.recipient.toBase58()]) {
        expect.soft(added).toContain(term);
        expect.soft(removed).not.toContain(term);
      }
    });
  } finally {
    try { await Promise.all(contexts.map(c => c.close())); }
    finally { await chain.close(); }
  }
});
