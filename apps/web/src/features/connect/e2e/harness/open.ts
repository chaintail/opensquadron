/** Helpers every screen spec shares: open a page on a scenario, wallet and network answers; save a capture. */
import type { Page, Request, Response } from "@playwright/test";
import { walletScript } from "./wallet.ts";
import type { Scenario } from "./scenarios.ts";

export const SHOTS = process.env.SHOTS_DIR ?? "";

export interface OpenOptions {
  scenario?: Partial<Scenario>;
  wallets?: readonly string[];
  /** A curve-valid public key for screens that validate wallet identities. */
  walletPublicKey?: readonly number[];
  /** Values to put in localStorage before the page loads. */
  storage?: Record<string, string>;
  /** Answers for the two endpoints the Settings test asks, by host. */
  rpc?: Record<string, { slot: number; data?: string; fail?: boolean; delayMs?: number }>;
  camera?: boolean;
  /** Install a fake clock before the page loads; the page's timers wait for the spec to advance it. */
  clock?: boolean;
}

const MODULE = (scenario: Scenario) => `
import { createScenarioProvider } from "/src/features/connect/e2e/harness/scenarios.ts";
export function createDevProvider() { return createScenarioProvider(${JSON.stringify(scenario)}); }
`;

export async function open(page: Page, path: string, options: OpenOptions = {}): Promise<void> {
  await page.route(/^https?:\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/, (route) => route.abort());
  const scenario: Scenario = { list: "two", ...options.scenario };
  await page.route(/\/src\/app\/devProvider\.ts(\?.*)?$/, (route) => route.fulfill({ contentType: "text/javascript", body: MODULE(scenario) }));
  await page.addInitScript(walletScript(options.wallets ?? [], options.walletPublicKey));
  if (options.storage) {
    await page.addInitScript((entries) => {
      if (sessionStorage.getItem("__seeded")) return;
      sessionStorage.setItem("__seeded", "1");
      for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v);
    }, options.storage);
  }
  if (options.camera) {
    await page.addInitScript(() => {
      // A camera and a QR detector for the scan view: the detector "reads" the text in window.__qr.
      const canvas = document.createElement("canvas");
      canvas.width = 64;
      canvas.height = 64;
      const paint = canvas.getContext("2d");
      let n = 0;
      setInterval(() => paint?.fillRect(n++ % 60, 0, 4, 64), 100);
      navigator.mediaDevices.getUserMedia = async () => canvas.captureStream(5);
      (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = class {
        async detect() {
          const text = (window as unknown as { __qr?: string }).__qr;
          return text ? [{ rawValue: text }] : [];
        }
      };
    });
  }
  const rpc = options.rpc ?? {};
  await page.route(/^https:\/\//, async (route) => {
    const request = route.request();
    if (request.method() !== "POST") return route.fallback();
    const url = new URL(request.url());
    const answer = rpc[url.host];
    if (!answer) return route.fallback();
    if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
    if (answer.fail) return route.abort("failed");
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: answer.slot }, value: [{ data: [answer.data ?? "AQ==", "base64"], lamports: 1 }] } }),
    });
  });
  await page.route(/^https:\/\//, (route) => (route.request().method() === "OPTIONS" ? route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" } }) : route.fallback()));
  if (options.clock) {
    await page.clock.install({ time: new Date("2026-12-03T14:00:00Z") });
    await page.clock.pauseAt(new Date("2026-12-03T14:00:01Z"));
  }
  // Report a failed fixture module directly instead of timing out on a missing screen.
  const problems: string[] = [];
  const modulePath = (request: Request) => {
    const url = new URL(request.url());
    return url.hostname === "localhost" && request.resourceType() === "script" ? url.pathname : null;
  };
  const failed = (request: Request) => {
    const name = modulePath(request);
    if (name) problems.push(`${name} ${request.failure()?.errorText}`);
  };
  const response = (result: Response) => {
    const name = modulePath(result.request());
    if (name && result.status() >= 400) problems.push(`${name} HTTP ${result.status()}`);
  };
  const pageError = (error: Error) => problems.push(`${error.name} ${error.message.split("?")[0]?.slice(0, 180)}`);
  page.on("pageerror", pageError).on("requestfailed", failed).on("response", response);
  try {
    await page.goto(path);
    await page.locator("main").waitFor({ timeout: 20_000 });
  } catch (error) {
    if (problems.length) throw new Error(`Fixture startup failed. ${problems.slice(0, 4).join(" | ")}`, { cause: error });
    throw error;
  } finally {
    page.off("pageerror", pageError).off("requestfailed", failed).off("response", response);
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  if (!options.clock) await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

/** Changes page without a reload, as a link does. */
export async function go(page: Page, path: string): Promise<void> {
  await page.evaluate((to) => {
    history.pushState(null, "", to);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

/** Connects the test wallet from the connect screen and waits for the connected panel. */
export async function connectWallet(page: Page, name = "Phantom"): Promise<void> {
  await go(page, "/connect");
  await page.getByTestId(`s01-wallet-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`).click();
  await page.getByRole("heading", { name: "Connected" }).waitFor();
}

/** Interactive elements under `scope` whose hit area is under 44 px, as "tag text (w x h)". */
export async function smallTargets(page: Page, scope = "main"): Promise<string[]> {
  return page.evaluate((sel) => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(`${sel} :is(button, a[href], [role=switch], input)`)) {
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      let w = box.width;
      let h = box.height;
      const after = getComputedStyle(el, "::after");
      const before = getComputedStyle(el, "::before");
      for (const pseudo of [after, before]) {
        if (pseudo.position === "absolute" && pseudo.content !== "none") {
          const pw = parseFloat(pseudo.width);
          const ph = parseFloat(pseudo.height);
          if (Number.isFinite(pw)) w = Math.max(w, pw);
          if (Number.isFinite(ph)) h = Math.max(h, ph);
        }
      }
      if (Math.round(w) < 44 || Math.round(h) < 44) out.push(`${el.tagName.toLowerCase()} "${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 24)}" (${Math.round(w)} x ${Math.round(h)})`);
    }
    return out;
  }, scope);
}

/** How many lines of text an element holds. */
export async function lines(page: Page, selector: string): Promise<number> {
  return page.locator(selector).first().evaluate((el) => {
    const style = getComputedStyle(el);
    const lh = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.3;
    return Math.round(el.getBoundingClientRect().height / lh);
  });
}

/** Saves a capture when SHOTS_DIR is set. The name follows the spec's render names. */
export async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${SHOTS.replace(/\/$/, "")}/${name}.png` });
}

/** Position of an element as a fraction of the window height. */
export async function fraction(page: Page, testId: string, part: "top" | "centre" = "top"): Promise<number> {
  const box = await page.getByTestId(testId).first().boundingBox();
  if (!box) throw new Error(`${testId} is not on the page`);
  const height = page.viewportSize()?.height ?? 1;
  return (part === "top" ? box.y : box.y + box.height / 2) / height;
}
