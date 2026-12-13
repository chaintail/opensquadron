/** Read-only review of a batch actually created, approved and partially executed in a disposable ledger. */
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { SystemProgram } from "@solana/web3.js";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import { expectReadable } from "../support/readability.ts";
import { createBatch, type BatchLedger } from "./batchLedger.ts";
import { observeBatch } from "./batchReads.ts";
import { sol } from "./creationLedger.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";

const baseline = process.env.OSQ_BATCH_MODE === "baseline";
const itemId = "s10-batch-item-";
const rows = (page: Page) => page.getByTestId(/^s10-batch-item-\d+$/);
const system = SystemProgram.programId.toBase58();

async function activate(target: Locator, touch: boolean) {
  await expect(target).toBeVisible();
  if (touch) return target.tap();
  await target.focus();
  await expect(target).toBeFocused();
  await target.press("Enter");
}

async function readOnly(page: Page) {
  await expect(page.getByTestId(/^s10-(approve|execute|reject|dock)$/)).toHaveCount(0);
  // Inspection still makes no wallet requests. The separate stop-vote rehearsal tests the
  // one defensive action available to eligible voters on the current approved batch.
  if (baseline || await page.getByTestId("s10").getAttribute("data-status") !== "approved") {
    await expect(page.getByTestId("s10-cancel")).toHaveCount(0);
  }
  if (!baseline) await expect(page.getByTestId(/^s10-(sim-tag|share(?:-.+)?)$/)).toHaveCount(0);
  const signed = await page.evaluate(() => (window as unknown as { __e2eWallet: { signed: number } }).__e2eWallet.signed);
  expect(signed).toBe(0);
  await assertNoHorizontalOverflow(page);
}

async function group(page: Page, batch: BatchLedger, vault: string, offset: number, touch: boolean) {
  const step = batch.check();
  const items = batch.items.slice(offset, offset + 5);
  const section = page.getByTestId("s10-batch");
  const progress = page.getByTestId("s10-batch-progress");
  await expect(progress).toContainText(step.executed + " of 7 executed");
  await expect(section).toContainText("items " + (offset + 1) + "–" + (offset + items.length));
  if (step.status === "Approved") await expect(progress).toContainText("Item " + (step.executed + 1) + " is next in order");
  if (step.status === "Cancelled") await expect(progress).toContainText("remaining items cannot execute");
  await expect(rows(page)).toHaveCount(items.length);
  expect(await rows(page).evaluateAll(nodes => nodes.map(n => n.getAttribute("data-testid"))))
    .toEqual(items.map(item => itemId + item.ordinal));
  // No total on a batch header and no child can masquerade as a single payment for all seven.
  const total = batch.items.reduce((sum, item) => sum + item.lamports, 0n);
  const groupTotal = items.reduce((sum, item) => sum + item.lamports, 0n);
  const detail = page.getByTestId("s10");
  await expect(detail).not.toContainText(sol(total));
  await expect(detail).not.toContainText(sol(groupTotal));
  await readOnly(page);
  await expectReadable(section);
  for (const { ordinal, lamports, address, recipient, data } of items) {
    const id = itemId + ordinal;
    const item = page.getByTestId(id);
    const status = ordinal <= step.executed ? "Executed"
      : ordinal === step.executed + 1 && step.status === "Approved" ? "Next in order" : "Not executed";
    await expect(page.getByTestId(id + "-status")).toHaveText(status);
    await expect(item.getByText(address.toBase58(), { exact: true })).toBeVisible();
    const action = item.locator(".pd-ix");
    await expect(action).toContainText("Send " + sol(lamports));
    await expect(action).toContainText("From " + vault);
    await expect(action).toContainText("To " + recipient.toBase58());
    const raw = page.getByTestId(id + "-raw");
    const summary = raw.locator("summary");
    await activate(summary, touch);
    const ix = raw.locator(".pd-raw");
    await expect(ix).toBeVisible();
    for (const key of [system, vault, recipient.toBase58()]) {
      await expect(ix.getByText(key, { exact: true })).toBeVisible();
    }
    await expect(ix).toContainText(data.toString("hex"));
    if (ordinal === items[0]!.ordinal) await expectReadable(section);
    await activate(summary, touch);
    await expect(ix).toBeHidden();
  }
}

async function visit(context: BrowserContext, app: string, touch: boolean, cancel: boolean) {
  const chain = await startRehearsalChain();
  try {
    const batch = await createBatch(chain);
    const partial = await batch.advanceTo(3);
    expect(partial.remaining).toBe(432_000_000n);
    const { page, journal, report } = await observeBatch(context, app, chain, batch);
    try {
      await page.goto("/s/" + chain.multisig + "/proposals/" + batch.idx + "?tab=active");
      const detail = page.getByTestId("s10");
      await expect(detail).toHaveAttribute("data-status", "approved");
      if (baseline) {
        await expect(detail).toContainText("Batch review is unavailable. Signing is blocked here.");
        await expect(page.getByTestId("s10-batch")).toHaveCount(0);
        await expect(rows(page)).toHaveCount(0);
        await readOnly(page);
      } else {
        await group(page, batch, chain.vault, 0, touch);
      }
      for (const source of journal.sources) {
        expect(source.proposal).toBeGreaterThan(0);
        expect(source.progress).toContain(3);
        expect([...source.children].sort()).toEqual(baseline ? [] : [1, 2, 3, 4, 5]);
      }
      expect(batch.check()).toEqual(partial);

      if (!baseline) {
        const press = (id: string) => activate(page.getByTestId("s10-batch-" + id), touch);
        if (!cancel) {
          journal.missing = 6;
          await press("next");
          await expect(page.getByTestId("s10-batch-error")).toContainText(/missing or closed/);
          await expect(rows(page)).toHaveCount(0);
          await readOnly(page);
          for (const source of journal.sources) expect(source.missing).toBeGreaterThan(0);
          journal.missing = 0;
          await press("refresh");
          await group(page, batch, chain.vault, 5, touch);
          await expect(page.getByTestId("s10-batch-error")).toHaveCount(0);
          for (const source of journal.sources) expect([...source.children].sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
          await press("outstanding");
          await expect(page.getByTestId(itemId + "4-status")).toHaveText("Next in order");
          await expect(page.getByTestId(itemId + "4").locator("h3")).toBeFocused();
          expect(batch.check()).toEqual(partial);

          // An open review must pick up a later execution on the same still-approved proposal.
          const fourth = await batch.advanceTo(4);
          expect(fourth.remaining).toBe(384_000_000n);
          for (const source of journal.sources) source.children.clear();
          await press("refresh");
          await group(page, batch, chain.vault, 0, touch);
          expect(journal.refreshes).toBe(2);
          for (const source of journal.sources) {
            expect(source.progress.at(-1)).toBe(4);
            expect([...source.children].sort()).toEqual([1, 2, 3, 4, 5]);
          }
          expect(batch.check()).toEqual(fourth);
        }

        // Only the Node controller changes the chain. Review the resulting proposal and all child statuses again.
        const final = cancel ? await batch.cancelRemaining() : await batch.advanceTo(7);
        expect(final.remaining).toBe(cancel ? 432_000_000n : 332_000_000n);
        for (const source of journal.sources) source.children.clear();
        await page.reload();
        await expect(detail).toHaveAttribute("data-status", cancel ? "cancelled" : "executed");
        await group(page, batch, chain.vault, 0, touch);
        await press("next");
        await group(page, batch, chain.vault, 5, touch);
        await press("prev");
        await expect(rows(page)).toHaveCount(5);
        await expect(page.getByTestId("s10-batch-outstanding")).toHaveCount(0);
        for (const source of journal.sources) {
          expect(source.progress.at(-1)).toBe(final.executed);
          expect([...source.children].sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
        }
        expect(batch.check()).toEqual(final);
      }
      await readOnly(page);
      expect(journal.errors + journal.forbidden + journal.walletAttempts).toBe(0);
    } finally {
      report();
    }
  } finally {
    try { await context.close(); }
    finally { await chain.close(); }
  }
}

test(baseline ? "prior release cannot display a verified seven-item batch" : "review 3/7, retry a missing member, then review 4/7 and 7/7",
  async ({ context, baseURL, hasTouch }) => visit(context, baseURL!, !!hasTouch, false));
if (!baseline) {
  test("a cancelled batch preserves the first three settlements and offers no further execution",
    async ({ context, baseURL, hasTouch }) => visit(context, baseURL!, !!hasTouch, true));
}
