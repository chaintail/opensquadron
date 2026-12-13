/** Offline browser input only. The fixture refuses all wallet requests and we never start a hold. */
import { expect, test, type Page } from "@playwright/test";
import { draftPath } from "@opensquadron/contracts/agentic";
import { associatedTokenAddress } from "@opensquadron/solana";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { scopedKey } from "../../addressbook/book.ts";
import type { Bank } from "../dev/bank.ts";
import { ACCOUNT_CREATE_KEY, MULTISIG, READ_AT, RECIPIENT, TREASURER } from "./constants.ts";
import { walletInit, type WalletControl } from "./fakeWallet.ts";

const path = "/src/features/send/check/harness.html";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const owner = vaultPda(multisigPda(ACCOUNT_CREATE_KEY), 0);
const source = associatedTokenAddress(owner, mint);
const sol = "vault=0&mint=SOL";
const pinned = `vault=0&mint=${mint}&source=${source}&network=mainnet-beta`;
const base = "solana:" + RECIPIENT;
const request = base + "?spl-token=" + mint + "&amount=1.000001";
const oldAddress = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const memo = "My proposal memo";
const now = READ_AT + 4_000;

type DeviceWindow = {
  __sendWallet?: WalletControl;
  __opensquadronBanks?: Map<string, Bank>;
  reads: ((text: string) => void)[];
  detections: ((texts: string[]) => void)[];
  started: number;
  stopped: number;
  unavailable: boolean;
};

function devices() {
  const w = window as unknown as DeviceWindow;
  w.reads = [];
  w.detections = [];
  w.started = 0;
  w.stopped = 0;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    readText: () => new Promise<string>(resolve => w.reads.push(resolve)),
  } });
  Object.defineProperty(navigator, "mediaDevices", { value: {
    getUserMedia: async () => {
      if (w.unavailable) throw new Error("No camera");
      w.started++;
      const stream = new MediaStream();
      Object.defineProperty(stream, "getTracks", { value: () => [{ stop: () => { w.stopped++; } }] });
      return stream;
    },
  } });
  HTMLMediaElement.prototype.play = async () => {};
  Object.defineProperty(window, "BarcodeDetector", { value: class {
    detect = () => new Promise(resolve => w.detections.push(values => resolve(values.map(rawValue => ({ rawValue })))));
  } });
}

test.beforeEach(async ({ page }) => {
  await page.route(url => !["localhost", "127.0.0.1"].includes(url.hostname), route => route.abort());
  await page.addInitScript(devices);
  await page.clock.setFixedTime(now);
});
test.afterEach(async ({ page }) => {
  const status = await page.evaluate(() => {
    const w = window as unknown as DeviceWindow;
    return [w.__sendWallet?.calls ?? 0, [...(w.__opensquadronBanks?.values() ?? [])].flatMap(bank => bank.sent).length];
  });
  expect(status).toEqual([0, 0]);
});

async function open(page: Page, query = pinned, member = false) {
  if (member) await page.addInitScript(walletInit, { address: TREASURER, refuse: true });
  await page.goto(`${path}?case=account-split&${query}`);
  await expect(page.getByTestId("s07-recipient")).toBeEditable();
  if (member) {
    await page.locator("header").getByRole("button", { name: /connect(?!ion)/i }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: /Solflare/ }).click();
    await page.getByRole("dialog").getByText("Connected").waitFor();
    await page.keyboard.press("Escape");
    await expect(page.locator("dialog[open]")).toHaveCount(0);
  }
}

async function paste(page: Page, text: string, suffix = "") {
  const field = page.getByTestId("s07-recipient" + suffix);
  await field.focus();
  const consumed = await field.evaluate((el, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    return !el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
  expect(consumed).toBe(true);
}

async function deliver(page: Page, text: string) {
  await page.evaluate(text => (window as unknown as DeviceWindow).reads.shift()!(text), text);
}
async function detect(page: Page, ...texts: string[]) {
  await page.waitForFunction(() => (window as unknown as DeviceWindow).detections.length > 0);
  await page.evaluate(texts => (window as unknown as DeviceWindow).detections.shift()!(texts), texts);
}
async function network(page: Page) {
  await page.evaluate(() => {
    const key = "opensquadron.settings.v1";
    localStorage.setItem(key, JSON.stringify({ version: 1, network: "devnet" }));
    window.dispatchEvent(new StorageEvent("storage", { key }));
  });
}
async function readable(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Solana Pay request" });
  await expect(dialog).toHaveAttribute("data-settled", "true");
  const clipped = await dialog.evaluate(async root => {
    await document.fonts.ready;
    return [root, ...root.querySelectorAll<HTMLElement>(".s07-request, dd, p, bdi, strong, button")].filter(el =>
      el.scrollWidth > el.clientWidth + 1 || (el.matches("dd,p,bdi,strong,button") && el.scrollHeight > el.clientHeight + 1)
    ).map(el => el.tagName);
  });
  expect(clipped).toEqual([]);
  await expect(page.getByTestId("s07-request-copy")).toBeEnabled();
}

test("a damaged receipt opens only the same squadron’s proposals without disturbing the Send draft", async ({ page, context }) => {
  const squad = multisigPda(ACCOUNT_CREATE_KEY);
  const key = "opensquadron.send.pending.v1:Mainnet:" + squad;
  const other = "opensquadron.send.pending.v1:Devnet:" + squad;
  const damaged = JSON.stringify({ index: "7", signature: "private-placeholder" });
  const preserved = JSON.stringify({ index: "3", signature: "1".repeat(63) + "4", lastValidBlockHeight: 900 });
  await open(page, pinned, true);
  await page.getByTestId("s07-recipient").fill(RECIPIENT);
  await page.getByTestId("s07-amount").fill("2");
  await page.getByTestId("s07-memo").fill(memo);
  await page.evaluate(({ key, other, damaged, preserved }) => {
    localStorage.setItem(key, damaged);
    localStorage.setItem(other, preserved);
    sessionStorage.setItem(key, preserved);
    window.dispatchEvent(new StorageEvent("storage", { key }));
  }, { key, other, damaged, preserved });
  const group = page.getByTestId("s07-recovery-error");
  await expect(group).toContainText("unreadable");
  await expect(group).not.toContainText(/private-placeholder|clear|reset|erase/i);
  const link = group.getByRole("link", { name: "Open proposals in a new tab" });
  const path = "/s/" + squad + "/proposals?tab=active";
  await expect(link).toHaveAttribute("href", path);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  const url = new URL(path, page.url()).href;
  await context.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Proposal list</title>" }));
  const opened = page.waitForEvent("popup");
  await link.focus();
  await page.keyboard.press("Enter");
  const tab = await opened;
  await expect(tab).toHaveURL(url);
  expect(await tab.evaluate(key => [window.opener, document.referrer, sessionStorage.getItem(key)], key)).toEqual([null, "", null]);
  await tab.close();
  await group.getByRole("button", { name: "Read receipt again" }).click();
  await expect(group).toBeVisible();
  await expect(page.getByTestId("s07-create")).toBeDisabled();
  await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
  await expect(page.getByTestId("s07-amount")).toHaveValue("2");
  await expect(page.getByTestId("s07-memo")).toHaveValue(memo);
  expect(await page.evaluate(({ key, other }) => [
    localStorage.getItem(key), localStorage.getItem(other), sessionStorage.getItem(key),
  ], { key, other })).toEqual([damaged, preserved, preserved]);
});

test.describe("Static Solana Pay", () => {
  test("review the exact untrusted terms, cancel, then explicitly replace only one payment and use ordinary review", async ({ page }) => {
    const key = scopedKey("mainnet-beta", { mode: "wallet", key: TREASURER });
    await page.addInitScript(({ key, address }) => localStorage.setItem(key, JSON.stringify([{ label: "Local contact", address }])),
      { key, address: RECIPIENT });
    await open(page, pinned, true);
    const url = page.url();
    const label = "<img src=https://invalid.test/photo>";
    const text = "طلب " + "A".repeat(170) + " https://invalid.test/note";
    const input = `solana:${RECIPIENT}?message=${encodeURIComponent(text)}&amount=1.000001&label=${encodeURIComponent(label)}&spl-token=${mint}`;
    const recipient = page.getByTestId("s07-recipient");
    const amount = page.getByTestId("s07-amount");
    const proposalMemo = page.getByTestId("s07-memo");
    await recipient.fill(oldAddress);
    await amount.fill("2");
    await proposalMemo.fill(memo);
    await page.getByTestId("s07-paste").click();
    await deliver(page, input);
    const panel = page.getByTestId("s07-request");
    await expect(panel).toContainText("Unverified");
    await expect(panel).toContainText("proposal memo will stay");
    await expect(panel).toContainText("doesn’t pay the recipient");
    await expect(panel.getByTestId("s07-request-note").locator("bdi")).toHaveText([label, text]);
    await expect(panel.locator("img, a")).toHaveCount(0);
    await expect(panel.getByTestId("s07-request-mint")).toHaveText(mint);
    await expect(panel.getByTestId("s07-request-source")).toHaveText(source);
    await expect(panel.getByTestId("s07-request-owner")).toHaveText(RECIPIENT);
    await expect(panel.getByTestId("s07-request-amount")).toHaveText("1.000001 USDC");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await readable(page);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(recipient).toHaveValue(oldAddress);
    await expect(amount).toHaveValue("2");
    await expect(proposalMemo).toHaveValue(memo);
    await paste(page, input);
    await page.getByRole("button", { name: "Replace in draft" }).press("Enter");
    await expect(recipient).toBeFocused();
    await expect(recipient).toHaveValue(RECIPIENT);
    await expect(amount).toHaveValue("1.000001");
    await expect(proposalMemo).toHaveValue(memo);
    await expect(page.getByTestId("s07-label")).toHaveText("Local contact");
    await expect(page.getByTestId("s07-payment-origin")).toContainText("Copied");
    await expect(page.getByTestId("s07-sign")).toHaveCount(0);
    await expect(page.getByTestId("s07-recipient-2")).toHaveCount(0);
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]))).not.toMatch(/invalid\.test|solana:/);
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-hold")).toBeEnabled();
    await expect(page.getByTestId("s07-review-source")).toHaveText(source);
    await expect(page.getByTestId("s07-review-recipient")).toContainText(RECIPIENT);
    await expect(page.getByTestId("s07-sign")).toContainText("1.000001 USDC");
    await expect(page.getByTestId("s07-sign")).toContainText(memo);
    await expect(page.getByTestId("s07-sign")).not.toContainText("invalid.test");
    await page.keyboard.press("Escape");
    await amount.fill("3.5");
    await expect(page.getByTestId("s07-payment-origin")).toContainText("Edited");
  });

  test("a scanner request without an amount explicitly clears a previous amount and lets the reader choose", async ({ page }) => {
    await open(page);
    await page.getByTestId("s07-amount").fill("3");
    await page.getByTestId("s07-scan").click();
    await detect(page, request, oldAddress);
    await expect(page.getByTestId("s07-scanner")).toContainText("one Solana QR");
    await detect(page, base + "?spl-token=" + mint);
    await expect(page.getByTestId("s07-request-amount")).toHaveText("Choose an amount in USDC");
    await expect(page.getByTestId("s07-request")).toContainText("clears the amount");
    await expect(page.getByTestId("s07-amount")).toHaveValue("3");
    await readable(page);
    await page.getByTestId("s07-request-copy").click();
    await expect(page.getByTestId("s07-amount")).toBeFocused();
    await expect(page.getByTestId("s07-amount")).toHaveValue("");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-stop")).toContainText("Connect");
    await expect(page.getByTestId("s07-create")).toHaveCount(0);
    expect(await page.evaluate(() => {
      const { started, stopped } = window as unknown as DeviceWindow;
      return { started, stopped };
    })).toEqual({ started: 1, stopped: 1 });
  });

  test("SOL through the camera keeps a lamport, and plain addresses still fill either row directly", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("opensquadron.settings.v1", JSON.stringify({ version: 1, theme: "night" })));
    await open(page, sol);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "night");
    await page.getByTestId("s07-scan").click();
    await detect(page, "SOLANA:" + RECIPIENT + "?amount=0.000000001");
    await expect(page.getByTestId("s07-request-amount")).toHaveText("0.000000001 SOL");
    await expect(page.getByTestId("s07-request-mint")).toHaveCount(0);
    await readable(page);
    await page.getByTestId("s07-request-copy").click();
    await expect(page.getByTestId("s07-amount")).toHaveValue("0.000000001");
    await page.getByTestId("s07-add").click();
    await page.getByTestId("s07-paste-2").click();
    await deliver(page, oldAddress);
    await expect(page.getByTestId("s07-recipient-2")).toHaveValue(oldAddress);
    await page.getByTestId("s07-scan").click();
    await detect(page, "solana:" + TREASURER);
    await expect(page.getByTestId("s07-recipient")).toHaveValue(TREASURER);
    await expect(page.getByTestId("s07-amount")).toHaveValue("0.000000001");
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
  });

  test("wrong asset, excess precision, unsupported terms, remote requests and unknown mints preserve the draft", async ({ page }) => {
    await open(page);
    await page.getByTestId("s07-recipient").fill(oldAddress);
    await page.getByTestId("s07-amount").fill("2");
    for (const [uri, reason] of [
      [base + "?amount=1", "Choose SOL"],
      [base + "?spl-token=" + oldAddress, "Unrecognized token"],
      [base + "?amount=4.000001&spl-token=" + mint, "enough spendable USDC"],
      [base + "?amount=0.0000001&spl-token=" + mint, "6 decimal places"],
      [request + "&memo=invoice", "payment memo"],
      [request + "&reference=" + oldAddress, "reference"],
      [request + "&network=mainnet-beta", "unsupported field"],
      [request + "&amount=2", "repeats"],
      ["solana:https%3A%2F%2Finvalid.test%2Fbuild", "asks a website"],
    ] as const) {
      await paste(page, uri);
      await expect(page.getByTestId("s07-capture")).toContainText(reason);
      await expect(page.getByTestId("s07-request")).toHaveCount(0);
      await expect(page.getByTestId("s07-recipient")).toHaveValue(oldAddress);
      await expect(page.getByTestId("s07-amount")).toHaveValue("2");
    }
    await page.getByTestId("s07-capture").getByRole("button", { name: "Dismiss" }).click();
    await page.getByTestId("s07-scan").click();
    await detect(page, request + "&memo=public");
    await expect(page.getByTestId("s07-capture")).toContainText("payment memo");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(oldAddress);
    await expect(page.getByTestId("s07-memo")).toHaveValue("");
  });

  test("a request never joins, redirects or clears a manual payment list", async ({ page }) => {
    await open(page, pinned, true);
    await page.getByTestId("s07-recipient").fill(oldAddress);
    await page.getByTestId("s07-amount").fill("1");
    await page.getByTestId("s07-add").click();
    await page.getByTestId("s07-recipient-2").fill(RECIPIENT);
    await page.getByTestId("s07-amount-2").fill("2");
    await expect(page.getByTestId("s07-create")).toBeEnabled();
    await paste(page, request, "-2");
    await expect(page.getByTestId("s07-capture-2")).toContainText("single recipient");
    await expect(page.getByTestId("s07-create")).toBeDisabled();
    await expect(page.getByTestId("s07-recipient")).toHaveValue(oldAddress);
    await expect(page.getByTestId("s07-amount")).toHaveValue("1");
    await expect(page.getByTestId("s07-recipient-2")).toHaveValue(RECIPIENT);
    await expect(page.getByTestId("s07-amount-2")).toHaveValue("2");
    await page.getByTestId("s07-capture-2").getByRole("button").click();
    await expect(page.getByTestId("s07-create")).toBeEnabled();
  });

  test("the assistant handoff retains its original verified terms", async ({ page }) => {
    const args = { multisig: MULTISIG, vaultIndex: 1, mint, to: oldAddress, amount: "25.000001", memo };
    const link = draftPath(MULTISIG, { tool: "draft_transfer", args });
    await page.goto(path + "?case=draft#" + link.split("#")[1] + "&expiresAt=" + (now + 180_000));
    await page.getByTestId("s07-use-draft").click();
    await paste(page, request);
    await expect(page.getByTestId("s07-capture")).toContainText("Start fresh");
    await expect(page.getByTestId("s07-draft-copied")).toBeVisible();
    await expect(page.getByTestId("s07-recipient")).toHaveValue(oldAddress);
    await expect(page.getByTestId("s07-amount")).toHaveValue(args.amount);
    await expect(page.getByTestId("s07-memo")).toHaveValue(memo);
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
  });

  test("late clipboard data loses to edits, cancellation, a newer paste and a wallet change", async ({ page }) => {
    await open(page, pinned, true);
    const button = page.getByTestId("s07-paste");
    await button.click();
    await page.getByTestId("s07-recipient").fill(oldAddress);
    await deliver(page, request);
    await expect(page.getByTestId("s07-recipient")).toHaveValue(oldAddress);
    await button.click();
    await page.getByTestId("s07-amount").fill("1.9");
    await deliver(page, request);
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
    await button.click();
    await page.getByTestId("s07-capture").getByRole("button", { name: "Cancel" }).click();
    await deliver(page, RECIPIENT);
    await expect(page.getByTestId("s07-recipient")).toHaveValue(oldAddress);
    await button.click();
    await button.click();
    await deliver(page, request);
    await deliver(page, TREASURER);
    await expect(page.getByTestId("s07-recipient")).toHaveValue(TREASURER);
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
    await button.click();
    await page.evaluate(() => (window as unknown as DeviceWindow).__sendWallet!.disconnect());
    await expect(page.getByTestId("s07-stop")).toBeVisible();
    await deliver(page, request);
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
    await expect(page.getByTestId("s07-amount")).toHaveValue("1.9");
    await expect(page.getByTestId("s07-recipient")).toHaveValue(TREASURER);
  });

  test("dismissed scans do not revive, denied devices offer a fallback and a late scan cannot cross networks", async ({ page }) => {
    await open(page, sol);
    await page.getByTestId("s07-scan").click();
    await page.waitForFunction(() => (window as unknown as DeviceWindow).detections.length === 1);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("s07-scanner")).toHaveCount(0);
    await detect(page, RECIPIENT);
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await page.evaluate(() => {
      (window as unknown as DeviceWindow).unavailable = true;
      Object.defineProperty(navigator, "clipboard", { value: undefined });
    });
    await page.getByTestId("s07-scan").click();
    await expect(page.getByTestId("s07-scanner")).toContainText("Camera unavailable");
    await page.keyboard.press("Escape");
    await page.getByTestId("s07-paste").click();
    await expect(page.getByTestId("s07-capture")).toContainText("Clipboard unavailable");
    await page.evaluate(() => { (window as unknown as DeviceWindow).unavailable = false; });
    await page.getByTestId("s07-scan").click();
    await page.waitForFunction(() => (window as unknown as DeviceWindow).detections.length === 1);
    await network(page);
    await expect(page.getByTestId("s07-vault")).toContainText("Devnet");
    await detect(page, base + "?amount=0.1");
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
    await paste(page, base + "?amount=0.1");
    await expect(page.getByTestId("s07-capture")).toContainText("Mainnet");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
  });

  test("an open confirmation cannot outlive its wallet or a pinned network", async ({ page }) => {
    await open(page, pinned, true);
    await paste(page, request);
    await expect(page.getByTestId("s07-request-copy")).toBeVisible();
    await page.evaluate(() => (window as unknown as DeviceWindow).__sendWallet!.disconnect());
    await expect(page.getByTestId("s07-request-copy")).toHaveCount(0);
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await paste(page, request);
    await expect(page.getByTestId("s07-request-copy")).toBeVisible();
    await network(page);
    await expect(page.getByTestId("s07-invalid-selection")).toContainText("another network");
    await expect(page.getByTestId("s07-request-copy")).toHaveCount(0);
  });

  test("a frozen source or an out-of-band change of vault cannot turn into a SOL draft", async ({ page }) => {
    await page.goto(path + "?case=account-frozen&" + sol);
    await paste(page, request);
    await expect(page.getByTestId("s07-capture")).toContainText("associated account is frozen");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await paste(page, base + "?amount=0.1");
    await expect(page.getByTestId("s07-request-copy")).toBeVisible();
    await page.evaluate(() => history.replaceState(null, "", "?vault=1&mint=SOL"));
    await page.getByTestId("s07-request-copy").click();
    await expect(page.getByTestId("s07-capture")).toContainText("screen changed");
    await paste(page, base + "?amount=0.2");
    await expect(page.getByTestId("s07-request")).toHaveCount(0);
    await expect(page.getByTestId("s07-capture")).toContainText("screen changed");
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await expect(page.getByTestId("s07-amount")).toHaveValue("");
  });

  test("a fresh review catches an associated balance change after an explicit import", async ({ page }) => {
    await open(page, pinned, true);
    await paste(page, request);
    await page.getByTestId("s07-request-cancel").click();
    await expect(page.getByTestId("s07-recipient")).toHaveValue("");
    await paste(page, request);
    await page.getByTestId("s07-request-copy").click();
    await expect(page.getByTestId("s07-create")).toBeEnabled();
    await page.evaluate(address => {
      const [bank] = (window as unknown as DeviceWindow).__opensquadronBanks!.values();
      const bytes = bank!.read(address)!.data;
      bytes[64] = bytes[64]! ^ 1;
    }, source);
    await page.getByTestId("s07-create").click();
    await expect(page.getByTestId("s07-sign-stopped")).toContainText("balance differs");
    await expect(page.getByTestId("s07-hold")).toHaveCount(0);
  });
});
