/**
 * Shell acceptance check: `node apps/web/src/app/acceptance.check.ts [screenshot dir]`
 *
 * 1. Writes a feature folder `src/features/shell-check/route.tsx` (no shell file is edited), builds,
 *    and removes the folder again whatever happens.
 * 2. Serves the build with `vite preview` and loads it in Chromium at 1280 px and at 390 px.
 * 3. Checks the new feature appears in navigation at both widths, that an unknown path shows
 *    "Page not found", and that nothing scrolls sideways at 390 px.
 * 4. Registers a wallet through the wallet standard in the page (as a desktop wallet extension
 *    does), connects it from the identity dialog, and checks the connected key; then disconnects
 *    and watches an address.
 * 5. Pushed screens: at 390 px the feature's detail route asks for the pushed mode, the back bar
 *    replaces the app bar and the tab bar hides, and back returns to the list in one history step;
 *    at 1280 px nothing changes. A screen opens the identity sheet with useOpenIdentity().
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { tokens } from "@opensquadron/ui-tokens";
import type { Page } from "@playwright/test";
import { decodeBase58, shortAddress } from "./address.ts";

const WEB = fileURLToPath(new URL("../../", import.meta.url));
const HEADERS_FILE = fileURLToPath(new URL("../../public/_headers", import.meta.url));
const FEATURE_DIR = fileURLToPath(new URL("../features/shell-check/", import.meta.url));
const VITE = fileURLToPath(new URL("../../../../node_modules/vite/bin/vite.js", import.meta.url));
const PORT = 4319;
const WALLET_KEY = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";
const WATCH_KEY = "11111111111111111111111111111111";
const shots = process.argv[2];

const ROUTE = `import { Link, useOpenIdentity, usePushedScreen } from "../../app/index.ts";
function Detail() {
  const shown = usePushedScreen({ title: "#7", mono: true, back: "/shell-check", backLabel: "Shell check" });
  const openIdentity = useOpenIdentity();
  return (
    <div>
      <h1 className="text-xl font-semibold">Shell check detail</h1>
      <p data-testid="pushed-mode">{shown ? "pushed" : "columns"}</p>
      <button type="button" onClick={openIdentity}>Open identity</button>
    </div>
  );
}
export const path = "/shell-check";
export const title = "Shell check";
export const nav = { order: 1 };
export const element = <div><h1 className="text-xl font-semibold">Shell check</h1><Link to="/shell-check/detail">Open detail</Link></div>;
export const routes = [{ path: "/shell-check/detail", title: "Shell check detail", element: <Detail /> }];
`;

function run(args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [VITE, ...args], { cwd: WEB, env: { ...process.env, ...env }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`vite ${args[0]} exited ${code}: ${err.slice(-2000)}`))));
  });
}

async function serve(outDir: string): Promise<() => void> {
  const p = spawn(process.execPath, [VITE, "preview", "--outDir", outDir, "--port", String(PORT), "--strictPort"], { cwd: WEB, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/`);
      if (r.ok) return () => p.kill();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  p.kill();
  throw new Error("vite preview did not start");
}

/** Runs in the page before any app code: a minimal wallet-standard wallet, as an extension injects it. */
function injectWallet(keyBytes: number[]): void {
  const address = (window as unknown as { __walletKey: string }).__walletKey;
  const publicKey = new Uint8Array(keyBytes);
  const chains = ["solana:mainnet", "solana:devnet"] as const;
  const listeners: Record<string, ((...a: unknown[]) => void)[]> = { change: [] };
  let accounts: unknown[] = [];
  const account = { address, publicKey, chains, features: ["solana:signTransaction"], label: "Check" };
  const icon = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#888"/></svg>');
  const wallet = {
    version: "1.0.0",
    name: "Check Wallet",
    icon,
    chains,
    get accounts() {
      return accounts;
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          accounts = [account];
          for (const l of listeners.change ?? []) l({ accounts });
          return { accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          accounts = [];
          for (const l of listeners.change ?? []) l({ accounts });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (event: string, listener: (...a: unknown[]) => void) => {
          (listeners[event] ??= []).push(listener);
          return () => {
            listeners[event] = (listeners[event] ?? []).filter((l) => l !== listener);
          };
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async () => {
          throw new Error("not used by this check");
        },
      },
    },
  };
  const callback = ({ register }: { register: (w: unknown) => void }) => register(wallet);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
  window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
}

/** The headers the static host sends on every path (the `/*` block of public/_headers). */
function siteHeaders(): Record<string, string> {
  const out: Record<string, string> = {};
  let inAll = false;
  for (const line of readFileSync(HEADERS_FILE, "utf8").split("\n")) {
    if (!line.startsWith(" ") && line.trim() !== "") inAll = line.trim() === "/*";
    else if (inAll && line.includes(":")) {
      const i = line.indexOf(":");
      out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  return out;
}

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAIL: ${what}`);
  console.log(`ok - ${what}`);
}

async function noSideScroll(page: Page): Promise<boolean> {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
}

async function main(): Promise<void> {
  const outDir = mkdtempSync(join(tmpdir(), "opensquadron-shell-"));
  try {
    mkdirSync(FEATURE_DIR, { recursive: true });
    writeFileSync(join(FEATURE_DIR, "route.tsx"), ROUTE);
    await run(["build", "--outDir", outDir, "--emptyOutDir", "--logLevel", "error"]);
  } finally {
    rmSync(FEATURE_DIR, { recursive: true, force: true });
  }

  const stop = await serve(outDir);
  const browser = await chromium.launch();
  try {
    const base = `http://localhost:${PORT}`;
    const keyBytes = [...(decodeBase58(WALLET_KEY) as Uint8Array)];

    // Desktop
    const headers = siteHeaders();
    check(typeof headers["content-security-policy"] === "string", "public/_headers sets a content security policy");
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    // Serve every page with the host's headers, so the policy is exercised against the real build.
    await context.route(`${base}/**`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, headers: { ...response.headers(), ...headers } });
    });
    const desktop = await context.newPage();
    const errors: string[] = [];
    desktop.on("pageerror", (e) => errors.push(e.message));
    desktop.on("console", (m) => {
      if (m.type() === "error" && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text());
    });
    await desktop.addInitScript(`window.__walletKey = ${JSON.stringify(WALLET_KEY)};`);
    await desktop.addInitScript(injectWallet, keyBytes);
    const res = await desktop.goto(`${base}/`);
    check(res?.ok() === true, "the build loads");
    // "/" belongs to the landing screen now that it is merged; the check feature opens by its path.
    await desktop.goto(`${base}/shell-check`);
    // The first frame waits for the two font faces (fonts.ts), so wait for the frame, not the load event.
    await desktop.locator("aside nav a").first().waitFor();
    const sideLink = desktop.locator("aside nav a", { hasText: "Shell check" });
    check((await sideLink.count()) === 1 && (await sideLink.isVisible()), "the new feature folder appears in the desktop navigation");
    check((await sideLink.getAttribute("aria-current")) === "page", "its entry is marked as the current page");
    check((await desktop.title()) === "Shell check, OpenSquadron", "the tab title comes from the route");
    if (shots) await desktop.screenshot({ path: join(shots, "shell-1280.png") });

    await desktop.getByTestId("identity-button").click();
    const row = desktop.getByRole("button", { name: "Check Wallet" });
    await row.waitFor();
    check(true, "the wallet-standard wallet is listed");
    await desktop.waitForTimeout(400);
    if (shots) await desktop.screenshot({ path: join(shots, "connect-1280.png") });
    await row.click();
    await desktop.getByTestId("identity-button").filter({ hasText: shortAddress(WALLET_KEY) }).waitFor({ timeout: 5000 });
    check(true, `the desktop wallet connects and the header shows ${shortAddress(WALLET_KEY)}`);
    await desktop.reload();
    await desktop.getByTestId("identity-button").filter({ hasText: shortAddress(WALLET_KEY) }).waitFor({ timeout: 5000 });
    check(true, "the wallet reconnects after a reload");

    await desktop.getByTestId("identity-button").click();
    check((await desktop.getByTestId("identity-key").textContent()) === WALLET_KEY, "the dialog shows the full connected key");
    await desktop.getByRole("button", { name: "Disconnect" }).click();
    await desktop.getByTestId("identity-button").filter({ hasText: "Connect" }).waitFor();
    check(true, "disconnect returns to Connect");

    await desktop.getByTestId("identity-button").click();
    await desktop.getByLabel("Watch an address").fill("not-an-address");
    await desktop.getByRole("button", { name: "Watch", exact: true }).click();
    check(await desktop.getByText("That is not a Solana address.").isVisible(), "a bad address is refused next to the field");
    await desktop.getByLabel("Watch an address").fill(WATCH_KEY);
    await desktop.getByRole("button", { name: "Watch", exact: true }).click();
    await desktop.getByTestId("identity-button").filter({ hasText: "Watch only" }).waitFor();
    check(true, "watch-only mode by address");

    await desktop.goto(`${base}/shell-check/detail`);
    check((await desktop.getByTestId("pushed-mode").textContent()) === "columns", "at 1280 px a pushed screen keeps the desktop frame");
    check((await desktop.getByTestId("back-title").count()) === 0, "at 1280 px there is no back bar");
    await desktop.getByRole("button", { name: "Open identity" }).click();
    await desktop.getByRole("dialog").waitFor();
    check(true, "a screen opens the identity sheet with useOpenIdentity()");
    await desktop.keyboard.press("Escape");

    await desktop.goto(`${base}/no/such/page`);
    await desktop.getByRole("heading", { name: "Page not found" }).waitFor({ timeout: 10_000 }).catch(() => undefined);
    check(await desktop.getByRole("heading", { name: "Page not found" }).isVisible(), "an unknown path shows Page not found");
    check(errors.length === 0, `no page errors and no policy refusals (${errors.join("; ")})`);
    await context.close();

    // 390 px
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await phone.goto(`${base}/shell-check`);
    const tabLink = phone.locator("nav a", { hasText: "Shell check" }).last();
    await tabLink.waitFor();
    check(await tabLink.isVisible(), "the new feature appears in the 390 px tab bar");
    check(!(await phone.locator("aside").isVisible()), "the desktop column is hidden at 390 px");
    const box = await tabLink.boundingBox();
    check(box !== null && box.height >= 44, `the tab is at least 44 px tall (${box?.height})`);
    const idBox = await phone.getByTestId("identity-button").boundingBox();
    check(idBox !== null && idBox.height >= 44, `the identity button is at least 44 px tall (${idBox?.height})`);
    check(await noSideScroll(phone), "nothing scrolls sideways at 390 px");
    if (shots) await phone.screenshot({ path: join(shots, "shell-390.png") });
    await phone.getByTestId("identity-button").click();
    await phone.getByRole("dialog").waitFor();
    await phone.waitForTimeout(400);
    if (shots) await phone.screenshot({ path: join(shots, "connect-390.png") });
    await phone.keyboard.press("Escape");

    // Record the view-transition kinds the shell sets on <html> (pushed.tsx).
    await phone.evaluate(() => {
      const seen: string[] = ((window as unknown as { __osNav: string[] }).__osNav = []);
      new MutationObserver(() => {
        const kind = document.documentElement.dataset.osNav;
        if (kind) seen.push(kind);
      }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-os-nav"] });
    });
    const navKinds = () => phone.evaluate(() => (window as unknown as { __osNav: string[] }).__osNav.join(" "));
    await phone.getByRole("link", { name: "Open detail" }).click();
    await phone.waitForURL(`${base}/shell-check/detail`);
    await phone.getByTestId("back-title").waitFor();
    check((await phone.getByTestId("pushed-mode").textContent()) === "pushed", "at 390 px the detail is a pushed screen");
    check((await navKinds()) === "push", `opening the detail runs the push transition (${await navKinds()})`);
    check((await phone.getByTestId("back-title").textContent()) === "#7", "the back bar shows the detail's title");
    check((await phone.getByTestId("identity-button").count()) === 0, "the back bar replaces the app bar");
    check(!(await phone.locator("nav[aria-label=Main]").last().isVisible()), "the tab bar hides on a pushed screen");
    const back = phone.getByRole("button", { name: "Back to Shell check" });
    const backBox = await back.boundingBox();
    check(backBox !== null && backBox.height >= 44 && backBox.width >= 44, `the back button is at least 44 px (${backBox?.width} x ${backBox?.height})`);
    const barBox = await phone.locator("header").boundingBox();
    check(barBox !== null && Math.abs(barBox.height - tokens.layout.appBar) <= 1, `the back bar is ${tokens.layout.appBar} px tall (${barBox?.height})`);
    await phone.waitForTimeout(500);
    if (shots) await phone.screenshot({ path: join(shots, "pushed-390.png") });
    await back.click();
    await phone.waitForURL(`${base}/shell-check`);
    await phone.getByTestId("identity-button").waitFor();
    check(await tabLink.isVisible(), "back shows the app bar and the tab bar again");
    check((await navKinds()) === "push pop", `back runs the pop transition (${await navKinds()})`);
    await phone.goForward();
    check(phone.url() === `${base}/shell-check/detail`, "back took one history step, so forward returns to the detail");
    await phone.close();
  } finally {
    await browser.close();
    stop();
    rmSync(outDir, { recursive: true, force: true });
  }
  console.log("PASS");
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
