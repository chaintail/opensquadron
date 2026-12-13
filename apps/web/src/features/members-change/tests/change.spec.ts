/**
 * S12 changes on the offline data set, at 1280 x 800 and 390 x 844. The first block holds the numeric
 * targets of the design intent in ../README.md. The rest walk each change, the remove-member checks
 * and the create flow, and decode what the screen sent.
 *
 *   npx playwright test -c apps/web/src/features/members-change/tests/playwright.config.ts
 */
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { PublicKey, TransactionMessage, VersionedTransaction, ComputeBudgetProgram } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import { sha256Hex, verifyPrepared } from "@opensquadron/txcheck";
import type { ConfigAction } from "@opensquadron/contracts";
import { tokens } from "@opensquadron/ui-tokens";
import { walletInit, type WalletControl } from "../../send/check/fakeWallet.ts";
import { installTransferWallet, verifiedPayer } from "../../send/check/signingWallet.ts";
import { openFixture } from "../../members/tests/openFixture.ts";
import { AGENT, CONTROLLER, DIRECTOR, NEW_KEY, TREASURER, MULTISIG } from "./constants.ts";

const PAGE = "/src/features/members-change/tests/harness.html";
const nbsp = (s: string) => s.replace(/ /g, " ");
const APP_BAR = tokens.layout.appBar;

test.beforeEach(async ({ context, baseURL }) => {
  await context.route("**/*", (route) => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
});

async function open(page: Page, o: { case?: string; wallet?: string | null; signed?: boolean; limits?: boolean } = {}) {
  const wallet = o.signed ? await installTransferWallet(page) : o.wallet === undefined ? CONTROLLER : o.wallet;
  // The screen refuses a wallet answer without the fee payer's signature, as the sign sheet does.
  if (wallet && !o.signed) await page.addInitScript(walletInit, { address: wallet });
  if (o.limits) await openFixture(page, "/src/features/limits/tests/harness.html?state=rich", "s31");
  else await openFixture(page, `${PAGE}?case=${o.case ?? "default"}`, "wc");
  if (wallet) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
    await expect(page.getByTestId(o.limits ? "s31" : "wc")).toHaveAttribute("data-state", o.case === "partial" ? "error" : "ready");
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** The device has read the squadron and its limits from both endpoints: the create buttons are no longer held by a stop. */
async function deviceReady(page: Page) {
  await expect(page.getByTestId("wc-stop")).toHaveCount(0);
}

async function box(l: Locator) {
  const b = await l.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

async function headerBottom(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelector("header")?.getBoundingClientRect().bottom ?? 0);
}

async function hold(page: Page, testId: string) {
  const target = page.getByTestId(testId);
  await target.waitFor({ state: "visible" });
  // Wait for the sheet rise/dialog entry CSS animations on ancestors to settle before pressing.
  await target.evaluate(async (el) => {
    const raf = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
    await raf();
    for (let i = 0; i < 4; i++) {
      const running: Animation[] = [];
      for (let cur: Element | null = el; cur; cur = cur.parentElement) {
        for (const a of cur.getAnimations()) {
          if (a.playState === "running" && a.effect?.getComputedTiming().iterations !== Infinity) running.push(a);
        }
      }
      if (running.length === 0) break;
      await Promise.all(running.map((a) => a.finished.catch(() => undefined)));
      await raf();
    }
  });
  await target.scrollIntoViewIfNeeded();
  const b = await box(target);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
}

const isDesktop = (page: Page) => (page.viewportSize()?.width ?? 0) >= tokens.layout.desktopMin;

test.describe("numeric targets", () => {
  test("the kinds start in the top quarter, every control is 48 px or more, the create button is 52 px", async ({ page }) => {
    await open(page, { case: "rich" });
    await deviceReady(page);
    const vh = page.viewportSize()!.height;
    const offset = isDesktop(page) ? 0 : (await headerBottom(page)) - APP_BAR;
    const first = await box(page.getByTestId("wc-kind-add"));
    expect((first.y - offset) / vh, "kind picker top edge").toBeLessThanOrEqual(0.26);
    for (const k of ["add", "remove", "threshold", "timelock", "rent"]) expect((await box(page.getByTestId(`wc-kind-${k}`))).height, k).toBeGreaterThanOrEqual(48);
    await page.getByTestId("wc-kind-remove").click();
    for (const key of [CONTROLLER, TREASURER, DIRECTOR, AGENT]) expect((await box(page.getByTestId(`wc-remove-${key}`))).height, key).toBeGreaterThanOrEqual(64);
    await page.getByTestId(`wc-remove-${TREASURER}`).click();
    expect((await box(page.getByTestId("wc-create"))).height).toBe(52);
  });

  test("two columns of 58% and 42% on desktop, one column on the phone, never a sideways scroll", async ({ page }) => {
    await open(page, { case: "rich" });
    const form = await box(page.locator(".wc-form"));
    const side = await box(page.locator(".wc-side"));
    if (isDesktop(page)) {
      const share = form.width / (form.width + side.width);
      expect(Math.abs(share - 0.58)).toBeLessThanOrEqual(0.03);
      expect(Math.abs(form.y - side.y)).toBeLessThanOrEqual(2);
    } else {
      expect(side.y).toBeGreaterThan(form.y + form.height - 1);
      expect(Math.abs(form.width - side.width)).toBeLessThanOrEqual(1);
    }
    await page.getByTestId("wc-kind-remove").click();
    await page.getByTestId(`wc-remove-${TREASURER}`).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.setViewportSize({ width: 320, height: 700 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test("before and after sit just under the action title, in the words of the wording table", async ({ page }) => {
    await open(page, { case: "rich" });
    await page.getByTestId("wc-kind-timelock").click();
    await page.getByTestId("wc-timelock-3600").click();
    const title = await box(page.getByTestId("wc-action-0-title"));
    const before = await box(page.getByTestId("wc-action-0-before"));
    expect(before.y - (title.y + title.height)).toBeGreaterThanOrEqual(4);
    expect(before.y - (title.y + title.height)).toBeLessThanOrEqual(12);
    await expect(page.getByTestId("wc-action-0-before")).toHaveText("10 minutes");
    await expect(page.getByTestId("wc-action-0-after")).toHaveText("1 hour");
  });
});

test.describe("each change shows its before and after", () => {
  test("add a member: a bad key says so, a good key reads 4 members then 5", async ({ page }) => {
    await open(page);
    await expect(page.getByTestId("wc-diff-empty")).toHaveText("Fill in the change to see it here.");
    await page.getByTestId("wc-add-key").fill("7xKXtg2CW87d97");
    await expect(page.getByText("That is not a Solana address.")).toBeVisible();
    await page.getByTestId("wc-add-key").fill(CONTROLLER);
    await expect(page.getByText("That key is already a member.")).toBeVisible();
    await page.getByTestId("wc-add-key").fill(NEW_KEY);
    await page.getByTestId("wc-add-execute").click();
    await expect(page.getByTestId("wc-action-0-before")).toHaveText("4 members");
    await expect(page.getByTestId("wc-action-0-after")).toContainText("5 members");
    await expect(page.getByTestId("wc-action-0-after")).toContainText("Initiate and Vote");
    for (const p of ["propose", "vote", "execute"]) await page.getByTestId(`wc-add-${p}`).click();
    // Vote and Execute were on, Propose too: after three taps Propose and Vote are off, Execute is back on.
    await expect(page.getByTestId("wc-add-propose")).toHaveAttribute("data-on", "false");
    await expect(page.getByTestId("wc-add-execute")).toHaveAttribute("data-on", "true");
  });

  test("threshold: the stepper stays between 1 and the voters", async ({ page }) => {
    await open(page);
    await page.getByTestId("wc-kind-threshold").click();
    await expect(page.getByTestId("wc-threshold-value")).toHaveText(nbsp("2 of 3"));
    await expect(page.getByText("That is the threshold now.")).toHaveCount(0);
    await page.getByTestId("wc-threshold-more").click();
    await expect(page.getByTestId("wc-threshold-value")).toHaveText(nbsp("3 of 3"));
    await expect(page.getByTestId("wc-threshold-more")).toBeDisabled();
    await expect(page.getByTestId("wc-action-0-before")).toHaveText("2 approvals of 3 voters");
    await expect(page.getByTestId("wc-action-0-after")).toHaveText("3 approvals of 3 voters");
    await page.getByTestId("wc-threshold-less").click();
    await expect(page.getByText("That is the threshold now.")).toBeVisible();
    await expect(page.getByTestId("wc-create")).toBeDisabled();
  });

  test("time lock and rent collector", async ({ page }) => {
    await open(page);
    await page.getByTestId("wc-kind-timelock").click();
    await page.getByTestId("wc-timelock-input").fill("0");
    await expect(page.getByTestId("wc-timelock-zero")).toBeVisible();
    await expect(page.getByTestId("wc-action-0-after")).toHaveText("no wait");
    await page.getByTestId("wc-timelock-input").fill("600");
    await expect(page.getByText("That is the time lock now.")).toBeVisible();
    await page.getByTestId("wc-kind-rent").click();
    await page.getByTestId("wc-rent-none").click();
    await expect(page.getByTestId("wc-action-0-after")).toContainText("none");
    await page.getByTestId("wc-rent-other").click();
    await page.getByTestId("wc-rent-key").fill(NEW_KEY);
    await expect(page.getByTestId("wc-action-0-after")).toContainText("7xKX");
    await expect(page.getByTestId("wc-stale")).toHaveCount(0);
  });

  test("a change to members or the time lock says every open proposal goes stale, with the count", async ({ page }) => {
    await open(page, { case: "rich" });
    await page.getByTestId("wc-kind-timelock").click();
    await page.getByTestId("wc-timelock-60").click();
    await expect(page.getByTestId("wc-stale")).toContainText("3 open proposals in this read would become stale. Earlier active proposals stop taking approvals and earlier settings proposals can’t execute. Approved vault and batch proposals survive.");
  });
});

test.describe("removing a member", () => {
  test("lists the spending limits that name the key and the approved proposals that stay", async ({ page }) => {
    await open(page, { case: "rich" });
    await page.getByTestId("wc-kind-remove").click();
    await expect(page.getByTestId("wc-checks")).toHaveCount(0);
    await page.getByTestId(`wc-remove-${TREASURER}`).click();

    // the limits naming the Treasurer: the USDC limit and the weekly SOL limit; the Director's own daily limit is not listed
    await expect(page.getByTestId("wc-limits-count")).toHaveText("2");
    // (the chain lists limits by address, so the order is not asserted)
    await expect(page.getByTestId("wc-limits").locator("li")).toHaveCount(2);
    await expect(page.getByTestId("wc-limits")).toContainText("every 30 days");
    await expect(page.getByTestId("wc-limits")).toContainText("every 7 days");
    await expect(page.getByTestId("wc-limits")).toContainText("Treasurer, Director");
    await expect(page.getByTestId("wc-limits")).not.toContainText("every 24 hours");
    await expect(page.getByTestId("wc-limits-note")).toHaveText("Removed in the same proposal.");

    // the approved proposals: #5 waits (approved by two others), #6 carries the Treasurer's approval and comes first
    await expect(page.getByTestId("wc-approved-count")).toHaveText("2");
    const rows = page.getByTestId("wc-approved").locator("li");
    await expect(rows.nth(0)).toHaveAttribute("data-testid", "wc-approved-6");
    await expect(rows.nth(1)).toHaveAttribute("data-testid", "wc-approved-5");
    await expect(page.getByTestId("wc-approved-6-by")).toHaveText("Approved by this key");
    await expect(page.getByTestId("wc-approved-6").getByRole("link")).toHaveAttribute("href", /\/proposals\/6\?tab=active$/);
    await expect(page.getByTestId("wc-approved-5-by")).toHaveCount(0);
    await expect(page.getByTestId("wc-approved-note")).toHaveText("They stay approved. Removing a key cancels nothing.");

    // the proposal carries three actions: the removal and one cleanup per limit, each with before and after
    await expect(page.getByTestId("wc-action-0")).toHaveAttribute("data-op", "removeMember");
    await expect(page.getByTestId("wc-action-1")).toHaveAttribute("data-op", "removeSpendingLimit");
    await expect(page.getByTestId("wc-action-2")).toHaveAttribute("data-op", "removeSpendingLimit");
    await expect(page.getByTestId("wc-action-3")).toHaveCount(0);
    await expect(page.getByTestId("wc-action-0-after")).toContainText("2 spending limits still name this key");
    await expect(page.getByTestId("wc-action-0-before")).toContainText("Treasurer has all permissions");
    await expect(page.getByTestId("wc-stale")).toContainText("3 open proposals in this read would become stale.");
  });

  test("a key no limit names says so", async ({ page }) => {
    await open(page);
    await page.getByTestId("wc-kind-remove").click();
    await page.getByTestId(`wc-remove-${DIRECTOR}`).click();
    await expect(page.getByTestId("wc-limits-count")).toHaveText("0");
    await expect(page.getByTestId("wc-limits-none")).toHaveText("No spending limit names this key.");
    await expect(page.getByTestId("wc-approved-5")).toBeVisible();
    await expect(page.getByTestId("wc-approved-5-by")).toHaveText("Approved by this key");
    await expect(page.getByTestId("wc-action-1")).toHaveCount(0);
    await expect(page.getByTestId("wc-create")).toBeEnabled();
  });

  test("a removal that leaves fewer voters than the threshold says the numbers and cannot be created", async ({ page }) => {
    await open(page, { case: "tight" });
    await page.getByTestId("wc-kind-remove").click();
    await page.getByTestId(`wc-remove-${TREASURER}`).click();
    await expect(page.getByText("Threshold 3 needs 3 voters. 2 would stay. Lower the threshold first.")).toBeVisible();
    await expect(page.getByTestId("wc-create")).toBeDisabled();
    await expect(page.getByTestId("wc-diff-empty")).toBeVisible();
    // the agent holds no vote: removing it is allowed
    await page.getByTestId(`wc-remove-${AGENT}`).click();
    await expect(page.getByTestId("wc-action-0")).toHaveAttribute("data-op", "removeMember");
  });
});

test.describe("creating", () => {
  test("remove a member: hold, toast, and the proposal carries the removal and every cleanup, nothing else", async ({ page }) => {
    const payer = await installTransferWallet(page);
    await open(page, { case: "rich", signed: true });
    await page.getByTestId("wc-kind-remove").click();
    await page.getByTestId(`wc-remove-${TREASURER}`).click();
    await deviceReady(page);
    await page.getByTestId("wc-create").click();
    await expect(page.getByTestId("wc-sign")).toContainText("3 changes");
    await expect(page.getByTestId("wc-sign-action-0")).toContainText("Treasurer has all permissions");
    await expect(page.getByTestId("wc-sign-action-2")).toBeVisible();
    await expect(page.getByTestId("wc-cost")).toContainText("0.002005 SOL");
    await expect(page.getByTestId("wc-cost")).toContainText(payer);
    await expect(page.getByTestId("wc-sign-action-0")).toContainText(TREASURER);
    await expect(page.getByTestId("wc-hold")).toHaveAccessibleName("Hold to create");
    // A tap is not a signature: nothing is sent until the hold completes.
    await page.getByTestId("wc-hold").click().catch(() => undefined);
    expect(await sentCount(page)).toBe(0);
    await hold(page, "wc-hold");
    await expect(page.getByTestId("wc-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    await expect(page).toHaveURL(/\/proposals\/1$/);
    expect(await page.evaluate(() => (window as unknown as { __walletSigned?: number }).__walletSigned)).toBe(1);

    const sent = await created(page);
    // The expected list is built here, from the entered key and the limits the chain holds, not from the screen.
    const naming = sent.limits.filter((l) => l.members.includes(TREASURER)).map((l) => l.address).sort();
    expect(naming.length).toBe(2);
    const expected: ConfigAction[] = [{ op: "removeMember", oldMember: TREASURER }, ...naming.map((spendingLimit): ConfigAction => ({ op: "removeSpendingLimit", spendingLimit }))];
    expect(await verifiedPayer(page, sent.txB64)).toBe(payer);
    checkSent(sent, "config.create", expected, payer);
  });

  test("add a member with create and approve", async ({ page }) => {
    await open(page, { signed: true });
    await page.getByTestId("wc-add-key").fill(NEW_KEY);
    await deviceReady(page);
    await page.getByTestId("wc-create-approve").click();
    await expect(page.getByTestId("wc-hold")).toHaveAccessibleName("Hold to create and approve");
    await hold(page, "wc-hold");
    await expect(page.getByTestId("wc-toast")).toHaveText("Proposal #1 created", { timeout: 10_000 });
    await page.mouse.up();
    const sent = await created(page);
    checkSent(sent, "config.createAndApprove", [{ op: "addMember", newMember: { key: NEW_KEY, initiate: true, vote: true, execute: true } }], await verifiedPayer(page, sent.txB64));
  });

  test("releasing the hold early sends nothing", async ({ page }) => {
    await open(page);
    await page.getByTestId("wc-kind-timelock").click();
    await page.getByTestId("wc-timelock-3600").click();
    await deviceReady(page);
    await page.getByTestId("wc-create").click();
    await page.getByTestId("wc-hold").waitFor();
    await hold(page, "wc-hold");
    await page.waitForTimeout(400);
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect(await sentCount(page)).toBe(0);
    await expect(page.getByTestId("wc-hold")).toHaveAttribute("data-phase", "idle");
  });
});

test.describe("receipt recovery", () => {
  test("the wallet signature must verify before saving or broadcasting", async ({ page }) => {
    await open(page, { signed: true });
    await page.getByTestId("wc-add-key").fill(NEW_KEY);
    await page.getByTestId("wc-create").click();
    await page.evaluate(() => {
      (window as unknown as { __sendWallet: { next: string } }).__sendWallet.next = "wrongSigner";
    });
    await hold(page, "wc-hold");
    await expect(page.getByTestId("wc-sign-failed")).toContainText("Nothing was sent");
    await page.mouse.up();
    expect(await sentCount(page)).toBe(0);
    expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.members.pending.")))).toBe(false);
  });

  test("a network switch during submission keeps only public details across a reload", async ({ page }) => {
    const payer = await installTransferWallet(page);
    await open(page, { signed: true });
    await page.getByTestId("wc-add-key").fill(NEW_KEY);
    await page.getByTestId("wc-create").click();
    await page.getByTestId("wc-hold").waitFor();
    await page.evaluate(() => {
      type Port = { device: { rpc: { confirm: (...args: unknown[]) => Promise<unknown> } } };
      const bank = [...(window as unknown as { __opensquadronChange: Map<string, Port> }).__opensquadronChange.values()][0]!.device.rpc;
      const confirm = bank.confirm;
      bank.confirm = async (...args) => {
        const result = await confirm(...args);
        const fetch = window.fetch.bind(window);
        window.fetch = async (url, init) => {
          if (String(url) === "https://test-vault-b.invalid" && init?.method === "POST") {
            const request = JSON.parse(String(init.body));
            if (request.method === "getGenesisHash") {
              return Response.json({ jsonrpc: "2.0", id: request.id, result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
            }
          }
          return fetch(url, init);
        };
        return result;
      };
    });
    await hold(page, "wc-hold");
    await expect(page.getByTestId("wc-sign-failed")).toContainText("different network");
    await page.mouse.up();
    const key = `opensquadron.members.pending.v1:mainnet-beta:${MULTISIG}:${payer}`;
    const receipt = await page.evaluate(k => JSON.parse(localStorage.getItem(k)!), key);
    expect(Object.keys(receipt).sort()).toEqual(["index", "lastValidBlockHeight", "signature"]);
    expect(receipt.index).toBe("1");
    await page.evaluate(() => (window as unknown as ReviewFixture).__sendWallet.cycle());
    await expect(page.getByTestId("wc-sign-retry")).toHaveText("Check status");
    await expect(page.getByTestId("wc-hold")).toHaveCount(0);
    expect(await sentCount(page)).toBe(1);
    await page.keyboard.press("Escape");
    await page.getByTestId("wc-check-status").click();
    await expect(page.getByTestId("wc-pending")).toContainText("different network");
    expect(await sentCount(page)).toBe(1);
    await openFixture(page, PAGE, "wc");
    await expect(page.getByTestId("wc-check-status")).toBeEnabled();
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
    await page.getByTestId("wc-check-status").click();
    await expect(page).toHaveURL(/\/proposals\/1$/);
    expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
    expect(await page.evaluate(() => (window as unknown as { __sendWallet: { calls: number } }).__sendWallet.calls)).toBe(0);
    expect(await sentCount(page)).toBe(0);
  });

  test("an unreadable receipt blocks creation for its exact member and network", async ({ page }) => {
    const key = `opensquadron.members.pending.v1:mainnet-beta:${MULTISIG}:${CONTROLLER}`;
    await page.addInitScript(k => {
      localStorage.setItem(k, "{");
      localStorage.setItem(k.replace("mainnet-beta", "devnet"), "{");
    }, key);
    await open(page);
    await expect(page.getByText(/saved receipt is unreadable/)).toBeVisible();
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
    await page.evaluate(k => {
      localStorage.removeItem(k);
      window.dispatchEvent(new StorageEvent("storage", { key: k }));
    }, key);
    await expect(page.getByTestId("wc-create")).toBeVisible();
    expect(await sentCount(page)).toBe(0);
  });
});

test.describe("stops and states", () => {
  test("health opens the requested setting and lists its voting consequences", async ({ page }) => {
    await open(page, { case: "default&edit=threshold" });
    await expect(page.getByTestId("wc-kind-threshold")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("wc-voting-math")).toContainText("2 rejections");
    await page.getByTestId("wc-threshold-more").click();
    await expect(page.getByTestId("wc-voting-math")).toContainText("Losing one voter");
    await page.getByTestId("wc-kind-timelock").click();
    await page.getByTestId("wc-timelock-input").fill("7776001");
    await expect(page.getByTestId("wc")).toContainText("90 days");
    await expect(page.getByTestId("wc-create")).toBeDisabled();
  });

  test("missing proposals withhold the removal counts and block creation", async ({ page }) => {
    await open(page, { case: "partial" });
    await expect(page.getByTestId("wc-error")).toBeVisible();
    await expect(page.getByTestId("wc-checks")).toHaveCount(0);
    await expect(page.getByTestId("wc-stale")).toHaveCount(0);
    await expect(page.getByTestId("wc-create")).toBeDisabled();
  });

  test("an agent cannot create a config proposal, even with Initiate permission", async ({ page }) => {
    await open(page, { wallet: AGENT });
    await expect(page.getByTestId("wc-stop")).toContainText("cannot propose");
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
  });

  test("the keyboard shortcut for an agent grants only Propose", async ({ page }) => {
    await open(page);
    await page.getByTestId("wc-propose-only").focus();
    await page.keyboard.press("Enter");
    for (const id of ["propose", "vote", "execute"]) {
      await expect(page.getByTestId(`wc-add-${id}`)).toHaveAttribute("aria-checked", String(id === "propose"));
    }
  });

  test("changed spending limits stop a completed hold before the wallet prompt", async ({ page }) => {
    await open(page, { case: "rich" });
    await page.getByTestId("wc-kind-remove").click();
    await page.getByTestId(`wc-remove-${TREASURER}`).click();
    await page.getByTestId("wc-create").click();
    await expect(page.getByTestId("wc-cost")).toBeVisible();
    await page.evaluate(() => {
      const chains = (window as unknown as { __opensquadronChange: Map<string, { limits: Map<string, unknown> }> }).__opensquadronChange;
      for (const chain of chains.values()) chain.limits.clear();
    });
    await hold(page, "wc-hold");
    await expect(page.getByTestId("wc-sign-failed")).toContainText("changed");
    await page.mouse.up();
    expect(await page.evaluate(() => (window as unknown as { __walletSigned?: number }).__walletSigned ?? 0)).toBe(0);
    expect(await sentCount(page)).toBe(0);
  });

  test("no wallet: nothing to create", async ({ page }) => {
    await open(page, { wallet: null });
    await expect(page.getByTestId("wc-stop")).toHaveText("Connect a wallet to create a proposal.");
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
  });

  test("watching only offers no create", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("opensquadron.watch.v1", "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf"));
    await open(page, { wallet: null });
    await expect(page.getByTestId("wc-stop")).toContainText("Watching only.");
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
  });

  test("a squadron with a config authority offers no create", async ({ page }) => {
    await open(page, { case: "authority" });
    await expect(page.getByTestId("wc-stop")).toContainText("The config authority controls changes.");
  });

  test("a key that cannot propose is told so", async ({ page }) => {
    await open(page, { wallet: DIRECTOR });
    await expect(page.getByTestId("wc-stop")).toHaveText("This key cannot propose in this squadron.");
  });

  test("loading keeps the form's place; an error offers a retry", async ({ page }) => {
    await open(page, { case: "loading", wallet: null });
    await expect(page.getByTestId("wc")).toHaveAttribute("data-state", "loading");
    await expect(page.getByTestId("wc-diff")).toBeVisible();
    await page.goto(`${PAGE}?case=error`);
    await expect(page.getByTestId("wc-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("wc-error-retry")).toHaveText("Try again");
  });
});

// Exercise the signed rules and the read-only preview independently.
test.describe("change effects", () => {
  const now = 1_796_385_600_000;
  const oldEnd = new Date(now + 360_000).toISOString();

  async function timing(page: Page, which = "timing", wallet: string | null = null) {
    await page.clock.setFixedTime(now);
    await open(page, { case: which + "&edit=timelock", wallet });
    await expect(page.getByTestId("wc-kind-timelock")).toHaveAttribute("aria-checked", "true");
  }

  async function layout(page: Page) {
    const check = await page.getByTestId("wc-impact").evaluate((panel) => {
      const rect = panel.getBoundingClientRect();
      const targets = [...panel.querySelectorAll("a, button, summary")]
        .map(el => el.getBoundingClientRect()).filter(b => b.width > 0);
      const rows = [...panel.querySelectorAll(".wc-schedule > div")].map(el => el.getBoundingClientRect())
        .filter(b => b.height > 0);
      const overlap = rows.some((a, i) => i > 0 && rows[i - 1]!.bottom > a.top) || targets.some((a, i) => targets.slice(i + 1).some(b =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top));
      return {
        inside: rows.every(b => b.left >= rect.left && b.right <= rect.right) && rect.left >= 0 && rect.right <= window.innerWidth &&
          targets.every(b => b.left >= rect.left && b.right <= rect.right),
        reachable: targets.length >= 2 && targets.every(b => b.height >= 48),
        spill: panel.scrollWidth > panel.clientWidth || document.documentElement.scrollWidth > window.innerWidth,
        overlap,
      };
    });
    expect(check).toEqual({ inside: true, reachable: true, spill: false, overlap: false });
  }

  test("zero and shorter waits compare a surviving approval and open its cancellation details by keyboard", async ({ page, isMobile }) => {
    const palette = isMobile ? "dark" : "light";
    await page.emulateMedia({ colorScheme: palette });
    await timing(page);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(palette);
    const press = page.getByTestId("wc-timelock-0");
    await page.getByTestId("wc-kind-timelock").focus();
    await page.keyboard.press("Tab");
    await expect(press).toBeFocused();
    await page.keyboard.press("Space");
    const panel = page.getByTestId("wc-impact");
    await expect(panel).toHaveAttribute("data-coverage", "known");
    await expect(panel).toContainText("2 approvals and the current wait of 10 min");
    await expect(panel).toContainText("could run immediately");
    await expect(panel).toContainText("may unlock sooner");
    await expect(page.getByTestId("wc-timelock-zero")).toBeVisible();
    const item = page.getByTestId("wc-wait-5");
    await expect(item).toContainText("Still approved");
    await expect(item).toContainText("1 of 2 votes to cancel");
    await expect(item).toContainText("No wait left");
    await expect(item.locator("time")).toHaveAttribute("datetime", oldEnd);
    await expect(panel.getByRole("link", { name: "Review open proposals" })).toHaveAttribute("href", /\/proposals\?tab=active$/);
    await layout(page);
    await page.keyboard.press("ArrowRight");
    await expect(page.getByTestId("wc-timelock-60")).toBeFocused();
    await expect(page.getByTestId("wc-timelock-input")).toHaveValue("60");
    await expect(item).toContainText("No wait left");
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
    const input = page.getByTestId("wc-timelock-input");
    await input.focus();
    await page.keyboard.press("Tab");
    const review = item.getByRole("link", { name: /Review #5/ });
    await expect(review).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/proposals\/5\?tab=active$/);
    await expect(page.getByTestId("s10-timing").locator("time")).toHaveAttribute("datetime", oldEnd);
    await expect(page.getByTestId("s10-cancel-count")).toHaveText("1 of 2 votes to cancel");
    expect(await sentCount(page)).toBe(0);
  });

  test("a longer wait uses the original approval, and lowering the threshold never cancels by itself", async ({ page, isMobile }) => {
    if (isMobile) await page.setViewportSize({ width: 320, height: 680 });
    await page.emulateMedia({ colorScheme: isMobile ? "light" : "dark" });
    await timing(page);
    await page.getByTestId("wc-timelock-3600").click();
    const item = page.getByTestId("wc-wait-5");
    await expect(item.locator("time").first()).toHaveAttribute("datetime", oldEnd);
    await expect(item.locator("time").last()).toHaveAttribute("datetime", new Date(now + 3_360_000).toISOString());
    await expect(page.getByTestId("wc-impact")).toContainText("cannot undo an execution");
    await layout(page);
    await page.getByTestId("wc-kind-threshold").click();
    await page.getByTestId("wc-threshold-less").click();
    await expect(item).toContainText("1 of 2 now, 1 of 1 after the change");
    await expect(item).toContainText("another eligible vote");
    await expect(item.locator("time")).toHaveAttribute("datetime", oldEnd);
    await expect(page.getByTestId("wc-impact")).toContainText("never automatic");
    await layout(page);
    await page.getByTestId("wc-threshold-more").click();
    await expect(page.getByTestId("wc-impact")).toHaveCount(0);
    await page.getByTestId("wc-threshold-more").click();
    await expect(item).toContainText("1 of 2 now, 1 of 3 after the change");
    await expect(item).not.toContainText("another eligible vote");
  });

  test("a partial history is qualified and only the frozen rule and fees enter the hold review", async ({ page }) => {
    await timing(page, "timing", CONTROLLER);
    await page.getByTestId("wc-timelock-0").click();
    await expect(page.getByTestId("wc-create")).toBeEnabled();
    const panel = page.getByTestId("wc-impact");
    await expect(panel).toHaveAttribute("data-coverage", "partial");
    await expect(panel).toContainText("Other approvals may exist");
    await expect(page.getByTestId("wc-wait-5")).toContainText("No wait left");
    await layout(page);
    await page.getByTestId("wc-create").click();
    await expect(page.getByTestId("wc-hold")).toHaveAccessibleName("Hold to create");
    await expect(page.getByTestId("wc-sign-rule")).toContainText("current wait of 10 min");
    await expect(page.getByTestId("wc-sign-rule")).toContainText("could run immediately");
    await expect(page.getByTestId("wc-cost")).toContainText("0.002005 SOL");
    await expect(page.getByTestId("wc-cost")).toContainText(CONTROLLER);
    await expect(page.getByRole("dialog").getByText(/Review #5/)).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("wc-hold")).toHaveCount(0);
    expect(await sentCount(page)).toBe(0);
  });

  test("unsafe input stays visible, an inconsistent delay never appears as an empty history", async ({ page }) => {
    await timing(page, "timing-inconsistent", CONTROLLER);
    const input = page.getByTestId("wc-timelock-input");
    for (const value of ["-1", "1.5", "1e3", "7776001"]) {
      await input.fill(value);
      await expect(input).toHaveValue(value);
      await expect(input).toHaveAttribute("aria-invalid", "true");
      await expect(input).toHaveAccessibleDescription(/whole seconds/);
      await expect(page.getByTestId("wc-create")).toBeDisabled();
      await expect(page.getByTestId("wc-impact")).toHaveCount(0);
    }
    await input.fill("0");
    await expect(page.getByTestId("wc-impact")).toHaveAttribute("data-coverage", "partial");
    await expect(page.getByTestId("wc-wait-5")).toHaveCount(0);
    await expect(page.getByTestId("wc-impact")).not.toContainText("No approved");
    await expect(page.getByTestId("wc-impact").getByRole("button", { name: "Refresh" })).toBeVisible();
    expect(await sentCount(page)).toBe(0);
  });

  test("older reads withhold estimates until refreshed and more approvals are keyboard accessible", async ({ page }) => {
    await timing(page, "timing-more");
    await page.getByTestId("wc-timelock-60").click();
    const panel = page.getByTestId("wc-impact");
    await expect(panel.locator("li:visible")).toHaveCount(3);
    const more = panel.locator("summary");
    await more.focus();
    await page.keyboard.press("Enter");
    await expect(panel.locator("li:visible")).toHaveCount(4);
    await layout(page);
    await page.clock.setFixedTime(now + 120_000);
    await page.getByTestId("wc-timelock-input").fill("180");
    await expect(panel).toHaveAttribute("data-coverage", "unknown");
    await expect(panel.locator("time")).toHaveCount(0);
    await expect(panel).toContainText("Waits unavailable");
    await expect(page.getByTestId("wc-stale")).toHaveCount(0);
    await page.getByTestId("wc-error-retry").click();
    await expect(panel).toHaveAttribute("data-coverage", "known");
    await expect(page.getByTestId("wc-wait-5")).toBeVisible();
  });

  test("missing reads or disagreement never create an assurance about timing", async ({ page }) => {
    await timing(page, "timing-disagree");
    await expect(page.getByTestId("wc")).toHaveAttribute("data-state", "error");
    await expect(page.getByTestId("wc-error")).toBeVisible();
    await expect(page.getByTestId("wc-timelock-input")).toBeDisabled();
    await expect(page.getByTestId("wc-timelock-0")).toBeDisabled();
    await expect(page.getByTestId("wc-impact")).toHaveCount(0);
    expect(await sentCount(page)).toBe(0);
  });
});

// ---- what was sent ----

interface Sent {
  txB64: string;
  multisig: string;
  limits: { address: string; members: string[] }[];
}

async function sentCount(page: Page): Promise<number> {
  return page.evaluate(() => {
    const chains = (window as unknown as { __opensquadronChange?: Map<string, { sent: string[] }> }).__opensquadronChange;
    return chains ? [...chains.values()].reduce((n, c) => n + c.sent.length, 0) : 0;
  });
}

async function created(page: Page): Promise<Sent> {
  const raw = await page.evaluate(() => {
    const chains = (window as unknown as { __opensquadronChange: Map<string, { sent: string[]; device: { multisig: string }; limits: Map<string, { dataB64: string }> }> }).__opensquadronChange;
    const chain = [...chains.values()][0]!;
    return { txB64: chain.sent[0]!, multisig: chain.device.multisig, limits: [...chain.limits].map(([address, info]) => ({ address, dataB64: info.dataB64 })) };
  });
  // The member lists are decoded here from the account bytes the chain holds, not read from the screen.
  const limits = raw.limits.map((l) => ({
    address: l.address,
    members: squads.accounts.SpendingLimit.fromAccountInfo({ data: Buffer.from(l.dataB64, "base64") } as never)[0].members.map((k) => k.toBase58()),
  }));
  return { txB64: raw.txB64, multisig: raw.multisig, limits };
}

function sdkAction(a: ConfigAction): squads.types.ConfigAction {
  switch (a.op) {
    case "addMember":
      return { __kind: "AddMember", newMember: { key: new PublicKey(a.newMember.key), permissions: { mask: Number(a.newMember.initiate) | (Number(a.newMember.vote) << 1) | (Number(a.newMember.execute) << 2) } } };
    case "removeMember":
      return { __kind: "RemoveMember", oldMember: new PublicKey(a.oldMember) };
    case "removeSpendingLimit":
      return { __kind: "RemoveSpendingLimit", spendingLimit: new PublicKey(a.spendingLimit) };
    default:
      throw new Error(`${a.op} is not part of these checks`);
  }
}

/** The transaction the screen sent must pass `verifyPrepared` against a hash of the expected actions built here with the SDK. */
function checkSent(sent: Sent, action: "config.create" | "config.createAndApprove", expected: ConfigAction[], creator: string) {
  const ix = squads.instructions.configTransactionCreate({
    multisigPda: new PublicKey(sent.multisig), transactionIndex: 1n, creator: new PublicKey(creator), rentPayer: new PublicKey(creator), actions: expected.map(sdkAction),
  });
  const data = Uint8Array.from(ix.data);
  const hash = sha256Hex(data.subarray(8, data.length - 1));
  const tx = VersionedTransaction.deserialize(Buffer.from(sent.txB64, "base64"));
  // The wallet's answer carries the fee payer's signature; verifyPrepared checks the unsigned bytes.
  expect(tx.signatures[0]!.some((b) => b !== 0)).toBe(true);
  tx.signatures[0] = new Uint8Array(64);
  const unsignedB64 = Buffer.from(tx.serialize()).toString("base64");
  const outer = TransactionMessage.decompile(tx.message).instructions;
  const budget = outer.find((i) => i.programId.equals(ComputeBudgetProgram.programId) && i.data[0] === 2);
  const names = ["config_transaction_create", "proposal_create", ...(action === "config.createAndApprove" ? ["proposal_approve"] : [])];
  const prepared = { txB64: unsignedB64, purpose: "proposal.create" as const, multisig: sent.multisig, transactionIndex: "1", feePayer: creator, requiredSigners: [creator],
    squadsInstructions: names, preludePrograms: [], computeUnitLimit: budget ? budget.data.readUInt32LE(1) : 0, lastValidBlockHeight: 1 };
  const result = verifyPrepared(prepared, creator, { action, multisig: sent.multisig, vaultIndex: null, transactionIndex: "1", payloadHash: hash });
  expect(result.ok, result.ok ? "" : result.refusal.message).toBe(true);
}

test.describe("registered agent permissions", () => {
  for (const failed of [false, true]) test(failed ? "recheck an unavailable service" : "protect a paused key before it joins", async ({ page }) => {
    let outage = failed;
    let lookups = 0;
    await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary: null, rpcSecondary: null,
      serverUrl: location.origin, explorer: "solscan",
    })));
    await page.route("**/v1/squadrons/*/agent", async route => {
      lookups++;
      if (outage) return route.fulfill({ status: 502, json: {} });
      return route.fulfill({ json: { key: NEW_KEY, label: "Test agent", multisig: MULTISIG, state: "paused",
        mode: "rule", provider: "none", duties: ["watch"], createdAt: 123, rentLamports: "3000000", proposalsCreated: 3 } });
    });
    await open(page);
    await page.getByTestId("wc-add-key").fill(NEW_KEY);
    const stop = page.getByTestId("wc-stop");
    if (outage) {
      await expect(stop).toContainText("Couldn’t check");
      await expect(page.getByTestId("wc-create")).toHaveCount(0);
      await stop.getByRole("button", { name: "I verified who controls this key" }).click();
      await expect(page.getByTestId("wc-create")).toBeEnabled();
      await page.getByTestId("wc-add-key").fill(NEW_KEY.slice(0, 9));
      await expect(page.getByTestId("wc-create")).toBeDisabled();
      await page.getByTestId("wc-add-key").fill(NEW_KEY);
      await expect(stop).toContainText("Couldn’t check");
      outage = false;
      await stop.getByRole("button", { name: "Retry" }).click();
    }
    await expect(stop).toContainText("An agent can propose only");
    expect(lookups).toBeGreaterThan(0);
    await expect(page.getByTestId("wc-create")).toHaveCount(0);
    await page.getByTestId("wc-propose-only").click();
    await deviceReady(page);
    await expect(page.getByTestId("wc-create")).toBeEnabled();
  });
});

type ReviewFixture = { __sendWallet: WalletControl; cycledAfterResponse?: boolean };

test.describe("review session", () => {
  async function review(page: Page, limits = false) {
    await open(page, { signed: true, limits });
    if (limits) await page.getByTestId("s31-remove-0").click();
    else {
      await page.getByTestId("wc-add-key").fill(NEW_KEY);
      await page.getByTestId("wc-create").click();
    }
    await expect(page.getByTestId("wc-hold")).toBeEnabled();
  }

  async function cycle(page: Page) {
    await page.evaluate(() => (window as unknown as ReviewFixture).__sendWallet.cycle());
  }

  async function ended(page: Page, prompts: number) {
    await expect(page.getByTestId("wc-hold")).toHaveCount(0);
    await expect(page.getByTestId("wc-sign-ended")).toContainText("Wallet session ended");
    await expect(page.getByTestId("wc-sign-retry")).toHaveCount(0);
    const calls = await page.evaluate(() => {
      const wallet = (window as unknown as ReviewFixture).__sendWallet;
      return [wallet.calls, wallet.responses, Object.keys(localStorage).filter(k => k.startsWith("opensquadron.members.pending.")).length];
    });
    expect(calls).toEqual([prompts, prompts, 0]);
    expect(await sentCount(page)).toBe(0);
  }

  for (const scope of ["Members", "Limits"]) test(`${scope} requires a new review after returning to the original account`, async ({ page }) => {
    const limits = scope === "Limits";
    await review(page, limits);
    await cycle(page);
    await ended(page, 0);
    const close = page.getByRole("button", { name: "Return to changes" });
    await expect(close).toBeFocused();
    await close.press("Enter");
    await expect(page.getByTestId("wc-sign")).toHaveCount(0);
    if (!limits) await expect(page.getByTestId("wc-add-key")).toHaveValue(NEW_KEY);
    if (limits) await page.getByTestId("s31-keys-0").locator("summary").click();
    const limit = limits ? await page.getByTestId("s31-address-0").innerText() : "";
    await page.getByTestId(limits ? "s31-remove-0" : "wc-create").click();
    const button = page.getByTestId("wc-hold");
    await expect(button).toBeEnabled();
    if (limits) await expect(page.getByTestId("wc-sign-action-0")).toContainText(limit);
    await page.evaluate(() => (window as unknown as ReviewFixture).__sendWallet.unchanged());
    await button.focus();
    await page.keyboard.down("Space");
    await expect(page).toHaveURL(/\/proposals\/1$/, { timeout: 10_000 });
    await page.keyboard.up("Space");
    expect(await sentCount(page)).toBe(1);
    const sent = await created(page);
    const payer = await verifiedPayer(page, sent.txB64);
    const change: ConfigAction = limits
      ? { op: "removeSpendingLimit", spendingLimit: limit }
      : { op: "addMember", newMember: { key: NEW_KEY, initiate: true, vote: true, execute: true } };
    checkSent(sent, "config.create", [change], payer);
  });

  test("account change during a hold disarms creation", async ({ page }) => {
    await review(page);
    await hold(page, "wc-hold");
    await expect(page.getByTestId("wc-hold")).toHaveAttribute("data-phase", "holding");
    await cycle(page);
    await page.mouse.up();
    await ended(page, 0);
  });

  test("account change while signing discards the valid late response", async ({ page }) => {
    await review(page);
    await page.evaluate(() => { (window as unknown as ReviewFixture).__sendWallet.next = "delay"; });
    await hold(page, "wc-hold");
    await page.waitForFunction(() => !!(window as unknown as ReviewFixture).__sendWallet.release);
    await page.mouse.up();
    await page.evaluate(() => {
      const wallet = (window as unknown as ReviewFixture).__sendWallet;
      wallet.cycle();
      wallet.release!();
    });
    await page.waitForFunction(() => (window as unknown as ReviewFixture).__sendWallet.responses === 1);
    await ended(page, 1);
  });

  test("a submission already received keeps its status after an account cycle", async ({ page }) => {
    await review(page);
    await page.evaluate(() => {
      type Port = { device: { rpc: { confirm: (...args: unknown[]) => Promise<unknown> } } };
      const fixture = window as unknown as ReviewFixture & { __opensquadronChange: Map<string, Port> };
      const rpc = [...fixture.__opensquadronChange.values()][0]!.device.rpc;
      const confirm = rpc.confirm;
      rpc.confirm = async (...args) => {
        const result = await confirm(...args);
        fixture.cycledAfterResponse = true;
        fixture.__sendWallet.cycle();
        return result;
      };
    });
    await hold(page, "wc-hold");
    await expect(page).toHaveURL(/\/proposals\/1$/, { timeout: 10_000 });
    await page.mouse.up();
    expect(await page.evaluate(() => {
      const fixture = window as unknown as ReviewFixture;
      return [fixture.cycledAfterResponse, fixture.__sendWallet.calls, fixture.__sendWallet.responses];
    })).toEqual([true, 1, 1]);
    expect(await sentCount(page)).toBe(1);
    expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.startsWith("opensquadron.members.pending.")))).toBe(false);
  });

  test("account change after signing but before reserving a receipt stops submission", async ({ page }) => {
    await review(page);
    await page.evaluate(() => {
      const wallet = (window as unknown as ReviewFixture).__sendWallet;
      const fetch = window.fetch.bind(window);
      window.fetch = async (url, init) => {
        if (wallet.responses === 1 && String(url) === "https://test-vault-b.invalid" && init?.method === "POST" &&
            JSON.parse(String(init.body)).method === "getGenesisHash") {
          window.fetch = fetch;
          (window as unknown as ReviewFixture).cycledAfterResponse = true;
          wallet.cycle();
        }
        return fetch(url, init);
      };
    });
    await hold(page, "wc-hold");
    await page.waitForFunction(() => (window as unknown as ReviewFixture).cycledAfterResponse, undefined, { timeout: 6_000 });
    await page.mouse.up();
    await expect(page.getByTestId("wc-sign-ended").or(page.getByTestId("wc-toast"))).toBeVisible();
    expect(await sentCount(page)).toBe(0);
    await ended(page, 1);
  });
});
