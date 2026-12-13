/**
 * S15 acceptance on the development build: the local chain, the fixture squadron and an injected
 * wallet (the Controller). Covers the rows and their numbers, the filters, the CSV and JSON files
 * against the executed proposals row for row, labels, rent reclaim through the hold with the same
 * checks as S11, and every state: loading, empty, error with retry, stale, watch-only.
 * Captures go to SHOTS (default /tmp/claude-1000/opensquadron-shots/WEB-21), 390 and 1280 px.
 * The shell header wraps at 390 px until another task fixes it; nothing here asserts its height.
 */
import { mkdirSync } from "node:fs";
import { download, parseCsv } from "./download.ts";
import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { Keypair } from "@solana/web3.js";
import { signTransactionBytes } from "../../../../e2e/support/wallet.ts";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { STORAGE_KEY } from "../../../app/settings.ts";
import { scopedKey, serializeBook } from "../../addressbook/book.ts";
import { KEYS } from "../../proposals/tests/support.ts";
import type { BatchSteering } from "../../proposals/tests/batchFixture.ts";
import type { HistorySteering } from "../../proposals/tests/historyFixture.ts";
import { installTestWallet } from "./wallet.ts";

const RECORDED = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const CONTROLLER = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const SHOTS = process.env.SHOTS ?? "/tmp/claude-1000/opensquadron-shots/WEB-21";
mkdirSync(SHOTS, { recursive: true });

/** The fixture data was observed at this time; the page's clock stands a few seconds later. */
const NOW = 1_796_385_604_000;

interface Steer {
  delayMs?: number;
  down?: boolean;
  empty?: boolean;
  payments?: boolean;
  noPrices?: boolean;
  noCollector?: boolean;
  receipts?: { lookupOnly: boolean; hasWire: boolean }[];
  switchAt?: number;
}
type Chain = { mismatch?: boolean; down?: boolean };

const phone = (info: TestInfo) => info.project.name === "phone";
const width = (info: TestInfo) => (phone(info) ? 390 : 1280);

async function boot(page: Page, o: { steer?: Steer; chain?: Chain; wallet?: "wallet" | "watch" | "none"; time?: boolean } = {}) {
  await page.context().route("**/*", (r) => (new URL(r.request().url()).hostname === "localhost" ? r.continue() : r.abort()));
  if (o.time !== false) await page.clock.install({ time: NOW });
  const signer = Keypair.generate();
  const address = signer.publicKey.toBase58();
  await page.addInitScript(installSigningNetwork);
  await page.addInitScript(
    ([s, c]) => {
      (globalThis as { __opensquadronActivity?: unknown }).__opensquadronActivity = s;
      (globalThis as { __opensquadronLocalChain?: unknown }).__opensquadronLocalChain = c;
    },
    [o.steer ?? {}, { ...o.chain, ...(o.wallet === "watch" || o.wallet === "none" ? {} : { signer: address }) }] as const,
  );
  const wallet = o.wallet ?? "wallet";
  if (wallet === "wallet") {
    await page.exposeFunction("__osqReclaimTestSigner", (tx: string) => signTransactionBytes(tx, signer).signedB64);
    await page.addInitScript(installTestWallet, { address, name: "Test wallet" });
  }
  if (wallet === "watch") await page.addInitScript((k) => window.localStorage.setItem("opensquadron.watch.v1", k), CONTROLLER);
}

async function open(page: Page, query = "") {
  await page.goto(`/s/${RECORDED}/activity${query}`);
}

async function ready(page: Page) {
  await expect(page.getByTestId("s15-list")).toBeVisible({ timeout: 30_000 });
}

async function shot(page: Page, info: TestInfo, name: string) {
  if (process.env.OSQ_ACTIVITY_SCREENSHOTS === "off") return;
  await page.waitForTimeout(350);
  await page.screenshot({ path: `${SHOTS}/${width(info)}-${name}.png` });
}

const box = async (page: Page, id: string) => {
  const b = await page.getByTestId(id).boundingBox();
  if (!b) throw new Error(`${id} has no box`);
  return b;
};

async function hold(page: Page, id = "s15-hold") {
  const button = page.getByTestId(id);
  await expect(button).toBeEnabled({ timeout: 15_000 });
  const b = (await button.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await button.waitFor({ state: "detached", timeout: 6000 });
  await page.mouse.up();
}

const signed = (page: Page) => page.evaluate(() => (window as unknown as { __testWallet?: { signed: number } }).__testWallet?.signed ?? 0);

test.describe("rows", () => {
  test("default: executed proposals, newest first, each with its numbers", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    await shot(page, info, "default");
    const vh = page.viewportSize()!.height;
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    await expect(page.getByTestId("s15-day").first()).toHaveText("3 Dec");

    const four = "s15-row-4";
    await expect(page.getByTestId(`${four}-title`)).toHaveText("Open a short SOL-PERP position on Jupiter");
    await expect(page.getByTestId(`${four}-amount`)).toHaveText("250.00 USDC");
    await expect(page.getByTestId(`${four}-who`)).toHaveText("Jupiter Perps");
    await expect(page.getByTestId(four)).toContainText("Operations");
    await expect(page.getByTestId(`${four}-usd`)).toContainText("$250.00");
    await expect(page.getByTestId(`${four}-time`)).toHaveText("16:00");
    // A settings change moved no money: its figures are dashes, never a guess.
    await expect(page.getByTestId("s15-row-1-amount")).toHaveText("—");
    await expect(page.getByTestId("s15-row-1-usd")).toHaveCount(0);
    await expect(page.getByTestId("s15-row-1-who")).toHaveText("This squadron");
    // Newest first.
    expect((await box(page, four)).y).toBeLessThan((await box(page, "s15-row-1")).y);

    // Numeric targets.
    const csv = await box(page, "s15-export-csv");
    const chips = await box(page, "s15-kind");
    const first = await box(page, four);
    if (phone(info)) {
      expect(csv.y / vh).toBeLessThanOrEqual(0.2 + 0.01);
      expect(chips.y / vh).toBeLessThanOrEqual(0.34 + 0.01);
      expect(first.y / vh).toBeLessThanOrEqual(0.52 + 0.01);
      expect(first.height).toBeGreaterThanOrEqual(88);
    } else {
      expect(first.height).toBeGreaterThanOrEqual(52);
    }
    // Touch targets: 44 px on a phone. A pointer on desktop uses the small inline button of the kit.
    for (const id of ["s15-row-4-label", ...(phone(info) ? ["s15-export-csv", "s15-export-json"] : [])]) {
      const b = await box(page, id);
      expect(b.height, id).toBeGreaterThanOrEqual(44);
    }
    // Amounts, dollars and the times never wrap or truncate.
    for (const id of [`${four}-amount`, `${four}-usd`, `${four}-time`]) {
      const m = await page.getByTestId(id).evaluate((el) => {
        const line = parseFloat(getComputedStyle(el).lineHeight);
        return { over: el.scrollWidth - el.clientWidth, height: el.getBoundingClientRect().height, line };
      });
      expect(m.over, id).toBeLessThanOrEqual(2);
      expect(m.height, id).toBeLessThanOrEqual(m.line * 1.5 + 1);
    }
  });

  test("desktop columns share their edges", async ({ page }, info) => {
    test.skip(phone(info), "columns are the desktop layout");
    await boot(page);
    await open(page);
    await ready(page);
    const amounts = await Promise.all(["s15-row-4-amount", "s15-row-1-amount"].map((id) => box(page, id)));
    expect(Math.abs(amounts[0]!.x + amounts[0]!.width - (amounts[1]!.x + amounts[1]!.width))).toBeLessThanOrEqual(1);
    const times = await Promise.all(["s15-row-4-time", "s15-row-1-time"].map((id) => box(page, id)));
    expect(Math.abs(times[0]!.x - times[1]!.x)).toBeLessThanOrEqual(1);
    const titles = await Promise.all(["s15-row-4-title", "s15-row-1-title"].map((id) => box(page, id)));
    expect(Math.abs(titles[0]!.x - titles[1]!.x)).toBeLessThanOrEqual(1);
  });

  test("320 px: nothing clips or overlaps", async ({ page }, info) => {
    test.skip(!phone(info), "the narrow reflow is a phone check");
    await page.setViewportSize({ width: 320, height: 700 });
    await boot(page);
    await open(page);
    await ready(page);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    for (const id of ["s15-row-4-amount", "s15-row-4-usd", "s15-row-4-label"]) {
      const m = await page.getByTestId(id).evaluate((el) => ({ over: el.scrollWidth - el.clientWidth, right: el.getBoundingClientRect().right, win: window.innerWidth }));
      expect(m.over, id).toBeLessThanOrEqual(2);
      expect(m.right, id).toBeLessThanOrEqual(m.win);
    }
    if (process.env.OSQ_ACTIVITY_SCREENSHOTS !== "off") await page.screenshot({ path: `${SHOTS}/320-default.png` });
  });

  test("a row opens its proposal", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.getByTestId("s15-row-4-title").click();
    await expect(page).toHaveURL(/\/proposals\/4$/);
  });
});

test.describe("filters", () => {
  test("by kind and by vault, and back to all", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.getByTestId("s15-kind-hedge").click();
    await expect(page.getByTestId("s15-count")).toHaveText("1 of 2 executed");
    await expect(page.getByTestId("s15-row-4")).toBeVisible();
    await expect(page.getByTestId("s15-row-1")).toHaveCount(0);
    await shot(page, info, "filtered");
    await page.getByTestId("s15-kind-settings").click();
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    // A pressed chip pressed again clears its filter.
    await page.getByTestId("s15-kind-settings").click();
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    await page.getByTestId("s15-vault-1").click();
    await expect(page.getByTestId("s15-empty-filtered")).toBeVisible();
    await shot(page, info, "empty-filtered");
    await page.getByTestId("s15-show-all").click();
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    await page.getByTestId("s15-vault-0").click();
    await expect(page.getByTestId("s15-row-4")).toBeVisible();
    await expect(page.getByTestId("s15-row-1")).toHaveCount(0);
    await page.getByTestId("s15-clear").click();
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    await expect(page.getByTestId("s15-clear")).toHaveCount(0);
  });
});

test.describe("local status checks", () => {
  const signature = "1".repeat(63) + "2";

  /** The local development stack replaces the recorded address with its derived PDA. */
  async function save(page: Page, index: string) {
    const base = new URL(page.url()).pathname.split("/")[2]!;
    expect(base).not.toBe(RECORDED);
    const key = "opensquadron.send.pending.v1:Mainnet:" + base;
    const value = JSON.stringify({ signature, index, lastValidBlockHeight: 100 });
    await page.evaluate(({ key, value }) => {
      localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, { key, value });
    return { key, value, base };
  }

  test("a device record stays separate from executed totals and exports, and opens Send", async ({ page }, info) => {
    await boot(page, { wallet: "watch" });
    await open(page);
    await ready(page);
    const group = page.getByTestId("resume-local");
    await expect(group).toHaveCount(0);
    const { base, key, value } = await save(page, "18446744073709551615");
    const link = page.getByTestId("resume-send");
    await expect(link).toHaveAttribute("href", "/s/" + base + "/send");
    await expect(link).toContainText("Proposal #18446744073709551615");
    await expect(group).toContainText("Saved here. Status unknown.");
    await expect(group.locator("a")).toHaveCount(1);
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    const csv = await download(page, "s15-export-csv");
    expect(parseCsv(csv.text).slice(1).map(row => row[0])).toEqual(["1", "4"]);
    expect(csv.text).not.toContain(signature);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const width of phone(info) ? [390, 320] : [1280]) {
        await page.setViewportSize({ width, height: 800 });
        await expectReadable(group);
        const [top, row, next] = await Promise.all(["s15-export-csv", "resume-local", "s15-kind"].map(id => box(page, id)));
        expect(top!.y + top!.height).toBeLessThanOrEqual(row!.y);
        expect(row!.y + row!.height).toBeLessThanOrEqual(next!.y);
      }
    }
    await link.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("s07-recovery")).toContainText("proposal #18446744073709551615", { timeout: 20_000 });
    await expect(group).toHaveCount(0);
    expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(value);
  });

  test("a matching creator can reach the Swap status panel from Activity without a wallet prompt", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    const base = new URL(page.url()).pathname.split("/")[2]!;
    await page.evaluate(({ base, signature }) => {
      const creator = (globalThis as { __opensquadronLocalChain?: { signer?: string } }).__opensquadronLocalChain!.signer!;
      const key = `opensquadron.swap.pending.v1.${base}.${creator}`;
      localStorage.setItem(key, JSON.stringify({ index: "24", signature, lastValidBlockHeight: 100 }));
      window.dispatchEvent(new StorageEvent("storage", { key }));
    }, { base, signature });
    const link = page.getByTestId("resume-swap");
    await expect(link).toContainText("Proposal #24");
    await expect(link).toHaveAttribute("href", "/s/" + base + "/swap");
    await link.click();
    await expect(page.getByRole("button", { name: "Check status" })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".swap-notice").first()).toContainText("Proposal #24");
    expect(await page.evaluate(() => (window as unknown as { __testWallet: { signed: number } }).__testWallet.signed)).toBe(0);
  });

  test("a local check remains available while history is unavailable", async ({ page }) => {
    await boot(page, { steer: { down: true }, wallet: "none" });
    await open(page);
    await expect(page.getByTestId("s15-error")).toBeVisible({ timeout: 30_000 });
    const { key } = await save(page, "21");
    await expect(page.getByTestId("resume-send")).toContainText("Proposal #21");
    await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
    await page.evaluate(key => {
      localStorage.removeItem(key);
      window.dispatchEvent(new Event("pageshow"));
    }, key);
    await expect(page.getByTestId("resume-local")).toHaveCount(0);
    await expect(page.getByTestId("s15-error")).toBeVisible();
  });

  test("a delayed history read hides neither the local check nor the change to an empty history", async ({ page }) => {
    await boot(page, { steer: { delayMs: 60_000, empty: true }, wallet: "watch" });
    await open(page);
    await expect(page).not.toHaveURL(new RegExp(RECORDED));
    await expect(page.getByTestId("s15-loading")).toBeVisible();
    await save(page, "25");
    await expect(page.getByTestId("resume-send")).toContainText("Proposal #25");
    await page.evaluate(() => void ((globalThis as { __opensquadronActivity?: Steer }).__opensquadronActivity!.delayMs = 0));
    await page.clock.fastForward(60_000);
    await expect(page.getByTestId("s15-empty")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("resume-send")).toHaveCount(1);
  });
});

test.describe("exports", () => {
  test("the CSV matches the executed proposals row for row; the JSON carries the same", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    const consent = page.getByTestId("s15-export-labels");
    await expect(consent).not.toBeChecked();
    await expect(consent).toHaveAccessibleDescription("Public keys and chain data remain.");
    const plain = parseCsv((await download(page, "s15-export-csv")).text);
    expect(plain[2]![6]).toBe("Vault 0");
    await consent.focus();
    await page.keyboard.press("Space");
    await expect(consent).toBeChecked();
    const file = await download(page, "s15-export-csv");
    expect(file.name).toMatch(/^opensquadron-activity-[1-9A-Za-z]{4}-[1-9A-Za-z]{4}\.csv$/);
    const [head, ...body] = parseCsv(file.text);
    expect(head).toEqual(["proposal", "executed_at", "kind", "title", "counterparty", "label", "vault", "asset", "amount", "usd", "usd_price_at", "fill_signature"]);
    // The fixture squadron executed proposals 1 (settings) and 4 (hedge), oldest first.
    expect(body.map((r) => r[0])).toEqual(["1", "4"]);
    expect(body[0]!.slice(0, 4)).toEqual(["1", "2026-12-01T12:00:00.000Z", "settings", "Add a member"]);
    const four = body[1]!;
    expect(four.slice(0, 10)).toEqual(["4", "2026-12-03T16:00:00.000Z", "hedge", "Open a short SOL-PERP position on Jupiter", "Jupiter Perps", "", "Operations", "USDC", "250", "250"]);
    const json = JSON.parse((await download(page, "s15-export-json")).text) as { rows: Record<string, string | null>[] };
    expect(json.rows.map((r) => r.proposal)).toEqual(["1", "4"]);
    expect(json.rows[1]!.usd).toBe("250");
    expect(json.rows[1]!.vault).toBe("Operations");
    await expect(consent).toBeChecked();
    expect(json.rows[0]!.amount).toBeNull();
  });

  test("an export follows the filter", async ({ page }) => {
    await boot(page);
    await open(page, "?kind=hedge");
    await ready(page);
    const file = await download(page, "s15-export-csv");
    expect(parseCsv(file.text).slice(1).map((r) => r[0])).toEqual(["4"]);
  });
});

test.describe("labels", () => {
  test("local search narrows both exports, preserves private terms and resets with Escape", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    const url = page.url();
    await expect(page.getByTestId("s15-row-4-basis")).toHaveText("Collateral");
    await page.getByTestId("s15-row-4-label").click();
    await page.getByTestId("s15-label-input").fill("November reserve");
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("November reserve");
    await page.getByTestId("s15-find").click();
    const search = page.getByTestId("s15-search");
    await expect(search).toBeFocused();
    await search.fill("novemBER");
    await expect(page.getByTestId("s15-count")).toHaveText("1 of 2 executed");
    await expect(page.getByTestId("s15-row-1")).toHaveCount(0);
    expect(page.url()).toBe(url);
    const csv = (await download(page, "s15-export-csv")).text;
    const json = (await download(page, "s15-export-json")).text;
    expect(parseCsv(csv).slice(1).map((r) => r[0])).toEqual(["4"]);
    expect(JSON.parse(json).rows).toHaveLength(1);
    expect(csv + json).not.toMatch(/November|novemBER|Operations/);
    await page.getByTestId("s15-export-labels").check();
    await search.fill("#1");
    await expect(page.getByTestId("s15-export-labels")).not.toBeChecked();
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await search.fill("no matching label");
    await expect(page.getByTestId("s15-empty-filtered")).toBeVisible();
    await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
    await search.press("Escape");
    await expect(page.getByTestId("s15-find")).toBeFocused();
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    await page.getByTestId("s15-find").click();
    await search.fill("JUPITER");
    await page.getByTestId("s15-kind-settings").click();
    await page.getByTestId("s15-show-all").click();
    await expect(page.getByTestId("s15-count")).toHaveText("2 executed");
    await expect(search).toHaveCount(0);
  });

  test("earlier browser notes require preview and save, stale edits cannot overwrite them", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.evaluate(() => {
      const squadron = location.pathname.split("/")[2]!;
      localStorage.setItem("opensquadron.activity.labels.v1", JSON.stringify({ [squadron]: { "4": "From a shared account" } }));
    });
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("Add label");
    expect((await download(page, "s15-export-json")).text).not.toContain("From a shared account");
    await page.getByTestId("s15-row-4-label").click();
    await expect(page.getByTestId("s15-label-input")).toHaveValue("");
    await page.getByTestId("s15-label-preview").click();
    await expect(page.getByTestId("s15-label-sheet")).toContainText("From a shared account");
    await page.getByTestId("s15-label-copy").click();
    await expect(page.getByTestId("s15-label-input")).toHaveValue("From a shared account");
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("From a shared account");
    await page.getByTestId("s15-row-4-label").click();
    await page.evaluate(() => {
      const key = Object.keys(localStorage).find((k) => k.startsWith("opensquadron.activity.labels.v2:"))!;
      const newValue = JSON.stringify({ "4": "Changes in another tab" });
      localStorage.setItem(key, newValue);
      dispatchEvent(new StorageEvent("storage", { key, newValue }));
    });
    await page.getByTestId("s15-label-input").fill("Stale");
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-label-error")).toContainText("another tab");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("Changes in another tab");
  });

  test("full storage leaves the draft open and does not report a save", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.evaluate(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (name.startsWith("opensquadron.activity.labels.v2:")) throw new DOMException("full", "QuotaExceededError");
        original.call(this, name, value);
      };
    });
    await page.getByTestId("s15-row-4-label").click();
    await page.getByTestId("s15-label-input").fill("Payroll");
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-label-error")).toContainText("Couldn’t save");
    await expect(page.getByTestId("s15-label-input")).toHaveValue("Payroll");
    await page.getByTestId("s15-label-cancel").click();
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("Add label");
  });

  test("a label is kept, shows on the row, goes into the export and can be removed", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.getByTestId("s15-row-4-label").click();
    await expect(page.getByTestId("s15-label-sheet")).toBeVisible();
    await page.getByTestId("s15-label-input").fill("November hedge");
    await shot(page, info, "label-sheet");
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("November hedge");
    const preference = page.getByTestId("s15-export-labels");
    await expect(preference).not.toBeChecked();
    expect((await download(page, "s15-export-json")).text).not.toMatch(/November hedge|Operations/);
    await preference.check();
    const file = await download(page, "s15-export-csv");
    expect(parseCsv(file.text)[2]![5]).toBe("November hedge");
    await page.reload();
    await ready(page);
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("November hedge");
    await expect(preference).not.toBeChecked();
    await page.getByTestId("s15-row-4-label").click();
    await page.getByTestId("s15-label-remove").click();
    await expect(page.getByTestId("s15-row-4-label")).toHaveText("Add label");
  });
});

test.describe("rent reclaim", () => {
  test("closed proposals list their rent; a hold, the checks, the wallet and the result", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    await expect(page.getByTestId("s15-rent-line")).toContainText("It goes to");
    await expect(page.locator('[data-testid^="s15-rent-"][data-testid$="-done"]')).toHaveCount(0);
    for (const i of ["4", "3", "2", "1"]) await expect(page.getByTestId(`s15-reclaim-${i}`)).toBeVisible();
    await page.getByTestId("s15-rent").scrollIntoViewIfNeeded();
    await shot(page, info, "rent");

    await page.getByTestId("s15-reclaim-4").click();
    await expect(page.getByTestId("s15-hold")).toBeEnabled({ timeout: 15_000 });
    await expect(page.getByTestId("s15-rows")).toContainText("Rent goes to");
    await expect(page.getByTestId("s15-sheet")).toContainText("Open a short SOL-PERP position on Jupiter");
    expect(await signed(page)).toBe(0);
    await shot(page, info, "reclaim-ready");
    await hold(page);
    await expect(page.getByTestId("s15-wallet")).toBeVisible();
    await shot(page, info, "reclaim-wallet");
    await expect(page.getByTestId("s15-result")).toContainText("Rent reclaimed", { timeout: 20_000 });
    expect(await signed(page)).toBe(1);
    await shot(page, info, "reclaim-done");
    await page.getByTestId("s15-done").click();
    await expect(page.getByTestId("s15-rent-4-done")).toBeVisible();
    await expect(page.getByTestId("s15-reclaim-4")).toHaveCount(0);
    await expect(page.getByTestId("s15-reclaim-3")).toBeVisible();
  });

  for (const timing of ["before hold", "in wallet"] as const) {
    test(`endpoints diverge ${timing} and the reclaim stops`, async ({ page }) => {
      await boot(page);
      await open(page);
      await ready(page);
      await page.getByTestId("s15-reclaim-4").click();
      await expect(page.getByTestId("s15-rows")).toBeVisible();
      const diverge = () => page.evaluate(() => {
        (globalThis as unknown as { __opensquadronLocalChain: Chain }).__opensquadronLocalChain.mismatch = true;
      });
      if (timing === "before hold") await diverge();
      await hold(page);
      if (timing === "in wallet") {
        await expect(page.getByTestId("s15-wallet")).toBeVisible();
        await diverge();
        await expect(page.getByTestId("s15-result")).toContainText("Not sent");
        expect(await signed(page)).toBe(1);
      } else {
        await expect(page.getByTestId("s15-blocked")).toBeVisible();
        expect(await signed(page)).toBe(0);
      }
      await expect(page.getByTestId("s15-rent-4-done")).toHaveCount(0);
    });
  }

  for (const when of ["ready", "wallet", "before broadcast", "receipt", "after broadcast"] as const) {
    test("a same-tick account return retires the reclaim review · " + when, async ({ page }) => {
      await boot(page, { steer: { receipts: [] } });
      await open(page);
      await ready(page);
      const action = page.getByTestId("s15-reclaim-4");
      const button = page.getByTestId("s15-hold");
      await action.click();
      await expect(button).toBeEnabled();

      type Scope = {
        __testWallet: { signed: number; prompts: number; cycles: number; cycle(to: string): void; pause: boolean; release(): void };
        __opensquadronActivity: Steer;
      };
      const counts = () => page.evaluate(() => {
        const app = window as unknown as Scope;
        const { signed, prompts, cycles } = app.__testWallet;
        const receipts = Object.keys(localStorage).filter(k => k.startsWith("opensquadron.reclaim.v1."));
        return { signed, prompts, cycles, receipts: receipts.length, attempts: app.__opensquadronActivity.receipts };
      });
      await page.evaluate(async ({ when, other }) => {
        const app = window as unknown as Scope;
        const wallet = app.__testWallet;
        if (when === "receipt") {
          // Interrupt after storage commits, before the sender regains control.
          const locks = navigator.locks;
          const request = locks.request.bind(locks);
          Object.defineProperty(locks, "request", { value: async (key: string, ...rest: unknown[]) => {
            const saved = await Reflect.apply(request, locks, [key, ...rest]);
            if (!wallet.cycles && key.startsWith("opensquadron.reclaim.v1.") && saved === true && localStorage.getItem(key)) wallet.cycle(other);
            return saved;
          } });
        }
        if (when === "ready") wallet.cycle(other);
        if (when === "wallet") wallet.pause = true;
        if (when === "before broadcast" || when === "after broadcast") {
          const original = window.fetch.bind(window);
          window.fetch = (input, init) => {
            if (String(input) === "https://test-vault-b.invalid" && !wallet.cycles && wallet.signed &&
                app.__opensquadronActivity.receipts!.length === (when === "before broadcast" ? 0 : 1)) wallet.cycle(other);
            return original(input, init);
          };
        }
        // Exercise the controls after React saw both account changes.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, { when, other: CONTROLLER });
      if (await button.isVisible()) await hold(page);
      if (when === "wallet") {
        await expect.poll(() => signed(page)).toBe(1);
        await page.evaluate(other => {
          const wallet = (window as unknown as Scope).__testWallet;
          wallet.cycle(other);
          wallet.pause = false;
          wallet.release();
        }, CONTROLLER);
      }
      await expect.poll(async () => (await counts()).cycles).toBe(1);
      const sent = { hasWire: true, lookupOnly: false };
      const result = page.getByTestId("s15-result");
      const promptCount = when === "ready" ? 0 : 1;
      if (when === "after broadcast") {
        await expect(page.getByTestId("s15-pending")).toBeVisible();
        expect(await counts()).toEqual({ signed: 1, prompts: 1, cycles: 1, receipts: 1, attempts: [sent] });
        await page.getByTestId("s15-check").press("Enter");
        await expect(result).toContainText("Rent reclaimed");
        expect(await counts()).toEqual({ signed: 1, prompts: 1, cycles: 1, receipts: 0, attempts: [sent, { hasWire: false, lookupOnly: true }] });
        return;
      }
      const retired = page.getByTestId("s15-retired");
      await expect(retired.or(result)).toBeVisible({ timeout: 15_000 });
      await expect.poll(counts).toEqual({ signed: promptCount, prompts: promptCount, cycles: 1, receipts: 0, attempts: [] });
      await expect(retired).toContainText("Reclaim");
      await expect(page.getByTestId("s15-done")).toBeFocused();
      await expect(button).toHaveCount(0);
      await page.getByTestId("s15-done").press("Enter");
      await expect(action).toBeFocused();
      await action.press("Enter");
      await expect(button).toBeEnabled();
      await hold(page);
      await expect(result).toContainText("Rent reclaimed", { timeout: 15_000 });
      expect(await counts()).toEqual({ signed: promptCount + 1, prompts: promptCount + 1, cycles: 1, receipts: 0, attempts: [sent] });
    });
  }

  test("a network switch keeps the reclaim receipt until a verified status-only retry", async ({ page }) => {
    await boot(page, { steer: { receipts: [] } });
    await open(page);
    await ready(page);
    await page.evaluate(() => {
      const steer = (globalThis as { __opensquadronActivity?: Steer }).__opensquadronActivity!;
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        if (String(input) === "https://test-vault-b.invalid" && steer.receipts!.length >= (steer.switchAt ?? 1)) {
          return Response.json({ jsonrpc: "2.0", id: JSON.parse(String(init!.body)).id,
            result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
        }
        return original(input, init);
      };
    });
    const attempts = () => page.evaluate(() => (globalThis as { __opensquadronActivity?: Steer }).__opensquadronActivity!.receipts);
    const receipts = () => page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("opensquadron.reclaim.v1.")));
    const switchAfter = (n: number) => page.evaluate(n => {
      (globalThis as { __opensquadronActivity?: Steer }).__opensquadronActivity!.switchAt = n;
    }, n);
    const sent = { lookupOnly: false, hasWire: true };
    const lookup = { lookupOnly: true, hasWire: false };
    const pending = page.getByTestId("s15-pending");
    const retry = page.getByTestId("s15-check");
    await page.getByTestId("s15-reclaim-4").click();
    await hold(page);
    await expect(pending).toContainText("different network", { timeout: 15_000 });
    const saved = await receipts();
    expect(saved).toHaveLength(1);
    expect(await attempts()).toEqual([sent]);
    await retry.click();
    await expect(pending).toContainText("different network");
    expect(await attempts()).toEqual([sent]);
    await switchAfter(2);
    await retry.click();
    await expect(pending).toContainText("different network");
    expect(await attempts()).toEqual([sent, lookup]);
    expect(await receipts()).toEqual(saved);
    await switchAfter(99);
    await retry.click();
    await expect(page.getByTestId("s15-result")).toContainText("Rent reclaimed");
    expect(await attempts()).toEqual([sent, lookup, lookup]);
    expect(await receipts()).toEqual([]);
    expect(await signed(page)).toBe(1);
  });

  test("reload checks the original receipt without requesting or sending a second close", async ({ page }) => {
    await boot(page);
    await page.addInitScript(() => {
      // Simulate an interruption after the bank confirmed, before the UI cleared its receipt.
      const remove = Storage.prototype.removeItem;
      Storage.prototype.removeItem = function (key) {
        if (!key.startsWith("opensquadron.reclaim.v1.")) return remove.call(this, key);
      };
    });
    await open(page);
    await ready(page);
    await page.getByTestId("s15-reclaim-4").click();
    await hold(page);
    await expect(page.getByTestId("s15-pending")).toContainText("site storage", { timeout: 20_000 });
    expect(await signed(page)).toBe(1);
    const record = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("opensquadron.reclaim.v1.")));
    expect(record).toHaveLength(1);
    expect(Object.keys(JSON.parse(record[0]![1])).sort()).toEqual(["collector", "lastValidBlockHeight", "signature"]);
    await page.reload();
    await ready(page);
    await page.getByTestId("s15-reclaim-4").click();
    await expect(page.getByTestId("s15-sending")).toContainText("Checking the original signature");
    await expect(page.getByTestId("s15-hold")).toHaveCount(0);
    expect(await signed(page)).toBe(0);
  });

  test("a browser that cannot save a receipt stops before the first broadcast", async ({ page }) => {
    await boot(page);
    await page.addInitScript(() => {
      const save = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("opensquadron.reclaim.v1.")) throw new Error("Storage full");
        return save.call(this, key, value);
      };
    });
    await open(page);
    await ready(page);
    await page.getByTestId("s15-reclaim-4").click();
    await hold(page);
    await expect(page.getByTestId("s15-result")).toContainText("Not sent");
    await expect(page.getByTestId("s15-error-line")).toContainText("recovery receipt");
    await expect(page.getByTestId("s15-rent-4-done")).toHaveCount(0);
    await page.getByTestId("s15-retry").click();
    await expect(page.getByTestId("s15-hold")).toBeVisible();
    expect(await signed(page)).toBe(1);
  });

  test("a nonzero but invalid wallet signature cannot reclaim funds", async ({ page }) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.evaluate(() => { (window as unknown as { __testWallet: { corrupt: boolean } }).__testWallet.corrupt = true; });
    await page.getByTestId("s15-reclaim-4").click();
    await hold(page);
    await expect(page.getByTestId("s15-result")).toContainText("Not sent", { timeout: 12_000 });
    expect(await signed(page)).toBe(1);
    await expect(page.getByTestId("s15-rent-4-done")).toHaveCount(0);
  });

  test("a wallet that closes before signing leaves the rent where it is", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    await page.evaluate(() => void ((window as unknown as { __testWallet: { reject: boolean } }).__testWallet.reject = true));
    await page.getByTestId("s15-reclaim-3").click();
    await hold(page);
    await expect(page.getByTestId("s15-result")).toContainText("Not sent", { timeout: 20_000 });
    await expect(page.getByTestId("s15-error-line")).toHaveText("The wallet closed before signing.");
    await shot(page, info, "reclaim-closed-wallet");
  });

  test("endpoints that disagree: nothing to sign, no hold", async ({ page }, info) => {
    await boot(page, { chain: { mismatch: true } });
    await open(page);
    await ready(page);
    await page.getByTestId("s15-reclaim-4").click();
    await expect(page.getByTestId("s15-blocked")).toContainText("Endpoints disagree. Nothing to sign.", { timeout: 15_000 });
    await expect(page.getByTestId("s15-hold")).toHaveCount(0);
    await shot(page, info, "reclaim-mismatch");
    expect(await signed(page)).toBe(0);
  });

  test("a proposal the chain no longer holds is already closed", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    // The local chain holds vault proposals only: the settings proposal is gone from it.
    await page.getByTestId("s15-reclaim-1").click();
    await expect(page.getByTestId("s15-blocked")).toContainText("Already closed. Nothing to reclaim.", { timeout: 15_000 });
    await shot(page, info, "reclaim-gone");
  });

  test("watching: the list reads, nothing can be reclaimed", async ({ page }, info) => {
    await boot(page, { wallet: "watch" });
    await open(page);
    await ready(page);
    await expect(page.getByTestId("s15-rent-watch")).toBeVisible();
    await expect(page.locator('[data-testid^="s15-reclaim-"]')).toHaveCount(0);
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    await shot(page, info, "watch");
  });

  test("no rent collector: the list says so and offers nothing", async ({ page }, info) => {
    await boot(page, { steer: { noCollector: true } });
    await open(page);
    await ready(page);
    await expect(page.getByTestId("s15-rent-none")).toBeVisible();
    await expect(page.locator('[data-testid^="s15-reclaim-"]')).toHaveCount(0);
    await shot(page, info, "no-collector");
  });
});

/** Inspect Chromium's real accessibility tree. This exercise has no live recovery banner. */
async function loadingSemantics(page: Page) {
  const session = await page.context().newCDPSession(page);
  try {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const lookup = new Map(nodes.map(node => [node.nodeId, node]));
    const active = nodes.filter(node => !node.ignored);
    const busy = active.filter(node => node.properties?.some(p => p.name === "busy" && p.value.value));
    const contents = (node: typeof nodes[number]): typeof nodes => [node, ...(node.childIds ?? []).flatMap(id => {
      const child = lookup.get(id);
      return child ? contents(child) : [];
    })];
    const recorded = busy.flatMap(contents).filter(node => !node.ignored);
    const words = (items: typeof nodes) => items.filter(n => !n.ignored && n.role?.value === "StaticText")
      .map(n => String(n.name?.value));
    return {
      labels: busy.map(n => [n.role?.value, n.name?.value]),
      statuses: active.filter(n => n.role?.value === "status").flatMap(n => words(contents(n))).filter(v => /activity/i.test(v)),
      controls: recorded.filter(n => ["button", "checkbox", "link", "radio"].includes(n.role?.value)).length,
      text: words(recorded),
    };
  } finally {
    await session.detach();
  }
}

test.describe("states", () => {
  test("loading: the real layout with stand-ins, then the rows without a jump", async ({ page }, info) => {
    // Every read sleeps a minute on the page clock, so the stand-in stays until it has been measured,
    // however busy the machine; then the reads are released by moving the clock.
    await boot(page, { steer: { delayMs: 60_000 } });
    await open(page);
    await expect(page.getByTestId("s15-loading")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s15")).toHaveAttribute("aria-busy", "true");
    const standIn = page.getByTestId("s15-loading").locator(".s15-row").first();
    await expect(standIn).toBeVisible();
    // The same stand-in layout is mounted up to three times in a row (the route's Suspense fallback,
    // then the screen while its stack loads, then while its reads are pending; only the last is held
    // by delayMs). A row found in one can be detached before it is measured, and boundingBox is then
    // null; the next read finds the row that replaced it, so read the box until there is one.
    let loadingRow = null as Awaited<ReturnType<typeof standIn.boundingBox>>;
    await expect.poll(async () => (loadingRow = await standIn.boundingBox()), { message: "the stand-in row has a box" }).not.toBeNull();
    expect(loadingRow!.height, "the stand-in row has a height").toBeGreaterThan(0);
    const region = page.getByRole("region", { name: "Activity", exact: true });
    await expect(region).toHaveAttribute("aria-busy", "true");
    const lookup = region.locator(".resume-lookup summary");
    await expect(lookup).toBeVisible();
    const pending = await loadingSemantics(page);
    expect(pending.labels).toEqual([["region", "Activity"]]);
    expect(pending.statuses).toEqual(["Loading activity…"]);
    expect(pending.controls).toBe(0);
    expect(pending.text).toEqual(["Activity", "Find a saved execution"]);
    await expect(region.getByRole("heading", { name: "Activity" })).toBeVisible();
    await expect(region.getByRole("list")).toHaveCount(0);
    await expect(region.getByRole("button")).toHaveCount(0);
    await lookup.focus();
    await page.getByTestId("s15-loading").locator("button").first().evaluate(b => b.focus());
    await expect(lookup).toBeFocused();
    await shot(page, info, "loading");
    await page.evaluate(() => void ((globalThis as { __opensquadronActivity?: { delayMs?: number } }).__opensquadronActivity!.delayMs = 0));
    await page.clock.fastForward(60_000);
    await ready(page);
    const realRow = await page.getByTestId("s15-row-4").boundingBox();
    // Same top edge: the stand-in is the real layout.
    expect(Math.abs(loadingRow!.y - realRow!.y)).toBeLessThanOrEqual(2);
    await expect(region).not.toHaveAttribute("aria-busy", "true");
    await expect(lookup).toBeFocused();
    await expect(region.getByRole("list").first()).toBeVisible();
    expect((await loadingSemantics(page)).statuses).toEqual([]);
  });

  test("a local execution lookup keeps its open form, input and focus when activity arrives", async ({ page }) => {
    await boot(page, { steer: { delayMs: 60_000 } });
    await open(page);
    const summary = page.locator(".resume-lookup summary");
    await expect(summary).toBeVisible();
    await expect(page.getByTestId("s15-loading")).toBeVisible();
    await summary.press("Enter");
    const input = page.getByRole("textbox", { name: "Proposal number" });
    await input.fill("195");
    await page.evaluate(() => void ((globalThis as { __opensquadronActivity?: Steer }).__opensquadronActivity!.delayMs = 0));
    await page.clock.fastForward(60_000);
    await ready(page);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("195");
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
  });

  test("empty: nothing executed yet", async ({ page }, info) => {
    await boot(page, { steer: { empty: true } });
    await open(page);
    await expect(page.getByTestId("s15-empty")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
    await expect(page.getByRole("region", { name: "Activity", exact: true })).not.toHaveAttribute("aria-busy", "true");
    await expect(page.getByTestId("s15-empty").getByRole("heading")).toHaveText("No executed proposals yet");
    await shot(page, info, "empty");
  });

  test("error: said once, with a retry that recovers", async ({ page }, info) => {
    await boot(page, { steer: { down: true } });
    await open(page);
    await expect(page.getByTestId("s15-error")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("s15-error")).toContainText("Could not read activity from either endpoint.");
    const region = page.getByRole("region", { name: "Activity", exact: true });
    await expect(region).not.toHaveAttribute("aria-busy", "true");
    await expect(region.getByRole("alert")).toHaveCount(1);
    await expect(page.getByTestId("s15-loading")).toHaveCount(0);
    await expect(page.getByTestId("s15-empty")).toHaveCount(0);
    await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
    await shot(page, info, "error");
    await page.evaluate(() => void ((globalThis as { __opensquadronActivity?: { down?: boolean } }).__opensquadronActivity!.down = false));
    await page.getByTestId("s15-retry").press("Enter");
    await ready(page);
    await expect(region.getByRole("heading", { name: "Activity", exact: true })).toBeFocused();
    await expect(region.getByRole("alert")).toHaveCount(0);
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
  });

  test("stale: an old read shows its age and a refresh", async ({ page }, info) => {
    await boot(page);
    await open(page);
    await ready(page);
    await expect(page.getByTestId("s15-age")).toHaveCount(0);
    await page.getByTestId("s15-export-labels").check();
    await page.clock.fastForward(130_000);
    await expect(page.getByTestId("s15-age")).toContainText("old", { timeout: 15_000 });
    await shot(page, info, "stale");
    await page.getByTestId("s15-refresh").click();
    await expect(page.getByTestId("s15-age")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId("s15-export-labels")).not.toBeChecked();
  });

  test("no prices: dollars are dashes and the export leaves them empty", async ({ page }) => {
    await boot(page, { steer: { noPrices: true } });
    await open(page);
    await ready(page);
    await expect(page.getByTestId("s15-row-4-usd")).toContainText("—");
    const file = await download(page, "s15-export-csv");
    expect(parseCsv(file.text)[2]!.slice(8, 11)).toEqual(["250", "", ""]);
  });
});

test("Vault transfers stays under the original tap and keyboard focus when payments become exportable", async ({ page }, info) => {
  await boot(page, { wallet: "watch" });
  // Preserve the first page and delay only the strict read that unlocks the
  // payments report. No wallet, index scan or transfer RPC is needed.
  await page.route("**/features/activity/devStack.ts*", route => route.fulfill({
    contentType: "text/javascript",
    body: `import { createLocalStack as local } from "/src/features/activity/fixture/local.ts";
      import { FIXTURE_USDC } from "/src/data/fixture/index.ts";
      export function createLocalStack() {
        const stack = local();
        return { ...stack, provider: { async read(hook, params, ctx) {
          const value = await stack.provider.read(hook, params, ctx);
          if (hook !== "useProposals") return value;
          if (ctx.archiveProgress) await new Promise((resolve, reject) => {
            window.releaseLedger = resolve;
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
          });
          const send = value.find(p => p.index === "2");
          const transfer = send.actions.find(a => a.kind === "transfer");
          return [{ ...send, status: "executed", cancelled: [], actions: [{ ...transfer,
            asset: { mint: FIXTURE_USDC, symbol: "USDC", decimals: 6 }, amount: "2" }] }];
        } } };
      }`,
  }));
  const trigger = page.getByTestId("s15-vault-transfers");
  const payment = page.getByTestId("s15-export-payments");
  const consent = page.getByTestId("s15-export-labels");
  const sheet = page.getByRole("dialog", { name: "Vault transfers" });
  const files: string[] = [];
  page.on("download", file => files.push(file.suggestedFilename()));
  for (const size of phone(info) ? [390, 320] : [1280]) {
    await page.setViewportSize({ width: size, height: phone(info) ? 844 : 800 });
    await open(page);
    await expect(page.getByTestId("s15-ledger")).toBeVisible();
    await expect(page.getByTestId("s15-row-2")).toContainText("USDC");
    await page.waitForFunction(() => "releaseLedger" in window);
    await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
    await expect(payment).toHaveCount(0);
    await expect(consent).toBeDisabled();
    await expect(consent).not.toBeChecked();
    await page.evaluate(() => document.fonts.ready.then(() => null));
    await page.getByTestId("s15-find").focus();
    await page.keyboard.press("Tab");
    await expect(trigger).toBeFocused();
    const before = await box(page, "s15-vault-transfers");
    const find = await box(page, "s15-find");
    await page.evaluate(() => (window as unknown as { releaseLedger(): void }).releaseLedger());
    await expect(payment).toBeEnabled();
    await expect(page.getByTestId("s15-ledger")).toHaveCount(0);
    await expect(consent).toBeEnabled();
    await expect(consent).not.toBeChecked();
    await expect(trigger).toBeFocused();
    expect(await box(page, "s15-vault-transfers")).toEqual(before);
    expect(await box(page, "s15-find")).toEqual(find);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (phone(info)) await page.touchscreen.tap(before.x + before.width / 2, before.y + before.height / 2);
    else await page.keyboard.press("Enter");
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expectReadable(page.locator(".s15-meta"));
  }
  expect(files).toEqual([]);
  expect(await signed(page)).toBe(0);
});

test("all payment lines are searchable and exported in order, with a total only for matching units", async ({ page }, info) => {
  if (phone(info)) await page.setViewportSize({ width: 320, height: 720 });
  await boot(page, { steer: { payments: true } });
  await open(page);
  await ready(page);
  await expect(page.getByTestId("s15-row-2-amount")).toHaveText("2.000000001 SOL");
  await expect(page.getByTestId("s15-row-2-title")).toHaveText("Send to 2 addresses");
  await expect(page.getByTestId("s15-row-14")).toContainText("Repeated destination");
  await expect(page.getByTestId("s15-row-15-amount")).toHaveText("See details");
  await expect(page.getByTestId("s15-row-15")).not.toContainText("FORGED");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await page.getByTestId("s15-find").click();
  const input = page.getByTestId("s15-search");
  await input.fill("6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58");
  for (const i of ["2", "14", "15"]) await expect(page.getByTestId("s15-row-" + i)).toBeVisible();
  await input.fill("0.000000001");
  await expect(page.getByTestId("s15-row-14")).toHaveCount(0);
  const detail = await download(page, "s15-export-payments");
  expect(detail.name).toMatch(/opensquadron-payments-.*[.]csv$/);
  expect(detail.text.trim().split("\n")).toHaveLength(5);
  expect(detail.text).toContain(",0.000000001,1");
  expect(detail.text).not.toContain("FORGED");
  const json = JSON.parse((await download(page, "s15-export-json")).text);
  expect(json.rows).toHaveLength(2);
  expect(json.payments.map((p: { raw_amount: string }) => p.raw_amount)).toEqual(["1", "2000000000", "1", "2000000"]);
  await input.fill("#1");
  await expect(page.getByTestId("s15-export-payments")).toHaveCount(0);
  expect(await signed(page)).toBe(0);
});
test.describe("paged activity", () => {
  type Harness = { historyFixture: HistorySteering };
  async function setup(page: Page, options: HistorySteering = {}, pauseArchive = false) {
    await boot(page);
    if (pauseArchive) await page.addInitScript(() => Object.assign(window, { pauseNextArchive: true }));
    await page.addInitScript(state => { Object.assign(window, { historyFixture: state }); }, options);
    // Use the real screen and query hooks. Substitute only its development
    // provider. Production builds cannot load this source.
    await page.route("**/features/activity/devStack.ts*", route => route.fulfill({
      contentType: "text/javascript",
      body: `import { createLocalStack as local } from "/src/features/activity/fixture/local.ts";
        import { historyProvider } from "/src/features/proposals/tests/historyFixture.ts";
        import { LiveDataError } from "/src/data/live/errors.ts";
        let stack;
        export function createLocalStack() {
          if (stack) return stack;
          const original = historyProvider(window.historyFixture);
          return stack = { port: local().port, provider: {
            async read(hook, params, ctx) {
              const delay = window.archiveDelay;
              if (delay && hook === "useSquadron") {
                delay.groups++;
                const result = await original.read(hook, params, ctx);
                if (delay.change && delay.attempts >= 2) return { ...result, threshold: result.threshold + 1 };
                return result;
              }
              if (delay && hook === "useProposals" && ctx.archiveProgress) {
                delay.attempts++;
                if (delay.retry && delay.attempts === 1) {
                  ctx.archiveProgress({ phase: "transactions", checked: 49, total: 51 });
                  const error = new LiveDataError("RATE_LIMITED", "Wait");
                  error.retryAt = Date.now() + 45000;
                  throw error;
                }
                if (delay.attempts === (delay.retry ? 2 : 1)) {
                  ctx.archiveProgress({ phase: "indexes", checked: 10, total: 125 });
                  await new Promise((resolve, reject) => {
                    window.archiveReady = resolve;
                    ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
                  });
                }
              }
              if (hook === "useProposals" && ctx.archiveProgress && window.pauseNextArchive) {
                window.pauseNextArchive = false;
                ctx.archiveProgress({ phase: "indexes", checked: 100, total: 1001 });
                await new Promise((resolve, reject) => {
                  window.continueArchive = resolve;
                  ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true });
                });
                ctx.archiveProgress({ phase: "transactions", checked: 4, total: 51 });
                await new Promise((resolve, reject) => {
                  ctx.signal.addEventListener("abort", () => {
                    window.archiveStopped = true;
                    reject(ctx.signal.reason);
                  }, { once: true });
                });
              }
              return original.read(hook, params, ctx);
            }
          }};
        }`,
    }));
    await open(page);
    await expect(page.getByTestId("s15-earlier")).toBeVisible({ timeout: 30_000 });
  }

  async function change(page: Page, changes: HistorySteering) {
    await page.evaluate(next => { Object.assign((window as unknown as Harness).historyFixture, next); }, changes);
  }
  async function state(page: Page) {
    return page.evaluate(() => (window as unknown as Harness).historyFixture);
  }
  async function browsingOnly(page: Page) {
    await expect(page.getByTestId("s15-export-csv")).toBeDisabled();
    await expect(page.getByTestId("s15-export-json")).toBeDisabled();
    for (const id of ["s15-export-payments", "s15-rent", "s15-rent-line", "s15-rent-empty", "s15-rent-none"]) {
      await expect(page.getByTestId(id)).toHaveCount(0);
    }
  }

  test.afterEach(async ({ page }) => {
    expect(await signed(page)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  });

  test("sparse retries keep rows, filters and private search while a full read remains independent", async ({ page }) => {
    await setup(page, { failNext: true, completeError: true, checked: true });
    await expect(page.getByTestId("s15-count")).toHaveText("50 executions loaded");
    await expect(page.getByTestId("s15-earlier-scope")).toContainText("53 proposals loaded");
    await browsingOnly(page);
    await page.getByTestId("s15-earlier-end").click();
    await expect(page.getByTestId("s15-earlier")).toHaveText("Retry earlier", { timeout: 20_000 });
    await expect(page.getByTestId("s15-row-150")).toBeVisible();
    await expect(page.getByTestId("s15-row-101")).toBeVisible();
    await page.getByTestId("s15-find").click();
    await page.getByTestId("s15-search").fill("#1");
    await expect(page.getByTestId("s15-empty-filtered")).toContainText("No matching executions loaded");
    expect(page.url()).not.toContain("#1");
    await change(page, { failNext: false });
    const earlier = page.getByTestId("s15-earlier");
    await earlier.press("Enter");
    await expect(page.getByTestId("s15-earlier-cursor")).toHaveText("Before #51");
    expect((await state(page)).completed).toBeUndefined();
    await earlier.click();
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await expect(page.getByTestId("s15-ledger")).toContainText("Couldn’t verify", { timeout: 20_000 });
    await expect(page.getByTestId("s15-search")).toHaveValue("#1");
    await browsingOnly(page);
    await change(page, { completeError: false });
    await page.getByTestId("s15-read-all").click();
    await expect(page.getByTestId("s15-count")).toHaveText("1 of 51 executed");
    await expect(page.getByTestId("s15-rent")).toBeVisible();
    const filtered = parseCsv((await download(page, "s15-export-csv")).text);
    expect(filtered.slice(1).map(r => r[0])).toEqual(["1"]);
    await page.getByTestId("s15-search").press("Escape");
    const expected = ["1", ...Array.from({ length: 50 }, (_, i) => String(i + 101))];
    expect(parseCsv((await download(page, "s15-export-csv")).text).slice(1).map(r => r[0])).toEqual(expected);
    const json = JSON.parse((await download(page, "s15-export-json")).text);
    expect(json.rows.map((row: { proposal: string }) => row.proposal)).toEqual(expected);
    expect(json.rows.map((row: { proposal: string }) => row.proposal).reverse())
      .toEqual(await page.locator("#root .s15-list .s15-row").evaluateAll(list => list.map(row => row.getAttribute("data-testid")?.slice(8))));
  });

  test("full history reports work, stops without discarding the visible window and can restart", async ({ page }) => {
    await setup(page, {}, true);
    const read = page.getByTestId("s15-read-all");
    await read.click();
    const progress = page.getByTestId("s15-history-progress");
    await expect(progress).toContainText("100 of 1,001");
    await expect(progress.getByRole("progressbar", { name: "Checking proposal numbers" })).toHaveAttribute("max", "1001");
    await browsingOnly(page);
    await page.evaluate(() => (window as unknown as { continueArchive(): void }).continueArchive());
    await expect(progress).toContainText("4 of 51");
    await expect(progress.getByRole("progressbar", { name: "Verifying transactions" })).toHaveAttribute("value", "4");
    await page.getByTestId("s15-stop-history").press("Enter");
    await expect(read).toBeFocused();
    expect(await page.evaluate(() => (window as unknown as { archiveStopped: boolean }).archiveStopped)).toBe(true);
    await expect(page.getByTestId("s15-earlier")).toBeVisible();
    await expect(page.getByTestId("s15-row-1")).toHaveCount(0);
    await expect(progress).toHaveCount(0);
    await browsingOnly(page);
    await read.press("Enter");
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    await expect(page.getByTestId("s15-observed-age")).toBeVisible();
    expect((await state(page)).completed).toBe(1);
  });

  test("an empty first range makes no all-done claim and a full read sees a concurrent execution", async ({ page }) => {
    await setup(page, { emptyStart: true, completeError: true });
    await expect(page.getByTestId("s15-empty")).toContainText("No executions in the loaded history");
    await expect(page.getByTestId("s15-earlier-scope")).toContainText("No proposals in this range.");
    await browsingOnly(page);
    await page.getByTestId("s15-read-all").click();
    await expect(page.getByTestId("s15-ledger")).toContainText("Couldn’t verify", { timeout: 20_000 });
    await browsingOnly(page);
    await page.getByTestId("s15-earlier").click();
    await expect(page.getByTestId("s15-earlier-cursor")).toHaveText("Before #51");
    await change(page, { completeError: false, closed: true });
    await page.getByTestId("s15-read-all").click();
    await expect(page.getByTestId("s15-count")).toHaveText("52 executed");
    await expect(page.getByTestId("s15-row-6")).toBeVisible();
    await expect(page.getByTestId("s15-earlier")).toHaveCount(0);
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    expect((await state(page)).requests).not.toContain("51");
  });

  async function delayed(page: Page, retry: boolean, change = false) {
    await setup(page);
    await page.evaluate(opts => Object.assign(window, { archiveDelay: { ...opts, attempts: 0, groups: 0 } }) && true, { retry, change });
    await page.getByTestId("s15-read-all").click();
    if (retry) {
      await expect(page.getByTestId("s15-ledger")).toContainText("Retrying");
      await page.clock.fastForward(61_001);
    }
    await page.waitForFunction(() => "archiveReady" in window);
    await browsingOnly(page);
  }
  const finish = (page: Page) => page.evaluate(() => (window as unknown as { archiveReady: () => void }).archiveReady());
  const attempts = (page: Page) => page.evaluate(() => (window as unknown as {
    archiveDelay: { attempts: number; groups: number } }).archiveDelay);

  test("an automatic retry arriving after expiry renews only the expired group", async ({ page }) => {
    await delayed(page, true);
    await finish(page);
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    expect(await attempts(page)).toMatchObject({ attempts: 2, groups: 1 });
    expect((await state(page)).completed).toBe(1);
  });

  test("a retry reports its own progress and a changed group needs a matching fresh scan", async ({ page }) => {
    await delayed(page, true, true);
    await expect(page.getByTestId("s15-history-progress")).toContainText("10 of 125");
    await finish(page);
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    expect(await attempts(page)).toMatchObject({ attempts: 3, groups: 1 });
    expect((await state(page)).completed).toBe(2);
  });

  test("a read taking over a minute stays visible and explains why actions need a refresh", async ({ page }) => {
    await delayed(page, false);
    await page.clock.fastForward(61_001);
    await finish(page);
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await expect(page.getByTestId("s15-slow-history")).toContainText("over a minute");
    await browsingOnly(page);
    expect(await attempts(page)).toMatchObject({ attempts: 1, groups: 0 });
    await page.getByTestId("s15-refresh").click();
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    await expect(page.getByTestId("s15-slow-history")).toHaveCount(0);
    expect((await state(page)).completed).toBe(2);
  });

  test("full history after leaving Activity open refreshes the squadron and ledger together", async ({ page }) => {
    await setup(page);
    const read = page.getByTestId("s15-read-all");
    await expect(read).toBeVisible();
    await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_001);
    await read.click();
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    expect((await state(page)).completed).toBe(1);
  });

  test("a stalled full refresh keeps all executed rows visible without unlocking stale exports or rent", async ({ page }) => {
    await setup(page);
    await page.getByTestId("s15-read-all").click();
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    await change(page, { completeError: true });
    await page.clock.fastForward(130_000);
    await expect(page.getByTestId("s15-refresh")).toBeVisible();
    await page.getByTestId("s15-refresh").click();
    await expect(page.getByTestId("s15-ledger")).toContainText("Showing the previous read", { timeout: 20_000 });
    await expect(page.getByTestId("s15-count")).toHaveText("51 executions loaded");
    await expect(page.getByTestId("s15-row-1")).toBeVisible();
    const region = page.getByRole("region", { name: "Activity", exact: true });
    await expect(region).not.toHaveAttribute("aria-busy", "true");
    await expect(region.getByRole("list").first()).toBeVisible();
    await expect(page.getByTestId("s15-loading")).toHaveCount(0);
    await browsingOnly(page);
    // A user may return well after the failed read. Retry must refresh both clocks.
    await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_001);
    await change(page, { completeError: false, closed: true });
    await page.getByTestId("s15-read-all").click();
    await expect(page.getByTestId("s15-count")).toHaveText("52 executed");
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
  });

  test("disconnect resets a private filter and the full-history request", async ({ page }) => {
    await setup(page);
    await page.getByTestId("s15-read-all").click();
    await expect(page.getByTestId("s15-export-csv")).toBeEnabled();
    await page.getByTestId("s15-find").click();
    await page.getByTestId("s15-search").fill("#1");
    await expect(page.getByTestId("s15-count")).toHaveText("1 of 51 executed");
    await page.getByTestId("identity-button").first().click();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await expect(page.getByTestId("s15-search")).toHaveCount(0);
    await expect(page.getByTestId("s15-count")).toHaveText("50 executions loaded");
    await expect(page.getByTestId("s15-earlier")).toBeVisible();
    await browsingOnly(page);
  });

  test("navigation cancels delayed pages and clears private search before a new squadron", async ({ page }) => {
    await setup(page, { holdNext: true });
    await page.getByTestId("s15-find").click();
    await page.getByTestId("s15-search").fill("#150");
    await page.getByTestId("s15-earlier").click();
    await expect.poll(async () => (await state(page)).requests).toContain("101");
    await page.evaluate(path => {
      history.pushState(null, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, `/s/${KEYS.director}/activity`);
    await expect(page.getByTestId("s15-count")).toHaveText("1 executed");
    await expect(page.getByTestId("s15-search")).toHaveCount(0);
    await expect(page.getByTestId("s15-row-23")).toBeVisible();
    await expect(page.getByTestId("s15-row-150")).toHaveCount(0);
    expect((await state(page)).cancelled).toBeGreaterThan(0);
    const file = await download(page, "s15-export-json");
    expect(JSON.parse(file.text).rows.map((row: { proposal: string }) => row.proposal)).toEqual(["23"]);
  });
});
test.describe("batch activity", () => {
  async function fixture(page: Page, state: BatchSteering) {
    await boot(page, { wallet: "watch" });
    await page.addInitScript(batchFixture => { Object.assign(window, { batchFixture }); }, state);
    // Let Activity inherit the harness provider, exactly as it would inherit
    // the configured source in a release. No network or wallet port is used.
    await page.route("**/features/activity/devStack.ts*", route => route.fulfill({
      contentType: "text/javascript",
      body: `import { createLocalStack as local } from "/src/features/activity/fixture/local.ts";
        export function createLocalStack() { return { port: local().port }; }`,
    }));
    await page.goto("/src/features/proposals/tests/harness.html?scenario=batch&at=" + encodeURIComponent("/s/" + RECORDED + "/activity"));
    await ready(page);
    await expect(page.getByTestId("s15-export-json")).toBeEnabled();
  }
  async function noBatchReads(page: Page) {
    expect(await page.evaluate(() => (window as unknown as { batchFixture: BatchSteering }).batchFixture.requests)).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
  }

  for (const status of ["approved", "cancelled"] as const) {
    test(status + " can retain earlier items and only the exact review requests their progress", async ({ page }) => {
      await fixture(page, { status, size: 7, executed: 3 });
      const check = page.getByTestId("s15-batch-review-5");
      await expect(check).toContainText(status === "approved" ? "Approved" : "Cancelled");
      await expect(page.getByTestId("s15-batches")).toContainText("Cancellation only stops the remaining items.");
      await expect(page.getByTestId("s15-export-csv")).toHaveAccessibleDescription(/fully executed proposals only/);
      await expect(page.getByTestId("s15-row-5")).toHaveCount(0);
      await expect(page.getByTestId("s15-rent-5")).toHaveCount(0);
      const csv = parseCsv((await download(page, "s15-export-csv")).text);
      expect(csv.slice(1).map(r => r[0])).toEqual(["1", "4"]);
      expect(JSON.parse((await download(page, "s15-export-json")).text).rows.map((r: { proposal: string }) => r.proposal)).toEqual(["1", "4"]);
      await page.getByTestId("s15-kind-batch").click();
      await expect(page.getByTestId("s15-count")).toHaveText("No fully executed proposals shown");
      await expect(page.getByTestId("s15-empty-filtered")).toHaveCount(0);
      await expect(page.getByTestId("s15-export-json")).toBeDisabled();
      await page.getByTestId("s15-find").click();
      await page.getByTestId("s15-search").fill("#4");
      await expect(check).toHaveCount(0);
      await page.getByTestId("s15-search").fill("#5");
      await expect(check).toBeVisible();
      await noBatchReads(page);
      await check.click();
      await expect(page.getByTestId("s10-batch-progress")).toContainText("3 of 7 executed.");
      await expect(page.getByTestId("s10-batch-item-3-status")).toHaveText("Executed");
      await expect(page.getByTestId("s10-batch-item-4-status")).toHaveText(status === "approved" ? "Next in order" : "Not executed");
      await expect(page.getByTestId("s10-dock")).toHaveCount(0);
      await expect(page.getByTestId("s10")).not.toContainText("Nothing moved");
    });
  }

  test("a fully executed batch is one proposal with no individual item export or assumed totals", async ({ page }, info) => {
    if (phone(info)) await page.setViewportSize({ width: 320, height: 780 });
    await fixture(page, { status: "executed", size: 7, executed: 7 });
    await page.getByTestId("s15-kind-batch").click();
    await expect(page.getByTestId("s15-row-5-title")).toHaveText("Batch #5");
    await expect(page.getByTestId("s15-row-5-amount")).toHaveText("See items");
    await expect(page.getByTestId("s15-row-5-usd")).toHaveCount(0);
    await expect(page.getByTestId("s15-export-payments")).toHaveCount(0);
    await expect(page.getByTestId("s15-batch-export-scope")).toContainText("Individual batch items and batch totals are excluded");
    const csv = parseCsv((await download(page, "s15-export-csv")).text);
    expect(csv).toHaveLength(2);
    expect(csv[1]!.slice(2, 5)).toEqual(["batch", "Batch #5", ""]);
    expect(csv[1]!.slice(7)).toEqual(["", "", "", "", ""]);
    const file = JSON.parse((await download(page, "s15-export-json")).text);
    expect(file.rows).toMatchObject([{ proposal: "5", counterparty: null, amount: null, asset: null, usd: null, fill_signature: null }]);
    expect(file.payments).toBeUndefined();
    await noBatchReads(page);
    await page.getByTestId("s15-row-5-title").click();
    await expect(page.getByTestId("s10-batch-progress")).toContainText("7 of 7 executed.");
  });
});
test.describe("export privacy", () => {
  const destination = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
  const other = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const note = '=SUM(1,2) "Café" 🪴';
  const contact = '+Private "Studio"';
  const privateText = /Private|SUM|Café|Operations|FORGED|Earlier notes|Private filter/;
  const addresses = scopedKey("mainnet-beta", { mode: "watch", key: CONTROLLER });
  const ledger = (page: Page) => page.getByTestId("s15-export-labels");
  const payments = (page: Page) => page.getByTestId("s15-export-payment-labels");
  const book = (label: string) => serializeBook([{ address: destination, label }, { address: other, label: "Private filter" }]);
  async function named(page: Page) {
    await boot(page, { wallet: "watch", steer: { payments: true } });
    await page.addInitScript(({ key, raw }) => {
      localStorage.setItem(key, raw);
      localStorage.setItem("opensquadron.addressbook.v1", raw.replace("Private", "Earlier notes"));
    }, { key: addresses, raw: book(contact) });
    await open(page);
    await ready(page);
    await expect(page.getByTestId("s15-row-14-who")).toHaveText(contact);
    await page.getByTestId("s15-row-14-label").click();
    await page.getByTestId("s15-label-input").fill(note);
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-row-14-label")).toHaveText(note);
    await expect(ledger(page)).not.toBeChecked();
    await expect(payments(page)).not.toBeChecked();
  }

  test("downloads keep keys and units but withhold notes, aliases and vault names by default", async ({ page }, info) => {
    await named(page);
    if (phone(info)) await page.setViewportSize({ width: 320, height: 720 });
    await expectReadable(page.locator(".s15-export-heading"));
    await expectReadable(page.locator(".s15-payment-export"));
    const csv = await download(page, "s15-export-csv");
    const json = await download(page, "s15-export-json");
    const split = await download(page, "s15-export-payments");
    expect(csv.text + json.text + split.text + csv.name + json.name + split.name).not.toMatch(privateText);
    const [header, ...lines] = parseCsv(csv.text);
    const row = lines.find(line => line[0] === "14")!;
    expect(row[header!.indexOf("counterparty")]).toBe(destination);
    expect(row[header!.indexOf("label")]).toBe("");
    expect(row[header!.indexOf("vault")]).toMatch(/^Vault [01]$/);
    const file = JSON.parse(json.text);
    expect(file.rows.find((r: { proposal: string }) => r.proposal === "14")).toMatchObject({
      counterparty: destination, label: null, amount: "19", vault: row[header!.indexOf("vault")],
    });
    expect(file.rows.find((r: { proposal: string }) => r.proposal === "15")).toMatchObject({
      counterparty: other + ", " + destination, label: null, amount: null,
    });
    const [names, ...entries] = parseCsv(split.text);
    expect(entries).toHaveLength(6);
    expect(entries.map(line => [line[names!.indexOf("to")], line[names!.indexOf("raw_amount")]])).toEqual(
      file.payments.map((line: { to: string; raw_amount: string }) => [line.to, line.raw_amount]),
    );
    expect(entries.every(line => !line[names!.indexOf("label")])).toBe(true);
    expect(file.payments.filter((line: { proposal: string }) => line.proposal === "15")
      .map((line: { raw_amount: string }) => line.raw_amount)).toEqual(["1", "2000000"]);
    const select = ledger(page);
    if (phone(info)) await select.tap();
    else { await select.focus(); await page.keyboard.press("Space"); }
    await expect(select).toBeChecked();
    await expect(payments(page)).not.toBeChecked();
    const privateCSV = parseCsv((await download(page, "s15-export-csv")).text).find(line => line[0] === "14")!;
    expect(privateCSV[header!.indexOf("counterparty")]).toBe("'" + contact);
    expect(privateCSV[header!.indexOf("label")]).toBe("'" + note);
    const local = JSON.parse((await download(page, "s15-export-json")).text);
    expect(local.rows.find((r: { proposal: string }) => r.proposal === "14")).toMatchObject({ counterparty: contact, label: note });
    expect(local.payments.filter((p: { proposal: string }) => p.proposal === "14").map((p: { label: string }) => p.label)).toEqual([note, note]);
    await expect(select).toBeChecked();
    expect((await download(page, "s15-export-payments")).text).not.toMatch(privateText);
    await expect(select).not.toBeChecked();
    await payments(page).check();
    const paymentFile = parseCsv((await download(page, "s15-export-payments")).text);
    expect(paymentFile.filter(line => line[0] === "14").map(line => line[names!.indexOf("label")])).toEqual(["'" + note, "'" + note]);
    await expect(payments(page)).toBeChecked();
    expect((await download(page, "s15-export-json")).text).not.toMatch(privateText);
    await expect(payments(page)).not.toBeChecked();
    await expect(page.getByTestId("s15-row-14-who")).toHaveText(contact);
    await expect(page.getByTestId("s15-row-14-label")).toHaveText(note);
    expect(await page.evaluate(key => localStorage.getItem(key), addresses)).toBe(book(contact));
  });

  test("a new address-book entry or note, a private search and a return to the same filter each need a new choice", async ({ page }) => {
    await named(page);
    await ledger(page).check();
    await page.evaluate(({ key, raw }) => {
      localStorage.setItem(key, raw);
      dispatchEvent(new StorageEvent("storage", { key, newValue: raw }));
    }, { key: addresses, raw: book("Private revised") });
    await expect(page.getByTestId("s15-row-14-who")).toHaveText("Private revised");
    await expect(ledger(page)).not.toBeChecked();
    await payments(page).check();
    await page.getByTestId("s15-row-14-label").click();
    await page.getByTestId("s15-label-input").fill("Private revised note");
    await page.getByTestId("s15-label-save").click();
    await expect(page.getByTestId("s15-row-14-label")).toHaveText("Private revised note");
    await expect(payments(page)).not.toBeChecked();
    await ledger(page).check();
    await page.getByTestId("s15-find").click();
    const input = page.getByTestId("s15-search");
    await input.fill("Private filter");
    await expect(page.getByTestId("s15-row-14")).toHaveCount(0);
    await expect(page.getByTestId("s15-row-2")).toBeVisible();
    await expect(ledger(page)).not.toBeChecked();
    const filtered = await download(page, "s15-export-json");
    expect(filtered.text).not.toMatch(privateText);
    expect(JSON.parse(filtered.text).rows.map((r: { proposal: string }) => r.proposal)).toEqual(["2", "15"]);
    await input.press("Escape");
    await expect(ledger(page)).not.toBeChecked();
    await expect(page.getByTestId("s15-row-14-who")).toHaveText("Private revised");
  });

  test("leaving a watch identity and changing networks cannot carry consent or names across scopes", async ({ page }) => {
    await named(page);
    await ledger(page).check();
    await page.getByTestId("identity-button").first().click();
    await page.getByRole("button", { name: "Stop watching" }).click();
    await expect(page.getByTestId("s15-row-14-label")).toHaveText("Add label");
    await expect(ledger(page)).not.toBeChecked();
    await expect(page.getByTestId("s15-row-14-who")).not.toHaveText(contact);
    await page.getByTestId("identity-button").first().click();
    await page.getByLabel("Watch an address", { exact: true }).fill(CONTROLLER);
    await page.getByRole("button", { name: "Watch", exact: true }).click();
    await expect(page.getByTestId("s15-row-14-label")).toHaveText(note);
    await expect(ledger(page)).not.toBeChecked();
    await payments(page).check();
    for (const network of ["devnet", "mainnet-beta"]) {
      await page.evaluate(({ key, network }) => {
        localStorage.setItem(key, JSON.stringify({ network }));
        dispatchEvent(new StorageEvent("storage", { key }));
      }, { key: STORAGE_KEY, network });
      await expect(page.getByTestId("s15-row-14-label")).toHaveText(network === "devnet" ? "Add label" : note);
      await expect(payments(page)).not.toBeChecked();
      expect((await download(page, "s15-export-payments")).text).not.toMatch(privateText);
    }
  });

  test("an expired payment report cannot download between age ticks", async ({ page }) => {
    await named(page);
    await payments(page).check();
    const downloads: string[] = [];
    page.on("download", file => downloads.push(file.suggestedFilename()));
    await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + 61_001);
    await page.getByTestId("s15-export-payments").evaluate(node => (node as HTMLButtonElement).click());
    await expect(payments(page)).not.toBeChecked();
    expect(downloads).toEqual([]);
  });
});
