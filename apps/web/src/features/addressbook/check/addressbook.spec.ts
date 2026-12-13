/**
 * The address book on this device: the numbers are the targets of the design intent in the task
 * summary; the rest walks add, edit, remove, export and import, and shows Send reads what is saved.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { walletInit } from "../../send/check/fakeWallet.ts";
import { MULTISIG, TREASURER } from "../../send/check/constants.ts";
import { scopedKey } from "../book.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PAGE = "/src/features/addressbook/check/harness.html";
const EARLIER = "opensquadron.addressbook.v1";
const KEY = scopedKey("mainnet-beta", { mode: "none" });
const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const B = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL";
const C = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";

async function open(page: Page, saved?: unknown) {
  if (saved !== undefined) await page.addInitScript(([k, v]) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem(k as string, v as string); sessionStorage.setItem("seeded", "1"); } }, [KEY, typeof saved === "string" ? saved : JSON.stringify(saved)]);
  await page.goto(PAGE);
  await page.getByTestId("ab").waitFor();
}
const saved = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), KEY);

test.describe("numeric targets", () => {
  test("rows are 44 px or more, a full address is on screen, and nothing scrolls sideways", async ({ page }, info) => {
    await open(page, [{ label: "Payroll", address: A }, { label: "Landlord", address: B }]);
    const rows = page.getByTestId("ab-row");
    await expect(rows).toHaveCount(2);
    for (const row of await rows.all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(rows.first()).toContainText(B);
    if (info.project.name === "phone") expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await page.getByTestId("ab-submit").boundingBox())!.height).toBe(52);
  });

  test("the address is two lines or fewer at 390 and one at 1280", async ({ page }, info) => {
    await open(page, [{ label: "Payroll", address: A }]);
    const lines = await page.locator(".ab-key").evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)));
    expect(lines).toBe(info.project.name === "phone" ? 2 : 1);
  });
});

test.describe("states", () => {
  test("empty says what appears here and how to fill it", async ({ page }) => {
    await open(page);
    await expect(page.getByTestId("ab")).toHaveAttribute("data-state", "empty");
    await expect(page.getByTestId("ab-empty")).toContainText("Add a label for a key you pay often.");
    await expect(page.getByTestId("ab-export")).toBeDisabled();
  });

  test("a list that cannot be read is reported, kept as it is, and read again on request", async ({ page }) => {
    await open(page, "{not json");
    await expect(page.getByTestId("ab-error")).toContainText("The address book could not be read.");
    await expect(page.getByTestId("ab-add")).toHaveCount(0);
    expect(await page.evaluate((k) => localStorage.getItem(k), KEY)).toBe("{not json");
    await page.evaluate((k) => localStorage.setItem(k, "[]"), KEY);
    await page.getByTestId("ab-retry").click();
    await expect(page.getByTestId("ab-empty")).toBeVisible();
  });

  test("a browser that keeps no site data says so", async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } }));
    await page.goto(PAGE);
    await expect(page.getByTestId("ab-error")).toContainText("This browser does not keep site data.");
  });
});

test.describe("using it", () => {
  test("add stores complete addresses sorted by label in this browser scope", async ({ page }) => {
    await open(page);
    await page.getByTestId("ab-label").fill("Payroll");
    await page.getByTestId("ab-address").fill(A);
    await page.getByTestId("ab-submit").click();
    await page.getByTestId("ab-label").fill("Acme");
    await page.getByTestId("ab-address").fill(B);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByTestId("ab-row")).toHaveCount(2);
    await expect(page.getByTestId("ab-row").first()).toContainText("Acme");
    expect(await saved(page)).toEqual([{ label: "Acme", address: B }, { label: "Payroll", address: A }]);
    await expect(page.getByTestId("ab-label")).toHaveValue("");
  });

  test("each problem sits under its field in words", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("Enter a label.")).toBeVisible();
    await page.getByTestId("ab-label").fill("New");
    await page.getByTestId("ab-address").fill("7xKXtg2CW87");
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("That is not a Solana address.")).toBeVisible();
    await page.getByTestId("ab-address").fill(A);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("Already saved as Payroll.")).toBeVisible();
    await page.getByTestId("ab-label").fill("payroll");
    await page.getByTestId("ab-address").fill(B);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("That label names another address.")).toBeVisible();
  });

  test("rename, then remove with undo", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    await page.getByRole("button", { name: "Edit Payroll" }).click();
    await expect(page.getByTestId("ab-edit-address")).toHaveText(A);
    await page.getByTestId("ab-edit-label").fill("Payroll team");
    await page.getByTestId("ab-save").click();
    await expect(page.getByTestId("ab-row")).toContainText("Payroll team");
    await page.getByRole("button", { name: "Edit Payroll team" }).click();
    await page.getByTestId("ab-remove").click();
    await expect(page.getByTestId("ab-row")).toHaveCount(1);
    await expect(page.getByTestId("ab-edit-address")).toHaveText(A);
    await page.getByTestId("ab-confirm-remove").click();
    await expect(page.getByTestId("ab-empty")).toBeVisible();
    await expect(page.getByTestId("ab-undo")).toContainText("Removed Payroll team.");
    await page.getByTestId("ab-undo-button").click();
    await expect(page.getByTestId("ab-row")).toContainText("Payroll team");
    expect(await saved(page)).toEqual([{ label: "Payroll team", address: A }]);
  });

  test("export downloads the list; import merges a file and counts what it skipped", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("ab-export").click()]);
    expect(download.suggestedFilename()).toBe("address-book.json");
    const dir = mkdtempSync(join(tmpdir(), "ab-"));
    const path = join(dir, "book.json");
    await download.saveAs(path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([{ label: "Payroll", address: A }]);

    const file = join(dir, "in.json");
    writeFileSync(file, JSON.stringify([{ label: "Payroll", address: A }, { label: "Landlord", address: B }, { label: "Bad", address: "x" }]));
    await page.getByTestId("ab-file").setInputFiles(file);
    await expect(page.getByTestId("ab-preview")).toContainText(B);
    await expect(page.getByTestId("ab-preview-count")).toContainText("1 new · 2 invalid or duplicate");
    expect(await saved(page)).toEqual([{ label: "Payroll", address: A }]);
    await page.getByTestId("ab-confirm-import").click();
    await expect(page.getByTestId("ab-change")).toHaveText("1 added, 2 skipped.");
    await expect(page.getByTestId("ab-row")).toHaveCount(2);

    writeFileSync(file, "hello");
    await page.getByTestId("ab-file").setInputFiles(file);
    await expect(page.getByTestId("ab-note")).toContainText("That file is not an address book.");
    await expect(page.getByTestId("ab-row")).toHaveCount(2);
  });

  test("a second tab sees the change", async ({ page, context }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    const other = await context.newPage();
    await other.goto(PAGE);
    await other.getByTestId("ab").waitFor();
    await other.getByTestId("ab-label").fill("Landlord");
    await other.getByTestId("ab-address").fill(C);
    await other.getByTestId("ab-submit").click();
    await expect(page.getByTestId("ab-row")).toHaveCount(2);
  });
});

test.describe("isolation and recovery", () => {
  test("earlier contacts are hidden until selected for copying, and the original remains untouched", async ({ page }) => {
    const earlier = JSON.stringify([{ label: "Before", address: A }, { label: "Private", address: B }]);
    await page.addInitScript(([name, text]) => localStorage.setItem(name!, text!), [EARLIER, earlier]);
    await open(page);
    await expect(page.getByTestId("ab-earlier")).toBeVisible();
    await expect(page.getByTestId("ab")).not.toContainText(A);
    expect(await saved(page)).toBeNull();
    await page.getByTestId("ab-review-earlier").click();
    await expect(page.getByTestId("ab-confirm-import")).toBeDisabled();
    await page.getByRole("checkbox", { name: /Before/ }).check();
    await page.getByTestId("ab-confirm-import").click();
    await expect(page.getByTestId("ab-row")).toHaveCount(1);
    expect(await saved(page)).toEqual([{ label: "Before", address: A }]);
    expect(await page.evaluate((key) => localStorage.getItem(key), EARLIER)).toBe(earlier);
    await page.getByTestId("ab-undo-button").click();
    await expect(page.getByTestId("ab-empty")).toBeVisible();
  });

  test("wallet and network switches isolate lists, close an edit and carry the selected source and recipient into Send", async ({ page }) => {
    await page.route(url => url.hostname !== "localhost", route => route.abort());
    const walletKey = scopedKey("mainnet-beta", { mode: "wallet", key: TREASURER });
    const devnetKey = scopedKey("devnet", { mode: "wallet", key: TREASURER });
    await page.addInitScript(walletInit, { address: TREASURER });
    await page.addInitScript(([local, main, devnet, a, b]) => {
      localStorage.setItem(local!, JSON.stringify([{ label: "Local", address: a }]));
      localStorage.setItem(main!, JSON.stringify([{ label: "Main", address: b }]));
      localStorage.setItem(devnet!, JSON.stringify([{ label: "Devnet", address: a }]));
    }, [KEY, walletKey, devnetKey, C, A]);
    await page.goto(`${PAGE}?squadron=1`);
    await expect(page.getByTestId("ab-row")).toContainText("Local");
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ab-row")).toContainText("Main");
    await expect(page.getByTestId("ab-row")).not.toContainText("Local");
    await page.getByTestId("ab-vault").selectOption("1");
    await expect(page.getByTestId("ab-send")).toHaveAttribute("href", `/s/${MULTISIG}/send?vault=1&recipient=${A}`);
    const before = await page.evaluate(() => history.state);
    expect(before.osPrev).toBe(`/s/${MULTISIG}/assets`);
    expect(JSON.stringify(before)).not.toContain(TREASURER);
    expect(JSON.stringify(before)).not.toContain(A);
    expect(JSON.stringify(before)).not.toContain("Main");
    await page.getByTestId("ab-send").click();
    await expect(page).toHaveURL(`/s/${MULTISIG}/send?vault=1&recipient=${A}`);
    await page.goBack();
    await expect(page.getByTestId("ab-vault")).toHaveValue("1");
    await expect(page.getByTestId("ab-send")).toHaveAttribute("href", `/s/${MULTISIG}/send?vault=1&recipient=${A}`);
    expect(await page.evaluate(() => history.state)).toEqual(before);
    await page.getByRole("button", { name: "Edit Main" }).click();
    await page.evaluate(() => {
      const key = "opensquadron.settings.v1";
      const newValue = JSON.stringify({ version: 1, network: "devnet" });
      localStorage.setItem(key, newValue);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    });
    await expect(page.getByTestId("ab-row")).toContainText("Devnet");
    await expect(page.getByTestId("ab-edit")).toHaveCount(0);
    await expect(page.getByTestId("ab-row")).not.toContainText(A);
    await expect(page.getByTestId("ab-select-source")).toBeVisible();
    await expect(page.getByTestId("ab-vault")).toHaveValue("");
    await expect(page.getByTestId("ab-send")).toHaveCount(0);
    await page.getByTestId("ab-vault").selectOption("0");
    await expect(page.getByTestId("ab-select-source")).toHaveCount(0);
    await expect(page.getByTestId("ab-send")).toHaveAttribute("href", `/s/${MULTISIG}/send?vault=0&recipient=${C}`);
  });

  test("a failed save retains the draft and an operator can retry it", async ({ page }) => {
    await open(page);
    await page.evaluate((key) => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (name, value) {
        if (key !== name) return set.call(this, name, value);
        Storage.prototype.setItem = set;
        throw new Error("Storage refused");
      };
    }, KEY);
    await page.getByTestId("ab-label").fill("Payroll");
    await page.getByTestId("ab-address").fill(A);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByTestId("ab-note")).toContainText("could not be saved");
    await expect(page.getByTestId("ab-label")).toHaveValue("Payroll");
    await expect(page.getByTestId("ab-address")).toHaveValue(A);
    await page.getByTestId("ab-submit").click();
    await expect(page.getByTestId("ab-row")).toContainText(A);
  });

  test("an edit made in a second tab invalidates an open removal confirmation", async ({ page, context }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    await page.getByRole("button", { name: "Edit Payroll" }).click();
    await page.getByTestId("ab-remove").click();
    const other = await context.newPage();
    await other.goto(PAGE);
    await other.getByRole("button", { name: "Edit Payroll" }).click();
    await other.getByTestId("ab-edit-label").fill("Updated");
    await other.getByTestId("ab-save").click();
    await expect(page.getByTestId("ab-confirm-remove")).toBeDisabled();
    await expect(page.getByTestId("ab-edit")).toContainText("changed in another tab");
    expect(await saved(page)).toEqual([{ label: "Updated", address: A }]);
  });

  test("a stale compare-and-write cannot replace a newer list even before the storage event", async ({ page }) => {
    await open(page, [{ label: "Payroll", address: A }]);
    await page.getByRole("button", { name: "Edit Payroll" }).click();
    await page.getByTestId("ab-edit-label").fill("Overwrite attempt");
    await page.evaluate(([key, address]) => {
      localStorage.setItem(key!, JSON.stringify([{ label: "Newer", address }]));
      (document.querySelector('[data-testid="ab-save"]') as HTMLButtonElement).click();
    }, [KEY, A]);
    await expect(page.getByTestId("ab-edit")).toContainText("changed");
    expect(await saved(page)).toEqual([{ label: "Newer", address: A }]);
  });
});

test.describe("editing and accessibility", () => {
  test("changing an address requires both keys, explicit confirmation and supports undo", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await open(page, [{ label: "Payroll", address: A }, { label: "Rent", address: C }]);
    await page.getByRole("button", { name: "Edit Payroll" }).press("Enter");
    await page.getByTestId("ab-replace").click();
    await page.getByTestId("ab-new-address").fill(C);
    await page.getByTestId("ab-review-replace").click();
    await expect(page.getByRole("alert")).toContainText("Already saved as Rent.");
    await page.getByTestId("ab-new-address").fill(B);
    await page.getByTestId("ab-review-replace").click();
    await expect(page.getByTestId("ab-edit-address")).toHaveText(A);
    await expect(page.getByTestId("ab-confirm-target")).toContainText(B);
    expect((await saved(page))[0].address).toBe(A);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByTestId("ab-confirm-replace").click();
    await expect(page.getByTestId("ab-undo")).toBeVisible();
    expect((await saved(page))[0].address).toBe(B);
    await page.getByTestId("ab-undo-button").click();
    await expect(page.getByTestId("ab-row").first()).toContainText(A);
  });

  test("search, full-address copy recovery, strict paste and label errors", async ({ page }) => {
    await open(page, [{ label: "Ops", address: A }, { label: "Rent", address: B }]);
    await page.getByTestId("ab-search").fill("REn");
    await expect(page.getByTestId("ab-row")).toHaveCount(1);
    await expect(page.getByTestId("ab-row")).toContainText(B);
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
    await page.getByTestId("ab-copy").click();
    await expect(page.getByLabel("Address to copy")).toHaveValue(B);
    await expect(page.getByLabel("Address to copy")).toBeFocused();
    await page.getByTestId("ab-paste").click();
    await expect(page.getByTestId("ab-address")).toBeFocused();
    await page.getByTestId("ab-address").fill(A + "\n" + C);
    await page.getByTestId("ab-label").fill("Invoice\u202E7");
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("Remove hidden characters from the label.")).toBeVisible();
    await page.getByTestId("ab-label").fill("A".repeat(33));
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("Use 32 characters or fewer.")).toBeVisible();
    await page.getByTestId("ab-label").fill("Acceptable");
    await page.getByTestId("ab-submit").click();
    await expect(page.getByText("That is not a Solana address.")).toBeVisible();
  });

  test("malformed rows stay untouched and an original download is available", async ({ page }) => {
    const rows = [{ label: "Payroll", address: A }, { address: B }];
    await open(page, rows);
    await expect(page.getByTestId("ab-error")).toBeVisible();
    await expect(page.getByTestId("ab-import")).toBeDisabled();
    await expect(page.getByTestId("ab-raw")).toBeEnabled();
    expect(await saved(page)).toEqual(rows);
  });

  test("cancelled and oversized file imports never rewrite the current list", async ({ page }) => {
    const rows = [{ label: "Payroll", address: A }];
    await open(page, rows);
    const upload = (buffer: Buffer) => page.getByTestId("ab-file").setInputFiles({ name: "contacts.json", mimeType: "application/json", buffer });
    await upload(Buffer.from(JSON.stringify([{ label: "New", address: C }])));
    await expect(page.getByTestId("ab-preview")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("ab-preview")).toHaveCount(0);
    await upload(Buffer.alloc(512 * 1024 + 1));
    await expect(page.getByTestId("ab-note")).toContainText("too large");
    expect(await saved(page)).toEqual(rows);
  });
});
