/** Only loopback GETs for the app and read-only JSON-RPC to the two sandbox listeners may pass. */
import assert from "node:assert/strict";
import type { BrowserContext, Page } from "@playwright/test";
import { SQUADS } from "@opensquadron/testkit";
import { installFixtureWallet } from "../support/wallet.ts";
import type { BatchLedger } from "./batchLedger.ts";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

type Request = { id: number | string; method: string; params?: unknown[] };
type Wire = { data: [string, string]; owner: string; executable: boolean };
type Reply = { id: Request["id"]; result?: { value: Wire | null | (Wire | null)[] } };

function keys(request: Request): string[] {
  const first = request.params?.[0];
  if (request.method === "getAccountInfo" && typeof first === "string") return [first];
  if (request.method === "getMultipleAccounts" && Array.isArray(first)) return first.map(String);
  return [];
}

export async function observeBatch(context: BrowserContext, app: string, chain: RehearsalChainFixture, ledger: BatchLedger,
  installWallet?: (page: Page) => Promise<void>) {
  const { hostname, origin, protocol } = new URL(app);
  const { endpoints, svm } = chain;
  assert(protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname));
  assert.deepEqual(endpoints.map(e => new URL(e).hostname), ["127.0.0.1", "localhost"]);
  assert(endpoints.every(endpoint => new URL(endpoint).protocol === "http:"));
  const tracked = [ledger.proposal, ledger.parent, ...ledger.items.map(item => item.address)];
  const names = tracked.map(key => key.toBase58());
  const sources = endpoints.map(() => ({ proposal: 0, progress: [] as number[], children: new Set<number>(), missing: 0, reads: 0 }));
  const journal = { sources, refreshes: 0, missing: 0, disagree: false, errors: 0, forbidden: 0, walletAttempts: 0 };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin === origin && req.method() === "GET") return route.continue();
    const source = sources[endpoints.indexOf(url.origin)];
    if (source && req.method() === "OPTIONS") return route.continue();
    if (!source || url.pathname !== "/" || req.method() !== "POST") {
      if (req.method() !== "GET") journal.forbidden++;
      return route.abort();
    }
    const body = req.postDataJSON();
    const calls: Request[] = Array.isArray(body) ? body : [body];
    if (!calls.length || calls.some(c => !/^get[A-Z]/.test(c.method))) {
      journal.forbidden++;
      return route.abort();
    }
    source.reads += calls.length;
    if (!calls.some(call => keys(call).some(name => names.includes(name)))) return route.continue();

    // Compare the response to the very same parent, proposal and child bytes checked by the ledger.
    // In the negative case deliberately withhold a child *after* verifying its real bytes.
    const response = await route.fetch({ maxRedirects: 0 });
    const json = await response.json();
    const replies: Reply[] = Array.isArray(json) ? json : [json];
    for (const call of calls) {
      const result = replies.find(r => r.id === call.id)?.result;
      keys(call).forEach((address, i) => {
        const index = names.indexOf(address);
        if (index < 0) return;
        assert(result);
        const wire = Array.isArray(result.value) ? result.value[i] : result.value;
        assert(wire && wire.owner === SQUADS.program.toBase58() && !wire.executable);
        assert(wire.data[1] === "base64" && svm.getAccount(tracked[index]!)!.data.toString("base64") === wire.data[0]);
        if (index === 0) source.proposal++;
        else if (index === 1) {
          const bytes = Buffer.from(wire.data[0], "base64");
          source.progress.push(bytes.readUInt32LE(87));
          if (journal.disagree && source === sources[1]) {
            bytes.writeUInt32LE(bytes.readUInt32LE(87) + 1, 87);
            wire.data[0] = bytes.toString("base64");
          }
        }
        else if (journal.missing === index - 1) {
          source.missing++;
          if (Array.isArray(result.value)) result.value[i] = null;
          else result.value = null;
        } else source.children.add(index - 1);
      });
    }
    return route.fulfill({ response, json });
  });

  await context.addInitScript(([rpcPrimary, rpcSecondary, web]) => {
    if (location.origin !== web || localStorage.getItem("opensquadron.settings.v1")) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "", explorer: "solscan",
    }));
  }, [...endpoints, origin]);
  const page = await context.newPage();
  page.on("pageerror", () => journal.errors++);
  await page.exposeFunction("__batchRefresh", () => { journal.refreshes++; });
  await page.addInitScript(() => {
    document.addEventListener("click", e => {
      if (e.target instanceof Element && e.target.closest('[data-testid="s10-batch-refresh"]')) {
        (window as unknown as { __batchRefresh(): void }).__batchRefresh();
      }
    }, true);
  });
  const time = Number(svm.getClock().unixTimestamp) * 1000;
  if (installWallet) {
    await installWallet(page);
    await page.clock.install({ time });
  } else {
    await page.exposeFunction("__batchAttempt", () => { journal.walletAttempts++; });
    // Only the public address enters the browser. Count rejected prompts as well as successful ones.
    const wallet = { name: "Preview member", address: chain.voter1.publicKey.toBase58() };
    await page.addInitScript({ content: `(${installFixtureWallet.toString()})(${JSON.stringify(wallet)});
      Object.defineProperty(window.__e2eWallet, "reject", { get() { window.__batchAttempt(); return true; } });` });
    // Keep Date.now fixed at the ledger's second while native timers still run. A slow test host
    // must not turn a stale immediate refresh into a passing test by expiring the display cache.
    await page.clock.setFixedTime(time);
  }
  const report = () => console.log("batch", JSON.stringify({
    ...journal, sources: sources.map(s => ({ ...s, children: [...s.children].sort() })),
  }));
  return { page, journal, report };
}
