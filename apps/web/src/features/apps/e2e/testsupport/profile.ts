/** The production Apps origin and both providers are served from fixtures.
 * No site, extension, wallet account or live endpoint is accessed. */
import { expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { bootFixturePage, CONTROLLER_KEY, walletSignedCount } from "../../../../../e2e/support/page.ts";
import { installSigningNetwork } from "../../../../../e2e/support/signingNetwork.ts";
import { COMPANION_ID } from "../../companion.ts";

type Event = Record<string, unknown>;
interface LocalProfile {
  lease: number;
  enabled: boolean;
  failResult?: boolean;
  messages: Event[];
  disconnected: number;
  emit: (event: Event) => void;
  expire: () => void;
}
declare global {
  interface Window { __appsProfile: LocalProfile }
}

function localProfile({ id, key }: { id: string; key: string }) {
  Object.assign(window, { __opensquadronLocalChain: { signer: key } });
  const profile: LocalProfile = {
    enabled: true, messages: [], disconnected: 0, lease: 900_000,
    emit() { throw new Error("No review channel"); },
    expire() { throw new Error("No grant"); },
  };
  window.__appsProfile = profile;
  const target = (window as Window & { chrome?: object }).chrome ?? {};
  if (!("chrome" in window)) Object.defineProperty(window, "chrome", { value: target });
  Object.defineProperty(target, "runtime", { value: {
    async sendMessage(extension: string, message: Event) {
      if (extension !== id || JSON.stringify(message) !== '{"kind":"probe"}') throw new Error("Wrong probe");
      return { protocol: profile.enabled ? 1 : 0 };
    },
    connect(extension: string, options: { name: string }) {
      if (extension !== id || options.name !== "opensquadron.apps.v1" || !profile.enabled)
        throw new Error("Unexpected channel");
      const expires = Date.now() + profile.lease;
      let receive: (event: Event) => void;
      let disconnect: () => void;
      let checked: Event = {};
      profile.emit = event => receive({ ...checked, expires, ...event });
      profile.expire = () => disconnect();
      return {
        onMessage: { addListener(fn: typeof receive) { receive = fn; } },
        onDisconnect: { addListener(fn: typeof disconnect) { disconnect = fn; } },
        postMessage(event: Event) {
          if (event.kind === "result" && profile.failResult) throw new Error("Closed site");
          profile.messages.push(event);
          if (event.kind === "open") {
            checked = { origin: event.origin, address: event.address };
            queueMicrotask(() => profile.emit({ kind: "state", stage: "permission" }));
          } else if (event.kind === "result") {
            queueMicrotask(() => profile.emit(event.status === "declined"
              ? { kind: "state", stage: "connected" } : { kind: "closed", reason: "reviewed" }));
          }
        },
        disconnect() { profile.disconnected++; },
      };
    },
  } });
}

export async function loadProfile(page: Page, baseURL: string, path: string, identity: "wallet" | "watch" = "wallet") {
  const test = await bootFixturePage(page, { identity });
  await openProfile(page, baseURL, path, CONTROLLER_KEY);
  return async () => {
    expect(await walletSignedCount(page)).toBe(0);
    expect(page.context().pages()).toHaveLength(1);
    test.assertClean();
  };
}

export async function openProfile(page: Page, baseURL: string, path: string, key: string, swap = false, fundedVault?: string) {
  await page.addInitScript(installSigningNetwork);
  await page.addInitScript(localProfile, { id: COMPANION_ID, key });
  const host = "https://app.opensquadron.com";
  const loopback = new URL(baseURL);
  if (loopback.hostname !== "localhost") throw new Error("Only a loopback fixture can serve Apps");
  await page.routeWebSocket(/.*/, () => {});
  await page.route(host + "/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() !== "GET" || url.origin !== host) return route.abort();
    // The default recording lacks SOL in vault 1. Seed the isolated development
    // bank exactly as the Import harness does, without changing the shared recording.
    if (fundedVault && url.pathname === "/src/app/devProvider.ts" && !url.searchParams.has("base")) {
      return route.fulfill({ contentType: "text/javascript", body: `
        import { createDevProvider as original } from "/src/app/devProvider.ts?base=1";
        export function createDevProvider() {
          const base = original();
          return { async read(name, params, ctx) {
            const rows = await base.read(name, params, ctx);
            if (name !== "useBalances" || params.multisig !== ${JSON.stringify(path.split("/")[2])}) return rows;
            return [...rows, { holder:"vault", vaultIndex:1, owner:${JSON.stringify(fundedVault)},
              asset: { mint:"SOL", decimals:9 }, amount:"7000000000" }];
          }};
        }
      ` });
    }
    const local = new URL(loopback.origin);
    const swapHarness = swap && url.pathname === path;
    local.pathname = swapHarness ? "/src/features/swap/e2e/harness.html" : url.pathname;
    local.search = url.search;
    const reply = await fetch(local, {
      redirect: "error", headers: { accept: request.headers().accept || "*/*" },
    });
    await route.fulfill({
      status: reply.status, contentType: reply.headers.get("content-type") || "text/plain",
      body: swapHarness ? (await reply.text()).replace('src="./harness.tsx"', 'src="/src/features/swap/e2e/harness.tsx"')
        : Buffer.from(await reply.arrayBuffer()),
    });
  });
  await page.goto(host + path + (swap ? "?case=site-shared" : ""));
  await expect(page.getByTestId("apps-vault")).toBeVisible({ timeout: 20_000 });
}

export function log(page: Page) {
  return page.evaluate(() => window.__appsProfile.messages.filter(event => event.kind !== "keep"));
}
export async function emit(page: Page, event: Event) {
  await page.evaluate(e => window.__appsProfile.emit(e), event);
}
export async function deliver(page: Page, transaction: string, id: string) {
  await page.evaluate(({ transaction, id }) => {
    const profile = window.__appsProfile;
    profile.emit({ kind: "state", stage: "review" });
    profile.emit({ kind: "request", receivedAt: Date.now(), transaction, id });
  }, { transaction, id });
}
