/** Keyboard and touch on production assets, disposable testkit ledger and loopback RPC only.
 * Every candidate send is independently limited to one canonical, signed stop vote. */
import { expect, test, type Browser, type BrowserContext } from "@playwright/test";
import type { Keypair } from "@solana/web3.js";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { expectReadable } from "../support/readability.ts";
import { createBatch, type BatchLedger } from "./batchLedger.ts";
import { activate, hold, observeStop, type Reviewer } from "./batchStopBrowser.ts";
import type { StopAction } from "./batchVote.ts";
import { startRehearsalChain, type RehearsalChainFixture } from "./litesvm-rpc.ts";

const baseline = process.env.OSQ_BATCH_STOP_MODE === "baseline";
const stop = /^s10-(reject|cancel)$/;
const noPositive = /^s10-(approve|execute|dock|sim-tag|share(?:-.+)?)$/;

interface Scenario {
  chain: RehearsalChainFixture;
  batch: BatchLedger;
  open(wallet: Keypair): Promise<Reviewer>;
  touch: boolean;
}
async function run(browser: Browser, app: string, touch: boolean, action: StopAction, visit: (s: Scenario) => Promise<void>) {
  const chain = await startRehearsalChain();
  const contexts: BrowserContext[] = [];
  const reviews: Reviewer[] = [];
  try {
    const batch = await createBatch(chain, action === "reject" ? "active" : "approved");
    if (action === "cancel") expect((await batch.advanceTo(3)).remaining).toBe(432_000_000n);
    async function open(wallet: Keypair) {
      // Each member has a fresh profile, with no previous approvals or cached status.
      const context = await browser.newContext({
        baseURL: app, locale: "en-US", timezoneId: "UTC", serviceWorkers: "block",
        viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        isMobile: touch, hasTouch: touch, colorScheme: touch ? "dark" : "light",
      });
      contexts.push(context);
      const review = await observeStop(context, app, chain, batch, wallet, action);
      reviews.push(review);
      return review;
    }
    await visit({ chain, batch, open, touch });
  } finally {
    for (const review of reviews) review.report();
    try { await Promise.all(contexts.map(context => context.close())); }
    finally { await chain.close(); }
  }
}

async function detail(r: Reviewer, action: StopAction) {
  const { page, path } = r;
  await page.goto(path + "?tab=active");
  await expect(page.getByTestId("s10")).toHaveAttribute("data-status", action === "cancel" ? "approved" : "active");
  await expect(page.getByTestId("s10-batch-progress")).toContainText(action === "cancel" ? "3 of 7 executed" : "0 of 7 executed");
  await expect(page.getByTestId(noPositive)).toHaveCount(0);
  await assertNoHorizontalOverflow(page);
}

async function sheet(r: Reviewer, action: StopAction, touch: boolean, hideChild = false) {
  const { page, journal } = r;
  await detail(r, action);
  const ballot = page.getByTestId("s10-batch-vote");
  await expect(ballot).toContainText(action === "cancel" ? "Cancellation stops all remaining items" : "Rejection applies to the whole batch");
  if (hideChild) {
    // Withhold one real child from both sources. The defensive vote covers the verified
    // parent only, with no reliance on a partial or cached preview of its payments.
    journal.missing = 6;
    await activate(page.getByTestId("s10-batch-next"), touch);
    await expect(page.getByTestId("s10-batch-error")).toContainText("missing or closed");
    await expect(page.getByTestId("s10-batch-progress")).toHaveCount(0);
    await expect(page.getByTestId(/^s10-batch-item-\d+$/)).toHaveCount(0);
    for (const source of journal.sources) expect(source.missing).toBeGreaterThan(0);
  }
  await expect(page.getByTestId(stop)).toHaveCount(1);
  await expectReadable(ballot);
  await activate(ballot.getByTestId("s10-" + action), touch);
  await expect(page.getByTestId("s11-batch-progress")).toHaveText((action === "cancel" ? 3 : 0) + " of 7 items executed");
  const terms = page.getByTestId("s11-batch-vote");
  if (action === "cancel") {
    await expect(terms).toContainText("Completed items cannot be reversed");
    await expect(terms).toContainText("charge rent");
  } else await expect(terms).toContainText("reject the entire batch");
  const ack = page.getByTestId("s11-ack");
  if (await ack.isVisible() && !(await ack.isChecked())) {
    if (touch) await ack.tap();
    else await ack.press("Space");
  }
  await expect(page.getByTestId("s11-hold")).toBeEnabled();
  r.check();
}

async function cast(s: Scenario, member: Keypair, action: StopAction, first: boolean) {
  const { batch, chain, touch } = s;
  const r = await s.open(member);
  const { page, state } = r;
  const balance = () => chain.svm.getAccount(member.publicKey)!.lamports;
  const rent = () => chain.svm.getAccount(batch.proposal)!.lamports;
  const before = balance(), beforeRent = rent();
  const cancelling = action === "cancel";
  await sheet(r, action, touch, cancelling && first);
  state.allowSend = state.allowPrompt = true;
  await hold(page, touch);
  const receipt = page.getByTestId(cancelling ? "s11-cancellation" : "s11-rejection");
  await expect(receipt).toContainText(!cancelling ? "The rejection threshold was reached."
    : first ? "1 of 2 votes to cancel. 3 of 7 items have run. The batch can continue."
    : "3 of 7 items ran. Cancellation stopped the remaining 4.");
  await expect(page.getByTestId("s11-signature")).toBeVisible();
  await assertNoHorizontalOverflow(page);
  r.check("sent");
  const result = batch.checkLandedVote(action);
  expect(result.status).toBe(!cancelling ? "Rejected" : first ? "Approved" : "Cancelled");
  expect(result.executed).toBe(cancelling ? 3 : 0);
  expect(result.remaining).toBe(cancelling ? 432_000_000n : 500_000_000n);
  expect(before - balance()).toBe(5_500n);
  expect(rent()).toBe(beforeRent);
  await activate(page.getByTestId("s11-done"), touch);
  await expect(page.getByTestId("s11-done")).toHaveCount(0);
  // Done closes to the sign route. Reopen the actual detail in this same profile.
  await page.goto(r.path);
  await expect(page.getByTestId("s10")).toHaveAttribute("data-status", result.status.toLowerCase());
  await expect(page.getByTestId("s10-batch-progress")).toContainText(result.executed + " of 7 executed");
  if (cancelling && first) {
    await expect(page.getByTestId("s10-batch-vote")).toContainText("You voted to cancel.");
    await expect(page.getByTestId("s10-batch-vote")).toContainText("1 of 2 votes to cancel");
  }
  await expect(page.getByTestId(stop)).toHaveCount(0);
  await expect(page.getByTestId(noPositive)).toHaveCount(0);
  r.check("sent");
  await page.close();
}

for (const action of ["reject", "cancel"] as const) {
  test((baseline ? "Prior production has no " : "Verified human voter can ") + action + " on a batch", async ({ browser, baseURL, hasTouch }) => {
    await run(browser, baseURL!, !!hasTouch, action, async s => {
      if (baseline) {
        const r = await s.open(s.chain.voter1);
        const before = s.batch.check();
        await detail(r, action);
        await expect(r.page.getByTestId(stop)).toHaveCount(0);
        await r.page.goto(r.path + "/sign/" + action);
        await expect(r.page.getByText("Batch signing is unavailable here.")).toBeAttached();
        await expect(r.page.getByTestId("s11-hold")).toHaveCount(0);
        expect(s.batch.check()).toEqual(before);
        return r.check();
      }
      await cast(s, s.chain.voter1, action, true);
      if (action === "cancel") await cast(s, s.chain.voter2, action, false);
    });
  });
}

if (!baseline) {
  test("A landed cancellation can be recovered in a new tab without a new signature or broadcast", async ({ browser, baseURL, hasTouch }) => {
    await run(browser, baseURL!, !!hasTouch, "cancel", async ({ chain, batch, touch, open }) => {
      const r = await open(chain.voter1);
      const balance = () => chain.svm.getAccount(chain.voter1.publicKey)!.lamports;
      const before = balance();
      await sheet(r, "cancel", touch);
      r.state.allowSend = r.state.allowPrompt = r.state.hideConfirmation = true;
      await hold(r.page, touch);
      await expect.poll(() => r.state.hidden).toBeGreaterThan(0);
      await expect(r.page.getByTestId("s11-cancellation")).toHaveCount(0);
      await r.page.close();
      const sends = r.state.broadcasts;
      const result = batch.checkLandedVote("cancel");
      expect(result).toMatchObject({ status: "Approved", executed: 3, remaining: 432_000_000n });
      r.check("sent");
      const tab = await r.recoverInNewTab();
      await tab.goto(r.path + "/sign/cancel");
      await expect(tab.getByTestId("s11-cancellation")).toContainText("1 of 2 votes to cancel. 3 of 7 items have run. The batch can continue.");
      await expect(tab.getByTestId("s11-signature")).toBeVisible();
      await expect(tab.getByTestId("s11-hold")).toHaveCount(0);
      expect(r.state.recovered.size).toBe(2);
      expect(r.state.broadcasts).toBe(sends);
      expect(before - balance()).toBe(5_500n);
      expect(batch.check()).toEqual(result);
      r.check("sent");
    });
  });

  for (const when of ["before hold", "during wallet approval"] as const) {
    test("The next item runs " + when + " and the old vote cannot be submitted", async ({ browser, baseURL, hasTouch }) => {
      await run(browser, baseURL!, !!hasTouch, "cancel", async ({ chain, batch, touch, open }) => {
        const r = await open(chain.voter1);
        const balance = () => chain.svm.getAccount(chain.voter1.publicKey)!.lamports;
        const before = balance();
        const executeNext = await batch.prepareConcurrentExecution();
        await sheet(r, "cancel", touch);
        if (when === "before hold") executeNext();
        else {
          r.state.allowPrompt = true;
          r.state.duringPrompt = () => { executeNext(); };
        }
        await hold(r.page, touch, when === "before hold");
        if (when === "before hold") {
          await expect(r.page.getByTestId("s11-changed")).toContainText("Read it again");
          await expect(r.page.getByTestId("s11-batch-progress")).toHaveText("4 of 7 items executed");
          await expect(r.page.getByTestId("s11-hold")).toBeVisible();
        } else await expect(r.page.getByTestId("s11-error-line")).toContainText("Review the proposal again");
        await expect(r.page.getByTestId("s11-cancellation")).toHaveCount(0);
        r.check(when === "before hold" ? "none" : "held");
        for (const source of r.journal.sources) expect(source.progress).toContain(4);
        expect(balance()).toBe(before);
        expect(batch.check()).toMatchObject({ status: "Approved", executed: 4, remaining: 384_000_000n });
      });
    });
  }

  test("No vote for an Initiate-only member and no approve or execute route for a voter", async ({ browser, baseURL, hasTouch }) => {
    await run(browser, baseURL!, !!hasTouch, "cancel", async ({ chain, batch, open }) => {
      const before = batch.check();
      const agent = await open(chain.agent);
      await detail(agent, "cancel");
      await expect(agent.page.getByTestId("s10-batch-vote")).toBeVisible();
      await expect(agent.page.getByTestId(stop)).toHaveCount(0);
      await agent.page.goto(agent.path + "/sign/cancel");
      await expect(agent.page.getByTestId("s11-blocked")).toBeVisible();
      await expect(agent.page.getByTestId("s11-hold")).toHaveCount(0);
      agent.check();
      await agent.page.close();
      const voter = await open(chain.voter1);
      for (const verb of ["approve", "approve-and-execute", "execute"]) {
        await voter.page.goto(voter.path + "/sign/" + verb);
        await expect(voter.page.getByTestId("s11-blocked")).toBeVisible();
        await expect(voter.page.getByTestId("s11-hold")).toHaveCount(0);
        voter.check();
      }
      expect(batch.check()).toEqual(before);
    });
  });

  test("Disagreeing parent bytes deny both review and direct votes", async ({ browser, baseURL, hasTouch }) => {
    await run(browser, baseURL!, !!hasTouch, "cancel", async ({ chain, batch, open }) => {
      const before = batch.check();
      const r = await open(chain.voter1);
      r.journal.disagree = true;
      await r.page.goto(r.path);
      await expect(r.page.getByTestId("s10-error")).toBeVisible();
      await expect(r.page.getByTestId(stop)).toHaveCount(0);
      await r.page.goto(r.path + "/sign/cancel");
      await expect(r.page.getByTestId("sign-error")).toBeVisible();
      await expect(r.page.getByTestId("s11-hold")).toHaveCount(0);
      r.check();
      r.journal.disagree = false;
      await detail(r, "cancel");
      await expect(r.page.getByTestId("s10-cancel")).toBeEnabled();
      r.check();
      expect(batch.check()).toEqual(before);
    });
  });
}
