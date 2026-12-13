/** Full release-mode payment with two isolated browsers, two local RPC origins and no funded keys. */
import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { BrowserContext, Page } from "@playwright/test";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as sqds from "@sqds/multisig";
import { proposalPda } from "@opensquadron/squads";
import { startRehearsalChain } from "./rehearsal/litesvm-rpc.ts";
import type { RehearsalChainFixture } from "./rehearsal/litesvm-rpc.ts";
import { attachEd25519Wallet } from "./support/wallet.ts";
import { assertNoHorizontalOverflow, holdToConfirm } from "./support/page.ts";

function proposal(chain: RehearsalChainFixture, index: string) {
  const address = new PublicKey(proposalPda(chain.multisig, index));
  const row = chain.svm.getAccount(address);
  if (!row) return null;
  const [state] = sqds.accounts.Proposal.fromAccountInfo({
    owner: row.owner, lamports: Number(row.lamports), data: row.data, executable: false, rentEpoch: 0,
  });
  return { status: state.status.__kind, votes: state.approved.map(k => k.toBase58()).sort() };
}

const clock = (chain: RehearsalChainFixture) => Number(chain.svm.getClock().unixTimestamp) * 1000;
const balance = (chain: RehearsalChainFixture, key: PublicKey) => chain.svm.getAccount(key)?.lamports ?? 0n;

/** No request can leave loopback, including price/history requests that are unrelated to settlement. */
async function isolated(context: BrowserContext, app: string, chain: RehearsalChainFixture) {
  const origin = new URL(app);
  expect(["localhost", "127.0.0.1"]).toContain(origin.hostname);
  const rpc = new Set(chain.endpoints);
  const journal = { hideConfirmation: false, wrongNetwork: false, mismatches: 0, checks: 0, requests: 0, writes: new Set<string>(), hidden: 0, errors: [] as string[] };
  context.on("page", page => page.on("pageerror", e => journal.errors.push(e.message)));
  await context.route("**/*", async route => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin === origin.origin) return route.continue();
    if (!rpc.has(target.origin)) return route.abort();
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      const methods: string[] = (Array.isArray(body) ? body : [body]).map(item => item.method);
      if (methods.includes("getSignatureStatuses")) journal.checks++;
      if (journal.wrongNetwork && target.origin === chain.endpoints[1] && body.method === "getGenesisHash") {
        journal.mismatches++;
        return route.fulfill({ json: { jsonrpc: "2.0", id: body.id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" },
          headers: { "access-control-allow-origin": origin.origin } });
      }
      for (const call of Array.isArray(body) ? body : [body]) {
        if (call.method !== "sendTransaction") continue;
        // Broadcasting identical bytes to both RPCs is one transaction. Record only its digest.
        journal.requests++;
        journal.writes.add(createHash("sha256").update(call.params[0], "base64").digest("hex"));
      }
      if (journal.hideConfirmation && methods.includes("getSignatureStatuses")) {
        journal.hidden++;
        return route.abort();
      }
    }
    return route.continue();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, appOrigin]) => {
    if (location.origin !== appOrigin) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", serverUrl: "", rpcPrimary, rpcSecondary, explorer: "solscan",
    }));
  }, [...chain.endpoints, origin.origin]);
  return journal;
}

async function connected(context: BrowserContext, chain: RehearsalChainFixture, signer: Keypair, name: string) {
  const page = await context.newPage();
  const wallet = await attachEd25519Wallet(page, signer, { name });
  // Anchor elapsed timers to the recorded snapshot, then advance both clocks at the time lock.
  await page.clock.install({ time: clock(chain) });
  return { page, wallet };
}

async function confirm(page: Page, verb: "approve" | "execute", result: string) {
  const button = page.getByTestId("s10-" + verb);
  await expect(button).toBeEnabled();
  await button.click();
  const hold = page.getByTestId("s11-hold");
  await expect(hold).toContainText("Hold to " + verb);
  // Wait for the final phone sheet control to be stable and hit-testable without clicking it.
  await hold.click({ trial: true });
  await assertNoHorizontalOverflow(page);
  if (await page.evaluate(() => navigator.maxTouchPoints > 0)) {
    const rect = await hold.boundingBox();
    if (!rect) throw new Error("Missing confirmation target");
    const session = await page.context().newCDPSession(page);
    const touchPoints = [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }];
    try {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
      try {
        await hold.waitFor({ state: "detached" });
      } finally {
        await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      }
    } finally { await session.detach(); }
  } else {
    await holdToConfirm(page);
  }
  await expect(page.getByTestId("s11-result")).toContainText(result);
  await expect(page.getByTestId("s11-signature")).toBeVisible();
}

test("two members can recover a two-recipient proposal and execute exactly once after the delay", async ({ browser, baseURL }) => {
  test.skip(process.env.OSQ_REHEARSAL_MODE === "mainnet", "Ephemeral LiteSVM only");
  const chain = await startRehearsalChain();
  const contexts: BrowserContext[] = [];
  try {
    const shared = { baseURL, locale: "en-US", serviceWorkers: "block" as const };
    const desktop = await browser.newContext({ ...shared, viewport: { width: 1280, height: 800 } });
    contexts.push(desktop);
    const phone = await browser.newContext({ ...shared, viewport: { width: 390, height: 844 }, hasTouch: true });
    contexts.push(phone);
    const a = await isolated(desktop, baseURL!, chain);
    const b = await isolated(phone, baseURL!, chain);
    const first = await connected(desktop, chain, chain.voter1, "Treasury member");
    const second = await connected(phone, chain, chain.voter2, "Second member");
    const index = String(BigInt(chain.proposalIndex) + 1n);
    const send = "/s/" + chain.multisig + "/send?vault=0&mint=SOL";
    const detail = "/s/" + chain.multisig + "/proposals/" + index;
    const receipt = "opensquadron.send.pending.v1:Mainnet:" + chain.multisig;
    const recipients = [chain.recipient, Keypair.generate().publicKey] as const;
    const amounts = ["0.012345678", "0.002000001"] as const;
    const start = balance(chain, chain.squad.vaultPda);
    let beforeRecovery = 0;
    const checkUnpaid = () => {
      expect(balance(chain, chain.squad.vaultPda)).toBe(start);
      for (const key of recipients) expect(balance(chain, key)).toBe(0n);
    };
    expect(proposal(chain, index)).toBeNull();
    await test.step("Review both payments and lose contact immediately after the network accepts the proposal", async () => {
      const { page } = first;
      await page.goto(send);
      for (const [i, key] of recipients.entries()) {
        if (i) await page.getByTestId("s07-add").click();
        const suffix = i ? "-2" : "";
        await page.getByTestId("s07-recipient" + suffix).fill(key.toBase58());
        await page.getByTestId("s07-amount" + suffix).fill(amounts[i]!);
      }
      await expect(page.getByTestId("s07-create")).toBeEnabled();
      await page.getByTestId("s07-create").click();
      const rows = page.getByTestId("s07-review-recipient");
      await expect(rows).toHaveCount(2);
      for (const [i, key] of recipients.entries()) {
        await expect(rows.nth(i)).toContainText(key.toBase58());
        await expect(rows.nth(i)).toContainText(amounts[i]!);
      }
      await expect(page.getByTestId("s07-review-total")).toContainText("0.014345679");
      await expect(page.getByTestId("s07-hold")).toBeEnabled();
      await page.getByTestId("s07-hold").click({ trial: true });
      a.hideConfirmation = true;
      await holdToConfirm(page, "s07-hold");
      await expect.poll(async () => a.hidden ? "interrupted" : {
        signatures: first.wallet.signedSignatures.length,
        submissions: a.writes.size,
        errors: a.errors,
        notice: await page.locator("[role=alert], [data-testid^=s07-sign-]").allTextContents(),
      }, { timeout: 8_000 }).toEqual("interrupted");
      expect(proposal(chain, index)).toEqual({ status: "Active", votes: [] });
      expect(first.wallet.signedSignatures).toHaveLength(1);
      expect(a.writes.size).toBe(1);
      checkUnpaid();
      await page.close();
      beforeRecovery = a.requests;
      expect(beforeRecovery).toBeGreaterThanOrEqual(2);
      a.hideConfirmation = false;
    });
    const back = await connected(desktop, chain, chain.voter1, "Treasury member");
    let handoff = "";
    await test.step("Find the original signature from Overview in a new tab without resending", async () => {
      const { page } = back;
      await page.goto("/s/" + chain.multisig);
      const resume = page.getByTestId("resume-send");
      await expect(resume).toContainText("#" + index);
      await expect(resume).not.toContainText(first.wallet.signedSignatures[0]!);
      await resume.click();
      const status = page.getByTestId("s07-recovery");
      await expect(status).toContainText("#" + index);
      const record = await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null"), receipt);
      expect(record).toEqual({ index, signature: first.wallet.signedSignatures[0], lastValidBlockHeight: expect.any(Number) });
      const check = status.getByRole("button", { name: "Check status" });
      const previousReads = a.checks;
      a.wrongNetwork = true;
      try {
        await check.click();
        await expect(status).toContainText("different network");
        expect(a.mismatches).toBeGreaterThan(0);
        expect(a.checks).toBe(previousReads);
        expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null"), receipt)).toEqual(record);
        expect(back.wallet.signedSignatures).toHaveLength(0);
        expect(a.requests).toBe(beforeRecovery);
      } finally { a.wrongNetwork = false; }
      await check.click();
      await expect(page).toHaveURL(new URL(detail, baseURL).href);
      await expect(page.getByTestId("s10")).toHaveAttribute("data-status", "active");
      expect(await page.evaluate(key => localStorage.getItem(key), receipt)).toBeNull();
      expect(back.wallet.signedSignatures).toHaveLength(0);
      expect(a.requests).toBe(beforeRecovery);
      expect(a.writes.size).toBe(1);
      checkUnpaid();
    });
    await test.step("Share a public review link without a wallet request or any local parameters", async () => {
      const { page } = back;
      await page.getByRole("button", { name: "Share proposal", exact: true }).click();
      const sheet = page.getByRole("dialog", { name: "Share proposal" });
      await expect(sheet.getByTestId("s10-share-qr")).toBeVisible();
      handoff = await sheet.getByTestId("s10-share-url").innerText();
      expect(handoff).toBe("https://app.opensquadron.com" + detail);
      expect(back.wallet.signedSignatures).toHaveLength(0);
      await sheet.getByRole("button", { name: "Close" }).click();
      await expect(sheet).toBeHidden();
    });
    await test.step("Each member votes once and neither vote moves money", async () => {
      await confirm(back.page, "approve", "Voted to approve");
      const votes = [chain.voter1.publicKey.toBase58()];
      expect(proposal(chain, index)).toEqual({ status: "Active", votes });
      checkUnpaid();
      // Use the second wallet's actual Add sheet. Opening the link must only perform local reads.
      await second.page.goto("/squadrons");
      await second.page.getByTestId("s03-add").click();
      await second.page.getByTestId("s03-add-link").click();
      await second.page.getByTestId("s03-input").fill(handoff);
      await second.page.getByTestId("s03-open-proposal").click();
      await expect(second.page).toHaveURL(new URL(detail, baseURL).href);
      await expect(second.page.getByTestId("s10")).toHaveAttribute("data-status", "active");
      expect(second.wallet.signedSignatures).toHaveLength(0);
      expect(b.requests).toBe(0);
      await confirm(second.page, "approve", "Approved");
      votes.push(chain.voter2.publicKey.toBase58());
      expect(proposal(chain, index)).toEqual({ status: "Approved", votes: votes.sort() });
      await second.page.goto(detail);
      await expect(second.page.getByTestId("s10-countdown")).toBeVisible();
      await expect(second.page.getByTestId("s10-execute")).toHaveCount(0);
      expect(second.wallet.signedSignatures).toHaveLength(1);
      checkUnpaid();
    });
    await test.step("Release the time lock and check exact balances on the local validator", async () => {
      chain.advanceClock({ secs: 65n, slots: 165n });
      await second.page.clock.setSystemTime(clock(chain));
      await second.page.reload();
      await confirm(second.page, "execute", "Executed");
      expect(proposal(chain, index)?.status).toBe("Executed");
      expect(balance(chain, recipients[0])).toBe(12_345_678n);
      expect(balance(chain, recipients[1])).toBe(2_000_001n);
      expect(balance(chain, chain.squad.vaultPda)).toBe(start - 14_345_679n);
      await back.page.goto(detail);
      await expect(back.page.getByTestId("s10")).toHaveAttribute("data-status", "executed");
      await expect(back.page.getByTestId("s10-execute")).toHaveCount(0);
      expect(back.wallet.signedSignatures).toHaveLength(1);
      expect(second.wallet.signedSignatures).toHaveLength(2);
      expect(new Set([...first.wallet.signedSignatures, ...back.wallet.signedSignatures, ...second.wallet.signedSignatures]).size).toBe(4);
      expect([a.writes.size, b.writes.size]).toEqual([2, 2]);
      expect(new Set([...a.writes, ...b.writes]).size).toBe(4);
      expect([...a.errors, ...b.errors]).toEqual([]);
    });
  } finally {
    await Promise.allSettled(contexts.map(c => c.close()));
    await chain.close();
  }
});
