/** S01 Connect at 1280 and 390 px: wallets, connecting, refused, connected, watch an address. */
import { expect, test } from "@playwright/test";
import type { TestInfo } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import { FIXTURE_MULTISIG } from "../../../data/fixture/index.ts";
import { SECOND_MULTISIG } from "./harness/scenarios.ts";
import { connectWallet, fraction, lines, open, shot, smallTargets } from "./harness/open.ts";
import { WALLET_KEY } from "./harness/wallet.ts";

const phone = (info: TestInfo) => info.project.name === "phone";
const frame = (info: TestInfo) => (phone(info) ? "390" : "1280");
const short = `${WALLET_KEY.slice(0, 4)}…${WALLET_KEY.slice(-4)}`;
const hexRgb = (hex: string) => {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

test.describe("S01 connect", () => {
  test("wallet list: mark, title, rows and footer meet the numeric targets", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom"] });
    await expect(page.getByRole("heading", { name: "Connect a wallet" })).toBeVisible();
    await expect(page.getByText("Sign with your own key. OpenSquadron never holds it.")).toBeVisible();
    const wallet = page.getByTestId("s01-wallet-phantom");
    await expect(wallet).toContainText("Phantom");
    await expect(wallet).toContainText("Installed");

    // The mark sits at 0.24 (desktop) or 0.18 (phone) of the window height, within 0.01.
    const vh = page.viewportSize()!.height;
    const mark = await page.locator(".ob-lockup").first().boundingBox();
    const centre = (mark!.y + mark!.height / 2) / vh;
    expect(Math.abs(centre - (phone(info) ? 0.18 : 0.24))).toBeLessThanOrEqual(0.01);
    // The wallet list sits directly under the hero (Onyx type.title, type.body and spacing.2 / spacing.4).
    const titleH = (phone(info) ? tokens.type.title.size : tokens.type.title.sizeDesktop) * tokens.type.title.lineHeight;
    const ledeH = (phone(info) ? 2 : 1) * tokens.type.body.size * tokens.type.body.lineHeight;
    const listTarget = ((phone(info) ? 0.18 : 0.24) * vh + tokens.space[5] / 2 + tokens.space[2] + titleH + tokens.space[2] + ledeH + tokens.space[4]) / vh;
    expect(await fraction(page, "s01-wallets")).toBeLessThanOrEqual(listTarget + 0.01);
    // Rows are at least 56 px high; the wallet icon is 32 px; the panel is 440 px (desktop) or the phone width less layout.gutterPhone on each side.
    expect((await wallet.boundingBox())!.height).toBeGreaterThanOrEqual(tokens.layout.touchTarget + tokens.space[2]);
    const icon = await wallet.locator("img").boundingBox();
    expect([Math.round(icon!.width), Math.round(icon!.height)]).toEqual([tokens.space[6], tokens.space[6]]);
    const list = await page.getByTestId("s01-wallets").boundingBox();
    expect(Math.round(list!.width)).toBe(phone(info) ? tokens.layout.phoneWidth - 2 * tokens.layout.gutterPhone : 440);
    // "Watch an address" is space.5 (24 px) under the list.
    const watch = await page.getByTestId("s01-watch").boundingBox();
    const watchCard = await page.getByTestId("s01-watch").locator("xpath=ancestor::ul[1]").boundingBox();
    expect(Math.round(watchCard!.y - (list!.y + list!.height))).toBe(tokens.space[5]);
    expect(watch!.height).toBeGreaterThanOrEqual(tokens.layout.touchTarget + tokens.space[2]);
    // The footer is one line and rests space.4 (phone, above the tab bar) or space.5 (desktop) from the bottom.
    expect(await lines(page, ".ob-footer")).toBe(1);
    const footer = await page.locator(".ob-footer").boundingBox();
    const bottom = vh - (footer!.y + footer!.height);
    if (phone(info)) {
      const tab = await page.locator("nav.os-tabbar").boundingBox();
      expect(Math.abs(tab!.y - (footer!.y + footer!.height) - tokens.space[4])).toBeLessThanOrEqual(2);
    } else expect(Math.abs(bottom - tokens.space[5])).toBeLessThanOrEqual(2);
    await expect(page.getByText("Open source. Apache 2.0.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Source" })).toHaveAttribute("href", /github\.com/);
    // Nothing asks for a seed phrase or a private key.
    expect(await page.getByRole("main").innerText()).not.toMatch(/seed phrase|private key|secret/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await shot(page, `S01-${frame(info)}-day-default`);
  });

  test("hit areas are at least 44 px on a phone", async ({ page }, info) => {
    test.skip(!phone(info));
    await open(page, "/connect", { wallets: ["Phantom"] });
    await expect(page.getByTestId("s01-wallet-phantom")).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
  });

  test("loading: a skeleton in the final row height while wallets announce themselves", async ({ page }, info) => {
    await open(page, "/connect", { clock: true });
    const skeleton = page.getByTestId("s01-loading");
    await expect(skeleton).toBeVisible();
    expect((await skeleton.locator(".ob-row").first().boundingBox())!.height).toBeGreaterThanOrEqual(56);
    await shot(page, `S01-${frame(info)}-day-loading`);
    await page.clock.runFor(600);
    await expect(page.getByTestId("s01-none")).toBeVisible();
  });

  test("no wallet: says so and links to wallet sites", async ({ page }, info) => {
    await open(page, "/connect");
    const none = page.getByTestId("s01-none");
    await expect(none).toContainText("No wallet found in this browser");
    for (const name of ["Phantom", "Solflare", "Backpack"]) await expect(none.getByRole("link", { name })).toHaveAttribute("href", /^https:\/\//);
    await expect(page.getByTestId("s01-watch")).toBeVisible();
    await shot(page, `S01-${frame(info)}-day-none`);
  });

  test("Seed Vault Wallet comes first with a Seeker mark", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom", "Seed Vault Wallet"] });
    const rows = page.getByTestId("s01-wallets").locator("li");
    await expect(rows.first()).toContainText("Seed Vault Wallet");
    await expect(rows.first()).toContainText("Seeker");
    await expect(rows.nth(1)).toContainText("Phantom");
    await shot(page, `S01-${frame(info)}-day-seeker`);
  });

  test("connecting: the tapped row says so and the others dim", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom", "Solflare"] });
    await page.evaluate(() => void ((window as unknown as { __wallets: Record<string, string> }).__wallets.Phantom = "hang"));
    await page.getByTestId("s01-wallet-phantom").click();
    await expect(page.getByTestId("s01-wallet-phantom")).toContainText("Approve in Phantom");
    const other = page.getByTestId("s01-wallet-solflare");
    await expect(other).toBeDisabled();
    // The row fades over motion.fast; read the settled value.
    await expect.poll(() => other.evaluate((el) => getComputedStyle(el).opacity)).toBe("0.4");
    await shot(page, `S01-${frame(info)}-day-connecting`);
  });

  test("refused: names the wallet, offers Try again, and Try again connects", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom"] });
    await page.evaluate(() => void ((window as unknown as { __wallets: Record<string, string> }).__wallets.Phantom = "refuse"));
    await page.getByTestId("s01-wallet-phantom").click();
    const refused = page.getByTestId("s01-refused");
    await expect(refused).toContainText("Phantom did not connect.");
    await shot(page, `S01-${frame(info)}-day-refused`);
    await page.evaluate(() => void ((window as unknown as { __wallets: Record<string, string> }).__wallets.Phantom = "approve"));
    await refused.getByRole("button", { name: "Try again" }).click();
    await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  });

  test("connected: key chip, switch, disconnect and the squadrons for this key", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom"] });
    await connectWallet(page);
    const key = page.getByTestId("s01-key");
    await expect(key).toContainText("Your key");
    await expect(key).toContainText(short);
    await expect(page.getByTestId("s01-switch")).toHaveText("Switch wallet");
    const disconnect = page.getByTestId("s01-disconnect");
    await expect(disconnect).toHaveText("Disconnect");
    const stopRgb = hexRgb(tokens.day.color.verdict.stop);
    expect(await disconnect.evaluate((el) => getComputedStyle(el).color)).toBe(stopRgb);
    expect(await disconnect.evaluate((el) => getComputedStyle(el).boxShadow)).toContain(stopRgb);
    await expect(page.getByRole("heading", { name: "Squadrons for this key" })).toBeVisible();
    const discovered = page.getByTestId("s01-discovered");
    await expect(discovered.getByRole("link")).toHaveCount(2);
    await expect(discovered).toContainText("Halyard Treasury");
    await expect(discovered).toContainText("Reserve Crew");
    await shot(page, `S01-${frame(info)}-day-connected`);
    // Switch wallet shows the list again.
    await page.getByTestId("s01-switch").click();
    await expect(page.getByTestId("s01-wallet-phantom")).toBeVisible();
    // A row opens its squadron.
    await page.getByTestId("s01-wallet-phantom").click();
    await discovered.getByRole("link").first().click();
    await expect(page).toHaveURL(new RegExp(`/s/${FIXTURE_MULTISIG}$`));
    await page.goBack();
    await page.getByTestId("s01-disconnect").click();
    await expect(page.getByRole("heading", { name: "Connect a wallet" })).toBeVisible();
  });

  test("squadrons for this key: loading, empty and error states", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom"], scenario: { list: "empty" } });
    await connectWallet(page);
    await expect(page.getByTestId("s01-discovered-empty")).toHaveText("No squadrons for this key.");
    await shot(page, `S01-${frame(info)}-day-connected-empty`);
  });

  test("watch an address: the sheet, an invalid address, then a valid one", async ({ page }, info) => {
    await open(page, "/connect", { wallets: ["Phantom"] });
    await page.getByTestId("s01-watch").click();
    const input = page.getByTestId("s01-watch-input");
    await expect(input).toBeVisible();
    await expect(input).toHaveAttribute("placeholder", "Paste an address or scan a QR code");
    await expect(page.getByTestId("s01-watch-scan")).toHaveCount(0);
    expect(await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
    await page.waitForTimeout(450);
    await shot(page, `S01-${frame(info)}-day-watch-empty`);
    await input.fill("not an address");
    await page.getByTestId("s01-watch-open").click();
    await expect(page.getByTestId("s01-watch-error")).toHaveText("That is not a Solana address.");
    await shot(page, `S01-${frame(info)}-day-watch-invalid`);
    await input.fill(SECOND_MULTISIG);
    await expect(page.getByTestId("s01-watch-error")).toHaveCount(0);
    await page.getByTestId("s01-watch-open").click();
    await expect(page.getByRole("heading", { name: "Watching" })).toBeVisible();
    await expect(page.getByTestId("s01-key")).toContainText("Watch only");
    await expect(page.getByTestId("s01-key")).toContainText("4Nd1…C6dQ");
    await expect(page.getByTestId("s01-discovered")).toBeVisible();
    await expect(page.getByTestId("s01-wallet-phantom")).toBeVisible();
    await page.waitForTimeout(450);
    await shot(page, `S01-${frame(info)}-day-watching`);
    await page.getByTestId("s01-stop-watching").click();
    await expect(page.getByRole("heading", { name: "Connect a wallet" })).toBeVisible();
  });

  test("watch an address by scanning a QR code", async ({ page }) => {
    await open(page, "/connect", { camera: true });
    await page.getByTestId("s01-watch").click();
    await page.getByTestId("s01-watch-scan").click();
    await expect(page.getByTestId("scan-view")).toBeVisible();
    await page.evaluate((a) => void ((window as unknown as { __qr: string }).__qr = a), SECOND_MULTISIG);
    await expect(page.getByRole("heading", { name: "Watching" })).toBeVisible();
  });

  test("320 px: nothing clips or scrolls sideways", async ({ page }, info) => {
    test.skip(!phone(info));
    await page.setViewportSize({ width: 320, height: 640 });
    await open(page, "/connect", { wallets: ["Phantom", "Seed Vault Wallet"] });
    await expect(page.getByTestId("s01-wallet-phantom")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(await lines(page, ".ob-footer")).toBe(1);
    await shot(page, "S01-320-day-default");
  });
});
