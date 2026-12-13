/**
 * S04 Create squadron on the fixture chain. The numbers are the targets of
 * docs/design/screens/cut1/S04-create-squadron.md; the last tests create a squadron through the
 * screen and decode what was sent.
 */
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import { attachEd25519Wallet, signTransactionBytes } from "../../../../e2e/support/wallet.ts";
import type { CreateSquadronArgs, PreparedTx } from "@opensquadron/contracts";
import { multisigPda, vaultPda, verifyPrepared } from "@opensquadron/txcheck";
import { GENESIS_HASH } from "../../../app/cluster.ts";
import { recoveryKey } from "../receipt.ts";
import type { createBank } from "../dev/chain.ts";
import { shownHash } from "../model.ts";
import { FOUNDER, READ_AT, SECOND, THIRD } from "./constants.ts";
import { walletInit } from "./fakeWallet.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";

const PAGE = "/src/features/create/e2e/harness.html";
const phone = (info: TestInfo) => info.project.name === "phone";

test.beforeEach(async ({ page }) => {
  await page.route(/^https?:\/\/(?!localhost:\d+\/)/, (route) => route.abort());
});

async function mount(page: Page, query = "") {
  let networkChanged = false;
  const failed = (r: import("@playwright/test").Request) => {
    if (r.resourceType() === "script" && r.failure()?.errorText === "net::ERR_NETWORK_CHANGED") networkChanged = true;
  };
  page.on("requestfailed", failed);
  try {
    await page.goto(PAGE + query);
    try { await page.getByTestId("s04").waitFor({ timeout: 20_000 }); }
    catch (error) {
      // Only restart a failed Vite module load, before any interaction or signing attempt.
      if (!networkChanged) throw error;
      await page.goto(PAGE + query);
      await page.getByTestId("s04").waitFor({ timeout: 20_000 });
    }
  } finally { page.off("requestfailed", failed); }
}

async function open(page: Page, o: { query?: string; wallet?: boolean; refuse?: boolean; watch?: boolean; signer?: Keypair; bridge?: string } = {}) {
  const wallet = o.signer && await attachEd25519Wallet(page, o.signer, { name: "Solflare", autoConnect: false });
  if (!wallet && o.wallet !== false && !o.watch) await page.addInitScript(walletInit, { address: o.bridge ?? FOUNDER, refuse: o.refuse ?? false, bridge: !!o.bridge });
  if (o.watch) await page.addInitScript((k) => localStorage.setItem("opensquadron.watch.v1", k), THIRD);
  await page.clock.setFixedTime(READ_AT + 4_000);
  await mount(page, o.query);
  if (o.wallet !== false && !o.watch) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
  return wallet;
}

async function threeMembers(page: Page) {
  await page.getByTestId("s04-member-2-address").fill(SECOND);
  await page.getByTestId("s04-add-member").click();
  await page.getByTestId("s04-member-3-address").fill(THIRD);
}

async function hold(page: Page, testId: string) {
  const btn = page.getByTestId(testId);
  await expect(btn).toBeEnabled();
  const box = (await btn.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
}

const mark = (page: Page, id: string) => page.getByTestId(`s04-health-${id}`).getAttribute("data-mark");

test.describe("defaults", () => {
  test("autonomous, a time lock above zero, rent collector Vault 0", async ({ page }) => {
    await open(page);
    await expect(page.getByTestId("s04-timelock-3600")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("s04-rent-collector-vault0")).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("s04-health-h1-evidence")).toHaveText("1 h between approval and execute.");
    expect(await mark(page, "h1")).toBe("pass");
    await expect(page.getByTestId("s04-health-h3-evidence")).toHaveText("No config authority. Changes need a vote.");
    expect(await mark(page, "h3")).toBe("pass");
    // You come first with every chip on; the second row is empty and has every chip on too.
    for (const n of [1, 2]) for (const c of ["propose", "vote", "execute"]) await expect(page.getByTestId(`s04-member-${n}-${c}`)).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("s04-member-1")).toContainText("You");
    await expect(page.getByTestId("s04-member-2-address")).toHaveValue("");
    await expect(page.getByTestId("s04-fee")).toContainText("0.01 SOL");
    await expect(page.getByTestId("s04-fee")).toContainText("read from chain");
  });

  test("a second member makes the threshold 2 of 2 and the sentence follows", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await expect(page.getByTestId("s04-threshold-value")).toHaveText("2 of 2");
    await expect(page.getByTestId("s04-threshold-sentence")).toHaveText("2 of 2 members must approve.");
    expect(await mark(page, "h2")).toBe("pass");
    await expect(page.getByTestId("s04-health-summary")).toHaveText("5 of 5 checks pass");
  });
});

test.describe("the health preview follows the form", () => {
  test("threshold 1 of 3 is a stop line in the form and in the preview", async ({ page }) => {
    await open(page);
    await threeMembers(page);
    await expect(page.getByTestId("s04-threshold-value")).toHaveText("2 of 3");
    await page.getByTestId("s04-threshold-less").click();
    await expect(page.getByTestId("s04-threshold-line")).toHaveText("1 of 3 lets one key move funds alone.");
    await expect(page.getByTestId("s04-health-h2-evidence")).toHaveText("1 of 3 lets one key move funds alone.");
    expect(await mark(page, "h2")).toBe("stop");
    await expect(page.getByTestId("s04-health-summary")).toHaveText("1 check fails");
    await page.getByTestId("s04-threshold-more").click();
    expect(await mark(page, "h2")).toBe("pass");
  });

  test("a custom time lock of 0 is a review line; above 0 it passes again", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-timelock-custom").click();
    await page.getByTestId("s04-timelock-seconds").fill("0");
    await expect(page.getByTestId("s04-timelock-line")).toHaveText("No wait between approval and execute.");
    expect(await mark(page, "h1")).toBe("review");
    await expect(page.getByTestId("s04-health-summary")).toHaveText("1 check needs a look");
    await page.getByTestId("s04-timelock-seconds").fill("90");
    await expect(page.getByTestId("s04-timelock-line")).toHaveCount(0);
    await expect(page.getByTestId("s04-health-h1-evidence")).toHaveText("90 s between approval and execute.");
    expect(await mark(page, "h1")).toBe("pass");
  });

  test("rent collector None is a review line", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-rent-collector-none").click();
    await expect(page.getByTestId("s04-rent-line")).toHaveText("Rent from closed proposals stays locked.");
  });

  test("a change shows in the preview in the same frame", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    const frames = await page.evaluate(() => new Promise<string[]>((resolve) => {
      const tag = () => document.querySelector('[data-testid="s04-health-h1-evidence"]')?.textContent ?? "";
      const seen: string[] = [tag().replace(/\u00a0/g, " ")];
      (document.querySelector('[data-testid="s04-timelock-86400"]') as HTMLElement).click();
      // One frame later the preview already shows the change.
      requestAnimationFrame(() => { seen.push(tag().replace(/\u00a0/g, " ")); resolve(seen); });
    }));
    expect(frames[0]).toBe("1 h between approval and execute.");
    expect(frames[1]).toBe("24 h between approval and execute.");
  });
});

test.describe("numeric targets", () => {
  test("member rows 56 px or more, chips and stepper 44 px or more", async ({ page }) => {
    await open(page);
    await threeMembers(page);
    for (const n of [1, 2, 3]) {
      expect((await page.getByTestId(`s04-member-${n}`).boundingBox())!.height).toBeGreaterThanOrEqual(56);
      for (const c of ["propose", "vote", "execute"]) {
        const b = (await page.getByTestId(`s04-member-${n}-${c}`).boundingBox())!;
        expect(b.height).toBeGreaterThanOrEqual(44);
        expect(b.width).toBeGreaterThanOrEqual(44);
      }
    }
    for (const id of ["s04-threshold-less", "s04-threshold-more"]) {
      const b = (await page.getByTestId(id).boundingBox())!;
      expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(44);
    }
    for (const id of ["s04-timelock-60", "s04-rent-collector-none"]) expect((await page.getByTestId(id).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test("58 and 42 percent columns at 1280; one column with the preview after the form at 390", async ({ page }, info) => {
    await open(page);
    const form = (await page.locator(".s04-form").boundingBox())!;
    const preview = (await page.locator(".s04-preview").boundingBox())!;
    if (phone(info)) {
      expect(preview.y).toBeGreaterThanOrEqual(form.y + form.height);
      expect(Math.abs(form.width - preview.width)).toBeLessThanOrEqual(1);
    } else {
      const total = form.width + preview.width;
      expect(Math.abs(form.width / total - 0.58)).toBeLessThanOrEqual(0.02);
      expect(Math.abs(preview.width / total - 0.42)).toBeLessThanOrEqual(0.02);
      expect(Math.abs(form.y - preview.y)).toBeLessThanOrEqual(1);
    }
  });

  test("the creation fee is one line at 1280 and two at 390", async ({ page }, info) => {
    await open(page);
    const [label, value, source] = await page.getByTestId("s04-fee").evaluate((el) => [...el.children].map((c) => { const b = c.getBoundingClientRect(); return [b.top, b.bottom]; }));
    // The label and the value share a line; the source is on it at 1280 and under it at 390.
    expect(Math.abs(label![1]! - value![1]!)).toBeLessThanOrEqual(8);
    if (phone(info)) expect(source![0]!).toBeGreaterThanOrEqual(value![1]! - 1);
    else expect(Math.abs(source![1]! - value![1]!)).toBeLessThanOrEqual(8);
  });

  test("the create button is the bottom of the preview card at 1280 and a dock above the inset at 390", async ({ page }, info) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    const create = (await page.getByTestId("s04-create").boundingBox())!;
    expect(create.height).toBe(52);
    if (phone(info)) {
      const vh = page.viewportSize()!.height;
      expect(Math.abs(create.y + create.height + 16 - vh)).toBeLessThanOrEqual(2);
    } else {
      const card = (await page.locator(".s04-preview").boundingBox())!;
      const keyline = (await page.getByTestId("s04-keyline").boundingBox())!;
      expect(create.y + create.height).toBeLessThan(keyline.y);
      expect(card.y + card.height - (keyline.y + keyline.height)).toBeLessThanOrEqual(24);
    }
  });

  test("inputs are 16 px or more so a phone does not zoom", async ({ page }) => {
    await open(page);
    for (const id of ["s04-name", "s04-member-2-address"]) {
      expect(await page.getByTestId(id).evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    }
  });

  test("no sideways scroll", async ({ page }) => {
    await open(page);
    await threeMembers(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});

test.describe("states", () => {
  test("an address that is not one shows its message and stops creating", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill("7xKXtg2CW87d97");
    await expect(page.getByTestId("s04-member-2")).toContainText("That is not a Solana address.");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
  });

  test("a key twice is refused", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(FOUNDER);
    await expect(page.getByTestId("s04-member-2")).toContainText("That key is already a member.");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
  });

  test("a column of chips with nobody in it stops creating", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-member-1-execute").click();
    await page.getByTestId("s04-member-2-execute").click();
    await expect(page.getByTestId("s04-members-need")).toHaveText("Someone must be able to propose, vote and execute.");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
  });

  test("watching only: no create button, a line that says why", async ({ page }) => {
    await open(page, { watch: true });
    await expect(page.getByTestId("s04-stop")).toContainText("Watching only.");
    await expect(page.getByTestId("s04-create")).toHaveCount(0);
  });

  test("no wallet: a way to connect", async ({ page }) => {
    await open(page, { wallet: false });
    await expect(page.getByTestId("s04-stop")).toContainText("Connect a wallet to create a squadron.");
  });

  test("loading keeps the layout: the fee row is the same height as when it has arrived", async ({ page }) => {
    await open(page, { query: "?chain=hang" });
    const loading = (await page.getByTestId("s04-fee").boundingBox())!;
    await expect(page.getByTestId("s04-fee")).toHaveAttribute("data-state", "loading");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    await page.goto(`${PAGE}`);
    await page.getByTestId("s04-fee").and(page.locator('[data-state="ready"]')).waitFor();
    const ready = (await page.getByTestId("s04-fee").boundingBox())!;
    expect(Math.abs(loading.height - ready.height)).toBeLessThanOrEqual(1);
  });

  test("a failed read says so next to the fee and Try again reads again", async ({ page }) => {
    await open(page, { query: "?chain=down" });
    await expect(page.getByTestId("s04-error")).toContainText("The creation fee did not load.");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    await page.getByTestId("s04-retry").click();
    await expect(page.getByTestId("s04-error")).toBeVisible();
  });

  test("endpoints that disagree are a stop", async ({ page }) => {
    await open(page, { query: "?chain=split" });
    await expect(page.getByTestId("s04-error")).toContainText("Endpoints disagree. Nothing to sign.");
  });

  test("a fee that fails to refresh keeps the last value and is marked Stale", async ({ page }) => {
    await open(page, { query: "?chain=flaky" });
    await expect(page.getByTestId("s04-fee")).toContainText("0.01 SOL");
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await expect(page.getByTestId("s04-create")).toBeEnabled();
    expect(await feeReads(page)).toBe(1);
    // The first read answered; the next one, when the page comes back to the front, fails.
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByTestId("s04-stale")).toContainText("The creation fee did not refresh. This is the last read.");
    await expect(page.getByTestId("s04-fee")).toContainText("0.01 SOL");
    await expect(page.getByTestId("s04-fee")).toHaveAttribute("data-state", "stale");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    expect(await feeReads(page)).toBe(2);
    await page.getByTestId("s04-name").fill("Editable draft");
    await page.getByTestId("s04-stale").getByRole("button").click();
    await expect(page.getByTestId("s04-stale")).toBeVisible();
    expect(await feeReads(page)).toBe(3);
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    await expect(page.getByTestId("s04-member-2-address")).toHaveValue(SECOND);
    await expect(page.getByTestId("s04-name")).toHaveValue("Editable draft");
    await noPrompt(page);
  });
});

type FeeFixture = Window & {
  __opensquadronCreateBanks: Map<string, ReturnType<typeof createBank>>;
  __walletSigned?: number;
  releaseFee: () => void;
};

const feeReads = (page: Page) => page.evaluate(key =>
  (window as unknown as FeeFixture).__opensquadronCreateBanks.get(key)!.reads, FOUNDER);
const changeFee = (page: Page) => page.evaluate(key =>
  (window as unknown as FeeFixture).__opensquadronCreateBanks.get(key)!.setFee(10_000_001n), FOUNDER);
const checkFee = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

async function noPrompt(page: Page) {
  expect(await page.evaluate(() => (window as unknown as FeeFixture).__walletSigned ?? 0)).toBe(0);
  expect(await sentTx(page)).toHaveLength(0);
}

test.describe("fee freshness", () => {
  test("a late read cannot enable review or supply the previous estimate across a provider change", async ({ page }) => {
    await open(page);
    const fee = page.getByTestId("s04-fee");
    const review = page.getByTestId("s04-create");
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await expect(review).toBeEnabled();
    await page.evaluate(key => {
      const fixture = window as unknown as FeeFixture;
      const bank = fixture.__opensquadronCreateBanks.get(key)!;
      const read = bank.rpc.readVerified;
      let round = 0;
      bank.rpc.readVerified = async (...args) => {
        const result = await read(...args);
        if (++round === 1) await new Promise<void>(resolve => { fixture.releaseFee = resolve; });
        else if (round === 2) result.read.accounts[0]!.dataHash = "0".repeat(64);
        return result;
      };
    }, FOUNDER);
    await checkFee(page);
    await expect(fee).toHaveAttribute("data-state", "refreshing");
    await expect(fee).toContainText("0.01 SOL");
    await expect(review).toBeDisabled();
    await page.getByTestId("s04-name").fill("Still editable");
    await page.evaluate(key => {
      localStorage.setItem(key, JSON.stringify({ version: 1, network: "mainnet-beta", serverUrl: "",
        rpcPrimary: "https://alpha.test", rpcSecondary: "https://bravo.test", explorer: "solscan" }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, STORAGE_KEY);
    await expect(page.getByTestId("s04-error")).toContainText("Endpoints disagree");
    await page.evaluate(() => (window as unknown as FeeFixture).releaseFee());
    await expect(fee).toHaveAttribute("data-state", "error");
    await expect(fee).not.toContainText("0.01 SOL");
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await expect(review).toBeDisabled();
    await changeFee(page);
    await page.getByTestId("s04-retry").click();
    await expect(fee).toContainText("0.010000001 SOL");
    await expect(review).toBeEnabled();
    await noPrompt(page);
  });

  test("one lamport of drift between display and review requires a new review before any hold", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await expect(page.getByTestId("s04-fee")).toContainText("0.01 SOL");
    await changeFee(page);
    await page.getByTestId("s04-create").click();
    await expect(page.getByText(/The creation fee changed/)).toBeVisible();
    await expect(page.getByTestId("s04-hold")).toHaveCount(0);
    await expect(page.getByTestId("s04-fee")).toContainText("0.010000001 SOL");
    await expect(page.getByTestId("s04-member-2-address")).toHaveValue(SECOND);
    await page.getByTestId("s04-create").click();
    await expect(page.getByTestId("s04-sign-summary")).toContainText("0.010000001 SOL");
    await noPrompt(page);
  });

  test("a failed refresh retires an already prepared hold while preserving the draft and last estimate", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-create").click();
    await expect(page.getByTestId("s04-hold")).toBeVisible();
    await page.evaluate(key => {
      const bank = (window as unknown as FeeFixture).__opensquadronCreateBanks.get(key)!;
      bank.rpc.readVerified = async () => { throw Error("Synthetic outage"); };
    }, FOUNDER);
    await checkFee(page);
    await expect(page.getByTestId("s04-stale")).toBeVisible();
    await expect(page.getByTestId("s04-fee")).toContainText("0.01 SOL");
    await expect(page.getByTestId("s04-hold")).toHaveCount(0);
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    await expect(page.getByTestId("s04-member-2-address")).toHaveValue(SECOND);
    await noPrompt(page);
  });

  test("the pre-wallet check still rejects one lamport of drift after review", async ({ page }) => {
    await open(page);
    await threeMembers(page);
    await page.getByTestId("s04-create").click();
    await expect(page.getByTestId("s04-sign-summary")).toContainText("0.01 SOL");
    await changeFee(page);
    await hold(page, "s04-hold");
    await expect(page.getByTestId("s04-sign-failed")).toContainText("cost or your balance changed");
    await page.mouse.up();
    await noPrompt(page);
  });
});

async function sentTx(page: Page) {
  return page.evaluate(() => {
    const banks = (window as unknown as { __opensquadronCreateBanks: Map<string, { sent: string[] }> }).__opensquadronCreateBanks;
    return [...banks.values()].flatMap((b) => b.sent);
  });
}

test.describe("creating", () => {
  test("hold, result, and the sent transaction creates exactly the squadron shown", async ({ page }) => {
    const signer = Keypair.generate();
    const host = await open(page, { signer });
    const founder = signer.publicKey.toBase58();
    await page.getByTestId("s04-name").fill("Treasury");
    await threeMembers(page);
    await page.getByTestId("s04-member-3-execute").click();
    await page.getByTestId("s04-create").click();
    await expect(page.getByTestId("s04-sign-summary")).toContainText("3 members");
    await expect(page.getByTestId("s04-sign-summary")).toContainText("2 of 3");
    await expect(page.getByTestId("s04-sign-summary")).toContainText("1 h");
    await expect(page.getByTestId("s04-sign-summary")).toContainText("Vault 0");
    // A tap is not a signature: nothing is sent until the hold completes.
    await page.getByTestId("s04-hold").click().catch(() => undefined);
    expect(await sentTx(page)).toHaveLength(0);
    await hold(page, "s04-hold");
    await expect(page.getByTestId("s04-result")).toBeVisible({ timeout: 10_000 });
    await page.mouse.up();
    await expect(page.getByTestId("s04-result")).toContainText("Squadron created");
    expect(host!.signedSignatures).toHaveLength(1);

    const sent = await sentTx(page);
    expect(sent).toHaveLength(1);
    const tx = VersionedTransaction.deserialize(Buffer.from(sent[0]!, "base64"));
    const keys = tx.message.staticAccountKeys.slice(0, tx.message.header.numRequiredSignatures).map((k) => k.toBase58());
    const args: CreateSquadronArgs = {
      creator: founder,
      members: [
        { key: founder, initiate: true, vote: true, execute: true, kind: "human" },
        { key: SECOND, initiate: true, vote: true, execute: true, kind: "human" },
        { key: THIRD, initiate: true, vote: true, execute: false, kind: "human" },
      ],
      threshold: 2,
      timeLockSec: 3600,
      rentCollector: "vault0",
    };
    const multisig = await page.getByTestId("s04-result-address").innerText();
    expect(tx.signatures[0]!.some((b) => b !== 0)).toBe(true);
    // verifyPrepared checks the pre-wallet message and rejects an already signed fee payer.
    tx.signatures[0] = new Uint8Array(64);
    const prepared: PreparedTx = { txB64: Buffer.from(tx.serialize()).toString("base64"), purpose: "squadron.create", multisig: keys[1] ? await derive(keys[1]) : "", feePayer: founder, requiredSigners: keys, squadsInstructions: ["multisig_create_v2"], preludePrograms: [], computeUnitLimit: 0, lastValidBlockHeight: 1 };
    const result = verifyPrepared(prepared, founder, { action: "squadron.create", multisig: prepared.multisig, vaultIndex: null, transactionIndex: null, payloadHash: shownHash(args, prepared.multisig) });
    expect(result.ok, result.ok ? "" : result.refusal.message).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(multisig.replace(/\s/g, "")).toContain(prepared.multisig.slice(0, 4));
    const decoded = result.tx.squads[0]!.decoded;
    if (decoded.name !== "multisig_create_v2") throw new Error("unreachable");
    expect(decoded.args.configAuthority).toBeNull();
    expect(decoded.args.timeLock).toBe(3600);
    expect(decoded.args.threshold).toBe(2);
    expect(decoded.args.rentCollector).toBe(vaultPda(prepared.multisig, 0));
    expect(decoded.args.members.map((m) => m.mask)).toEqual([7, 7, 3]);
    // The device signature survived the wallet round trip.
    expect(tx.signatures[1]!.some((b) => b !== 0)).toBe(true);

    await page.getByTestId("s04-open").click();
    await expect(page).toHaveURL(new RegExp(`/s/${prepared.multisig}$`));
  });

  test("releasing the hold early sends nothing", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-create").click();
    await page.getByTestId("s04-hold").waitFor();
    await hold(page, "s04-hold");
    await page.waitForTimeout(400);
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect(await sentTx(page)).toHaveLength(0);
    await expect(page.getByTestId("s04-hold")).toHaveAttribute("data-phase", "idle");
  });

  test("a wallet that does not sign says so and Try again builds again", async ({ page }) => {
    await open(page, { refuse: true });
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-create").click();
    await page.getByTestId("s04-hold").waitFor();
    await hold(page, "s04-hold");
    await expect(page.getByTestId("s04-sign-failed")).toHaveText("Solflare did not sign.", { timeout: 10_000 });
    await page.mouse.up();
    expect(await sentTx(page)).toHaveLength(0);
    await page.getByTestId("s04-sign-retry").click();
    await expect(page.getByTestId("s04-hold")).toBeVisible();
  });
});

/** The squadron a create key makes, by the Squads derivation. */
async function derive(createKey: string): Promise<string> {
  const { multisigPda } = await import("@opensquadron/txcheck");
  return multisigPda(createKey);
}
test.describe("safe setup", () => {
  test("paste a complete list, keep each permission, and never silently reduce an explicit threshold", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-execute").click();
    await page.getByTestId("s04-paste").click();
    const list = page.getByTestId("s04-list");
    await expect(list).toBeFocused();
    await list.fill([SECOND, SECOND].join("\n"));
    await page.getByTestId("s04-import").click();
    await expect(list).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("s04-member-2-address")).toHaveValue("");
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    await list.fill([SECOND, THIRD].join("\n"));
    await page.getByTestId("s04-import").click();
    await expect(page.getByTestId("s04-member-2-execute")).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByTestId("s04-member-3-address")).toHaveValue(THIRD);
    await expect(page.getByTestId("s04-threshold-value")).toHaveText("2 of 3");
    await page.getByTestId("s04-threshold-more").click();
    await page.getByTestId("s04-member-2-vote").click();
    await expect(page.getByTestId("s04-create")).toBeDisabled();
    await page.getByTestId("s04-majority").click();
    await expect(page.getByTestId("s04-create")).toBeEnabled();
    await page.getByTestId("s04-member-2-propose").click();
    await expect(page.getByTestId("s04-create")).toBeDisabled();
  });

  test("corrupted addresses, oversized seconds and hidden decimals never reach review", async ({ page }) => {
    await open(page);
    const field = page.getByTestId("s04-member-2-address");
    for (const value of [SECOND + " " + THIRD, "1".repeat(32), SECOND.slice(0, 6) + " " + SECOND.slice(6), "a".repeat(500)]) {
      await field.fill(value);
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByTestId("s04-create")).toBeDisabled();
    }
    await field.fill(SECOND);
    await page.getByTestId("s04-timelock-3600").focus();
    await page.keyboard.press("End");
    const seconds = page.getByTestId("s04-timelock-seconds");
    for (const value of ["-1", "01", "1.5", "77760000", "1e2", "3\n0"]) {
      await seconds.fill(value);
      await expect(seconds).toHaveValue(value);
      await expect(seconds).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByTestId("s04-create")).toBeDisabled();
    }
    await seconds.fill("7776000");
    await expect(page.getByTestId("s04-create")).toBeEnabled();
  });

  test("review shows the full key and permissions, costs, risky choices and a required acknowledgment", async ({ page }) => {
    await open(page);
    await threeMembers(page);
    await page.getByTestId("s04-member-3-execute").click();
    await page.getByTestId("s04-threshold-less").click();
    await page.getByTestId("s04-timelock-custom").click();
    await page.getByTestId("s04-timelock-seconds").fill("0");
    await page.getByTestId("s04-rent-collector-none").click();
    await page.getByTestId("s04-create").click();
    const members = page.getByTestId("s04-sign-members");
    for (const key of [FOUNDER, SECOND, THIRD]) await expect(members).toContainText(key);
    await expect(members.getByRole("listitem").last()).not.toContainText("Execute");
    await expect(page.getByTestId("s04-sign-summary")).toContainText("Account rent");
    await expect(page.getByTestId("s04-sign-summary")).toContainText("0.00001 SOL");
    await expect(page.getByTestId("s04-total")).toContainText("SOL");
    await expect(page.getByTestId("s04-hold")).toBeDisabled();
    await page.getByTestId("s04-risk-ack").check();
    await expect(page.getByTestId("s04-hold")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s04-sign")).toHaveCount(0);
    await expect(page.getByTestId("s04-create")).toBeFocused();
    expect(await sentTx(page)).toHaveLength(0);
  });

  for (const [query, warning] of [
    ["?balance=10010000", "cannot pay the creation fee"],
    ["?chain=simulationSplit", "Endpoints disagree."],
  ]) {
    test(`stops before a prompt when ${warning}`, async ({ page }) => {
      await open(page, { query });
      await page.getByTestId("s04-member-2-address").fill(SECOND);
      await page.getByTestId("s04-create").click();
      await expect(page.getByTestId("s04-sign-stopped")).toContainText(warning!);
      await expect(page.getByTestId("s04-hold")).toHaveCount(0);
      expect(await sentTx(page)).toHaveLength(0);
    });
  }
});

/** Keep the endpoint URLs and settings unchanged while the network or account changes. */
async function interruptCheck(page: Page, when: "before" | "during" | "after broadcast" | "wallet") {
  await page.evaluate(({ when, wrong, from, to }) => {
    const app = window as unknown as {
      __opensquadronCreateBanks: Map<string, ReturnType<typeof createBank>>;
      __creationChecks: { healthy: boolean; expiry: number; genesis: number };
      __creationSwitch(key: string): void;
    };
    const checks = app.__creationChecks = { healthy: false, expiry: 0, genesis: 0 };
    const banks = [...app.__opensquadronCreateBanks.values()];
    if (when !== "after broadcast") for (const bank of banks) {
      bank.rpc.checkBlockhashExpiry = async () => {
        checks.expiry++;
        return {
          state: "expired", blockHeight: 500, heights: [500, 501], slots: [318204551, 318204551],
          endpoints: ["bank:one", "bank:two"],
        };
      };
    }
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const endpoint = String(input);
      if (endpoint === "https://test-vault-a.invalid" || endpoint === "https://test-vault-b.invalid") {
        checks.genesis++;
        const changed = when === "before" || checks.expiry > 0 || banks.some(bank => bank.sent.length);
        if (changed && !checks.healthy && endpoint === "https://test-vault-b.invalid") {
          if (when === "wallet") {
            app.__creationSwitch(to);
            app.__creationSwitch(from);
            return original(input, init);
          }
          const { id } = JSON.parse(String(init?.body));
          return Response.json({ jsonrpc: "2.0", result: wrong, id });
        }
      }
      return original(input, init);
    };
  }, { when, wrong: GENESIS_HASH.devnet, from: FOUNDER, to: THIRD });
  return (healthy: boolean) => page.evaluate(next => {
    const checks = (window as unknown as { __creationChecks: { healthy: boolean; expiry: number; genesis: number } }).__creationChecks;
    checks.healthy = next;
    return { expiry: checks.expiry, genesis: checks.genesis };
  }, healthy);
}

test.describe("interruption", () => {
  for (const when of ["before", "during", "wallet"] as const) {
    const event = when === "wallet" ? "a rapid account switch during" : "a provider switching networks " + when;
    test(`${event} the status check cannot erase the creation receipt`, async ({ page }) => {
      const owner = { network: "mainnet-beta" as const, creator: FOUNDER };
      const key = recoveryKey(owner);
      const value = JSON.stringify({
        ...owner, multisig: multisigPda(SECOND), createKey: SECOND, signature: "1".repeat(63) + "2",
        lastValidBlockHeight: 400, slot: 318204550, label: "Operations",
      });
      await page.addInitScript(({ key, value }) => localStorage.setItem(key, value), { key, value });
      await open(page);
      const pending = page.getByTestId("s04-pending");
      await expect(pending).toContainText("Operations");
      const provider = await interruptCheck(page, when);
      await page.getByTestId("s04-check-status").click();
      if (when === "wallet") {
        await expect.poll(() => provider(false)).toEqual({ expiry: 1, genesis: 4 });
        await expect(page.getByTestId("s04-check-status")).toBeEnabled();
      } else await expect(pending.getByRole("alert")).toContainText("different network");
      expect(await page.evaluate(k => localStorage.getItem(k), key)).toBe(value);
      await expect(page.getByTestId("s04-create")).toHaveCount(0);
      expect(await provider(true)).toEqual(when === "before" ? { expiry: 0, genesis: 2 } : { expiry: 1, genesis: 4 });
      await page.getByTestId("s04-check-status").click();
      await expect(pending).toHaveCount(0);
      await expect(page.getByTestId("s04-create")).toBeVisible();
      expect(await page.evaluate(k => localStorage.getItem(k), key)).toBeNull();
      expect(await sentTx(page)).toHaveLength(0);
    });
  }

  for (const when of ["ready", "wallet", "before broadcast", "receipt", "after broadcast"] as const) {
    test("a same-tick account return retires the creation review · " + when, async ({ page }) => {
      const signer = Keypair.generate();
      const owner = signer.publicKey.toBase58();
      const key = recoveryKey({ creator: owner, network: "mainnet-beta" });
      let prompts = 0, answers = 0;
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      await page.exposeFunction("__creationSign", async (bytes: string) => {
        prompts++;
        if (when === "wallet") await wait;
        const result = signTransactionBytes(bytes, signer);
        answers++;
        return result.signedB64;
      });
      await open(page, { bridge: owner, query: when === "after broadcast" ? "?slow=2500" : "" });
      const name = page.getByTestId("s04-name");
      const member = page.getByTestId("s04-member-2-address");
      const openReview = page.getByTestId("s04-create");
      const button = page.getByTestId("s04-hold");
      await name.fill("Equipment");
      await member.fill(SECOND);
      await openReview.press("Enter");
      await expect(button).toBeEnabled();

      type Scope = { __creationSwitch(key: string): void; __walletSigned?: number; cycle(): void; cycles: number };
      await page.evaluate(async ({ when, owner, other }) => {
        const app = window as unknown as Scope;
        app.cycles = 0;
        app.cycle = () => {
          app.cycles++;
          app.__creationSwitch(other);
          app.__creationSwitch(owner);
        };
        if (when === "receipt") {
          // Interrupt after storage commits, before the sender regains control.
          const locks = navigator.locks;
          const request = locks.request.bind(locks);
          Object.defineProperty(locks, "request", { value: async (key: string, ...rest: unknown[]) => {
            const saved = await Reflect.apply(request, locks, [key, ...rest]);
            if (!app.cycles && key.startsWith("opensquadron.creation.v1.") && saved === true && localStorage.getItem(key)) app.cycle();
            return saved;
          } });
        }
        if (when === "ready") app.cycle();
        if (when === "before broadcast") {
          const original = window.fetch.bind(window);
          window.fetch = (input, init) => {
            if (String(input) === "https://test-vault-b.invalid" && !app.cycles && app.__walletSigned) app.cycle();
            return original(input, init);
          };
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, { when, owner, other: THIRD });

      if (await button.isVisible()) await hold(page, "s04-hold");
      if (when === "wallet" || when === "after broadcast") {
        if (when === "wallet") await expect.poll(() => prompts).toBe(1);
        else await expect.poll(async () => (await sentTx(page)).length).toBe(1);
        await page.evaluate(() => (window as unknown as Scope).cycle());
        release();
      }
      await expect.poll(() => page.evaluate(() => (window as unknown as Scope).cycles)).toBe(1);
      await expect(page.getByTestId("s04-sign")).toHaveCount(0, { timeout: 10_000 });
      await page.mouse.up();
      const saved = () => page.evaluate(k => localStorage.getItem(k), key);
      const result = page.getByTestId("s04-result");
      if (when === "after broadcast") {
        await expect(page.getByTestId("s04-pending")).toContainText("Equipment");
        const ticket = JSON.parse((await saved())!);
        await page.getByTestId("s04-check-status").press("Enter");
        await expect(result).toContainText("Squadron created", { timeout: 15_000 });
        await result.getByText("Transaction details").click();
        await expect(page.getByTestId("s04-result-signature")).toContainText(ticket.signature);
        expect(await sentTx(page)).toHaveLength(1);
        expect(prompts).toBe(1);
        return;
      }
      const expected = when === "ready" ? 0 : 1;
      await expect.poll(() => answers).toBe(expected);
      expect({ prompts, broadcasts: (await sentTx(page)).length }).toEqual({ prompts: expected, broadcasts: 0 });
      expect(await saved()).toBeNull();
      await expect(name).toHaveValue("Equipment");
      await expect(member).toHaveValue(SECOND);
      await expect(openReview).toBeFocused();
      await expect(page.getByRole("status").filter({ hasText: "Review the squadron again" })).toHaveCount(1);
      await openReview.press("Enter");
      await expect(button).toBeEnabled();
      await button.focus();
      await page.keyboard.down("Space");
      await expect(result).toContainText("Squadron created", { timeout: 15_000 });
      await page.keyboard.up("Space");
      expect(prompts).toBe(expected + 1);
      expect(await sentTx(page)).toHaveLength(1);
    });
  }

  test("a provider changing networks after broadcast keeps creation pending until a verified status check", async ({ page }) => {
    const signer = Keypair.generate();
    const host = await open(page, { signer });
    const key = recoveryKey({ creator: signer.publicKey.toBase58(), network: "mainnet-beta" });
    const provider = await interruptCheck(page, "after broadcast");
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-create").click();
    await hold(page, "s04-hold");
    await expect(page.getByTestId("s04-pending")).toBeVisible({ timeout: 10_000 });
    await page.mouse.up();
    await expect(page.getByTestId("s04-result")).toHaveCount(0);
    expect(await page.evaluate(k => localStorage.getItem(k), key)).toContain(host!.signedSignatures[0]);
    await provider(true);
    await page.getByTestId("s04-check-status").click();
    await expect(page.getByTestId("s04-result")).toBeVisible();
    expect(await sentTx(page)).toHaveLength(1);
    expect(host!.signedSignatures).toHaveLength(1);
  });

  test("a keyboard hold succeeds once, then reloading mid-send can only check the same signature", async ({ page }) => {
    const signer = Keypair.generate();
    const host = await open(page, { signer, query: "?slow=20000" });
    await page.getByTestId("s04-name").fill("Operations");
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-create").click();
    const holdButton = page.getByTestId("s04-hold");
    await expect(holdButton).toBeEnabled();
    await holdButton.focus();
    await page.keyboard.down("Space");
    await expect(page.getByTestId("s04-sign-sending")).toBeVisible({ timeout: 10_000 });
    await page.keyboard.up("Space");
    await expect.poll(async () => (await sentTx(page)).length).toBe(1);
    const receipt = await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith("opensquadron.creation.v1."))!;
      return Object.keys(JSON.parse(localStorage.getItem(key)!)).sort();
    });
    expect(receipt).toEqual(["createKey", "creator", "label", "lastValidBlockHeight", "multisig", "network", "signature", "slot"]);
    await mount(page);
    await expect(page.getByTestId("s04-pending")).toContainText("Operations");
    await expect(page.getByTestId("s04-create")).toHaveCount(0);
    await page.getByTestId("s04-check-status").click();
    await expect(page.getByTestId("s04-result")).toContainText("Squadron created");
    expect(host!.signedSignatures).toHaveLength(1);
    expect(await sentTx(page)).toHaveLength(0);
    await page.getByTestId("s04-result").getByText("Transaction details").click();
    await expect(page.getByTestId("s04-result-signature")).toContainText(host!.signedSignatures[0]!);
    await page.getByRole("button", { name: "Create another" }).click();
    await expect(page.getByTestId("s04-name")).toHaveValue("");
  });

  test("a returned wire with a blank payer signature stops before broadcast", async ({ page }) => {
    await open(page);
    await page.getByTestId("s04-member-2-address").fill(SECOND);
    await page.getByTestId("s04-create").click();
    await hold(page, "s04-hold");
    await expect(page.getByTestId("s04-sign-failed")).toContainText("Nothing was sent.");
    await page.mouse.up();
    expect(await sentTx(page)).toHaveLength(0);
  });

  for (const change of ["close", "wallet", "network"]) {
    test(`a late valid signature is discarded after a ${change} change`, async ({ page }) => {
      const signer = Keypair.generate();
      let release!: () => void;
      const wait = new Promise<void>((resolve) => { release = resolve; });
      let asked = false;
      let answered = false;
      await page.exposeFunction("__creationSign", async (bytes: string) => {
        asked = true;
        await wait;
        const signed = signTransactionBytes(bytes, signer);
        answered = true;
        return signed.signedB64;
      });
      await open(page, { bridge: signer.publicKey.toBase58() });
      await page.getByTestId("s04-member-2-address").fill(SECOND);
      await page.getByTestId("s04-create").click();
      await hold(page, "s04-hold");
      await expect.poll(() => asked).toBe(true);
      await page.mouse.up();
      if (change === "close") await page.keyboard.press("Escape");
      if (change === "wallet") await page.evaluate((key) => {
        (window as unknown as { __creationSwitch(k: string): void }).__creationSwitch(key);
      }, THIRD);
      if (change === "network") await page.evaluate(() => {
        const key = "opensquadron.settings.v1";
        const value = JSON.parse(localStorage.getItem(key)!);
        localStorage.setItem(key, JSON.stringify({ ...value, network: "devnet" }));
        window.dispatchEvent(new StorageEvent("storage", { key }));
      });
      await expect(page.getByTestId("s04-sign")).toHaveCount(0);
      release();
      await expect.poll(() => answered).toBe(true);
      await page.waitForTimeout(250);
      expect(await sentTx(page)).toHaveLength(0);
      expect(await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("opensquadron.creation.v1.")))).toEqual([]);
    });
  }
});
test("night and day keep the complete form, actions and signing sheet usable at narrow widths and 130 percent type", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await open(page);
  await threeMembers(page);
  await page.getByTestId("s04-timelock-custom").click();
  await page.getByTestId("s04-timelock-seconds").fill("90");
  const getSurface = () => page.locator(".s04-form").evaluate((e) => getComputedStyle(e).backgroundColor);
  const dark = await getSurface();
  const sizes = phone(info) ? [390, 320] : [1280, 1024];
  for (const [i, width] of sizes.entries()) {
    if (i === 1) {
      await page.emulateMedia({ colorScheme: "light" });
      await expect.poll(getSurface).not.toBe(dark);
      await page.setViewportSize({ width, height: 730 });
      await page.evaluate(() => {
        const root = document.documentElement;
        for (const role of ["body", "caption", "heading", "label", "mono", "mono-small", "placard"]) {
          const name = `--type-${role}-size`;
          const size = parseFloat(getComputedStyle(root).getPropertyValue(name));
          if (Number.isFinite(size)) root.style.setProperty(name, `${size * 1.3}px`);
        }
      });
    }
    await page.evaluate(() => document.fonts.ready);
    const problems = await page.getByTestId("s04").evaluate((root) => {
      const failures: string[] = [];
      if (document.documentElement.scrollWidth > document.documentElement.clientWidth) failures.push("page overflow");
      for (const el of root.querySelectorAll<HTMLElement>(".s04-form, .s04-preview, .s04-seg, .s04-perms, .s04-member, .s04-fee, .s04-check, button")) {
        const r = el.getBoundingClientRect();
        if (el.scrollWidth > el.clientWidth + 2 || r.left < 0 || r.right > window.innerWidth + 1) failures.push(`${el.className} clips content`);
        if (el.tagName === "BUTTON" && Math.min(r.width, r.height) < 44) failures.push(`${el.dataset.testid} too small`);
      }
      return failures;
    });
    expect(problems).toEqual([]);
    await page.getByTestId("s04-create").click();
    await expect(page.getByTestId("s04-hold")).toBeEnabled();
    const review = await page.getByTestId("s04-sign").evaluate((dialog) => {
      const panel = dialog.querySelector<HTMLElement>(".os-sheet__panel")!;
      const button = dialog.querySelector<HTMLElement>('[data-testid="s04-hold"]')!;
      const r = button.getBoundingClientRect();
      return {
        overflow: panel.scrollWidth > panel.clientWidth + 1,
        holdVisible: r.bottom <= window.innerHeight + 1 && r.top > 0,
        reachable: button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
      };
    });
    expect(review).toEqual({ overflow: false, holdVisible: true, reachable: true });
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s04-sign")).toHaveCount(0);
  }
});
