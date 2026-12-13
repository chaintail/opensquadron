/** Static production UI only. Four isolated browser contexts, one in-memory bank, no network beyond loopback. */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test, type BrowserContext } from "@playwright/test";
import { tokenAmount } from "@opensquadron/testkit";
import { hold } from "./batchStopBrowser.ts";
import { startRehearsalChain } from "./litesvm-rpc.ts";
import { LocalHistory } from "./localHistory.ts";
import { actor, amounts, detail, now, request } from "./reconcileBrowser.ts";
import { reconciliation } from "./reconcileLedger.ts";
import { inspectReceipt } from "./reconcileResults.ts";
import { confirmation, openSource, review, user } from "./requestSteps.ts";
import { sourceBrowser } from "./sourceBrowser.ts";

for (const touch of [false, true]) for (const funded of [true, false]) {
  const width = touch ? 390 : 1280;
  test(`Vault 7 · ${width} · ${funded ? "existing" : "new"} associated account`, async ({ browser, baseURL }, info) => {
    const history = new LocalHistory();
    const chain = await startRehearsalChain(history);
    const opened: BrowserContext[] = [];
    async function profile() {
      const context = await user(browser, baseURL!, touch);
      opened.push(context);
      return context;
    }
    try {
      const r = reconciliation(chain, history, funded);
      const { ledger, destination } = r.run;
      const balances = () => [ledger.source, ledger.other, destination].map(key => tokenAmount(chain.svm, key)?.toString() ?? null);
      const before = balances();
      const receiver = await actor(await profile(), baseURL!, r, r.run.requester.member, touch);
      const text = await request(receiver.page, r, touch);
      expect(receiver.reads.every(read => read.has(r.run.owner))).toBe(true);
      receiver.clean();
      r.check("requested");

      const creator = await sourceBrowser(await profile(), baseURL!, ledger);
      const { page, wallet } = await creator.tab();
      await openSource(page, r.run, "USDC", touch);
      await confirmation(page, r.run, "USDC", text, touch);
      expect(creator.state.attempts + creator.state.requests + creator.state.simulations).toBe(0);
      r.check("requested");
      await review(page, r.run, "USDC", touch);
      expect(creator.state.attempts + creator.state.requests).toBe(0);
      expect(creator.state.simulations).toBeGreaterThan(0);
      r.check("requested");
      creator.state.allowWrite = creator.state.allowSign = true;
      try {
        await hold(page, touch, false, "s07-hold");
        await expect(page.getByTestId("s10")).toHaveAttribute("data-status", "active");
      } finally {
        creator.state.allowWrite = creator.state.allowSign = false;
      }
      expect(new URL(page.url()).pathname).toBe(detail(r));
      expect(creator.state.attempts).toBe(1);
      expect(creator.state.writes.size).toBe(1);
      expect(history.signatures()).toEqual(wallet.signedSignatures);
      r.check("created");
      await page.close();

      // Reopen from a fresh browser context. The first creator and second voter
      // have different keypairs. Neither may silently combine a vote and execution.
      const one = await actor(await profile(), baseURL!, r, chain.voter1, touch);
      await one.page.goto(detail(r));
      await expect(one.page.getByTestId("s10")).toHaveAttribute("data-status", "active");
      await one.confirm("approve", "Voted to approve");
      r.check("voted");

      const two = await actor(await profile(), baseURL!, r, chain.voter2, touch);
      await two.page.goto(detail(r));
      await expect(two.page.getByTestId("s10")).toHaveAttribute("data-status", "active");
      await two.confirm("approve", "Approved");
      r.check("approved");
      await two.page.goto(detail(r));
      await expect(two.page.getByTestId("s10-countdown")).toBeVisible();
      await expect(two.page.getByTestId("s10-execute")).toHaveCount(0);
      expect(balances()).toEqual(before);
      chain.advanceClock({ secs: 65n, slots: 165n });
      await two.page.clock.setSystemTime(now(r));
      await two.page.reload();
      r.check("approved");
      const signature = await two.confirm("execute", "Executed");
      r.check("executed");
      const slot = await r.evidence(signature);

      await one.page.clock.setSystemTime(now(r));
      await one.page.goto(detail(r));
      await expect(one.page.getByTestId("s10")).toHaveAttribute("data-status", "executed");
      await expect(one.page.getByTestId("s10-execute")).toHaveCount(0);
      await amounts(one.page, r, "payer", touch);
      await inspectReceipt(one.page, r, signature, slot, touch, true);
      await receiver.page.bringToFront();
      await receiver.page.clock.setSystemTime(now(r));
      await amounts(receiver.page, r, "receiver", touch);
      await inspectReceipt(receiver.page, r, signature, slot, touch);
      r.check("executed");
      receiver.clean();
      one.clean();
      two.clean();
      expect(creator.state.forbidden + creator.state.errors).toBe(0);
      expect(creator.state.attempts).toBe(1);
      expect(new Set(history.signatures()).size).toBe(4);
      // This compact local record contains no raw transaction, address or signature.
      const proof = {
        width, funded, slot, before, after: balances(),
        creator: [creator.state.attempts, creator.state.simulations, creator.state.requests],
        actors: [one, two, receiver].map(({ state }) => [state.prompts, state.simulations, state.sends]),
        distinct: history.signatures().length,
        historyReads: [false, true].map(which => history.reads.filter(row => row.secondary === which).length),
        executionSha256: createHash("sha256").update(signature).digest("hex"),
      };
      await writeFile(info.outputPath("ledger.json"), JSON.stringify(proof) + "\n");
    } finally {
      try { await Promise.all(opened.map(context => context.close())); }
      finally { await chain.close(); }
    }
  });
}
