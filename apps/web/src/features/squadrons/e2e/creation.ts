import { expect, type Locator, type Page } from "@playwright/test";
import { multisigPda } from "@opensquadron/txcheck";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import { decodeBase58 } from "../../../app/address.ts";
import { FOUNDER, SECOND } from "../../create/e2e/constants.ts";
import { recoveryKey } from "../../create/receipt.ts";

export const creation = {
  creator: FOUNDER, network: "mainnet-beta", createKey: SECOND, multisig: multisigPda(SECOND),
  signature: "1".repeat(63) + "2", lastValidBlockHeight: 200, slot: 10, label: "Private label",
} as const;
export const receiptKey = recoveryKey(creation);
export const savedReceipt = JSON.stringify(creation);
export const settingsKey = "opensquadron.settings.v1";
export const founder = { wallets: ["Phantom"], walletPublicKey: Array.from(decodeBase58(FOUNDER)!) };
export const returning = {
  "opensquadron.wallet.v1": JSON.stringify("Phantom"),
  [receiptKey]: savedReceipt,
  [settingsKey]: JSON.stringify({ rpcPrimary: "https://alpha.example.org", rpcSecondary: "https://beta.example.net" }),
};

/** The ordinary app may read its fixture provider. Status, config reads and
 * creation wallets have no reason to start on these entry screens. */
export function creationRequests(page: Page) {
  const requests: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" || /\/create\/(engine|recovery|chain|SignSheet|CreateScreen)\.tsx?/.test(request.url())) {
      requests.push(new URL(request.url()).pathname);
    }
  });
  return requests;
}

export async function reviewCreation(page: Page, link: Locator, group: Locator, mobile: boolean) {
  await expect(link).toHaveAttribute("href", "/create");
  await expect(link).toContainText("Review squadron creation");
  await expect(link).toContainText("Saved here. Status unknown.");
  const markup = await link.evaluate(el => el.outerHTML);
  for (const field of [creation.creator, creation.createKey, creation.signature, creation.label, creation.multisig]) {
    expect(markup).not.toContain(field);
  }
  for (const width of mobile ? [390, 320] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await expectReadable(group);
      expect(await link.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  }
  if (mobile) await link.tap();
  else {
    await link.focus();
    await page.keyboard.press("Enter");
  }
  await expect(page).toHaveURL("/create");
  const pending = page.getByTestId("s04-pending");
  await expect(pending).toContainText(creation.label, { timeout: 20_000 });
  await expect(pending.getByTestId("s04-result-address")).toContainText(creation.multisig);
  await expect(pending.getByTestId("s04-check-status")).toBeEnabled();
  await expect(page.getByTestId("s04-create")).toHaveCount(0);
  expect(await page.evaluate(key => localStorage.getItem(key), receiptKey)).toBe(savedReceipt);
  await page.goBack();
  await expect(link).toBeVisible();
}
