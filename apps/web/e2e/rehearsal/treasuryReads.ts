/** Count local JSON-RPC methods, account addresses requested and elapsed browser time. */
import { expect, type BrowserContext } from "@playwright/test";
import { installFixtureWallet } from "../support/wallet.ts";
import { proposalFilter, type Treasury } from "./treasuryLedger.ts";

export async function observe(context: BrowserContext, app: string, t: Treasury) {
  const { hostname, origin } = new URL(app);
  const endpoints = t.chain.endpoints;
  expect(["localhost", "127.0.0.1"]).toContain(hostname);
  expect(endpoints.map(e => new URL(e).hostname).sort()).toEqual(["127.0.0.1", "localhost"]);
  const journal = {
    failOther: false, refused: 0, noIndex: 0, writes: 0, errors: 0, prices: 0, methods: new Map<string, number>(),
    endpoints: endpoints.map(() => ({ transactions: new Set<number>(), proposals: new Set<number>(), holes: new Set<string>(), keys: 0 })),
  };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const { origin: server } = url;
    if (server === origin) return route.continue();
    // A fixed local response lets the normal live projection value 0.5 synthetic SOL as $50.
    const native = "So11111111111111111111111111111111111111112";
    if (server === "https://lite-api.jup.ag" && url.pathname === "/price/v3" && request.method() === "GET" &&
        url.searchParams.get("ids")?.split(",").includes(native)) {
      journal.prices++;
      return route.fulfill({ headers: { "access-control-allow-origin": "*" }, contentType: "application/json",
        body: `{"${native}":{"usdPrice":100}}` });
    }
    const hit = journal.endpoints[endpoints.indexOf(server)];
    if (!hit) return route.abort();
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      for (const { method, params } of Array.isArray(body) ? body : [body]) {
        journal.methods.set(method, (journal.methods.get(method) ?? 0) + 1);
        if (!method.startsWith("get") && method !== "simulateTransaction") {
          journal.writes++;
          return route.abort();
        }
        if (t.omitted.size && method === "getProgramAccounts" &&
            params[1]?.filters?.some((f: { memcmp?: { bytes: string } }) => f.memcmp?.bytes === proposalFilter)) {
          journal.noIndex++;
          return route.abort("failed");
        }
        const addresses: string[] = method === "getMultipleAccounts" ? params[0] : method === "getAccountInfo" ? [params[0]] : [];
        if (journal.failOther && addresses.includes(t.other)) {
          journal.refused++;
          return route.abort("internetdisconnected");
        }
        for (const address of addresses) {
          hit.keys++;
          const tx = t.transactions.get(address);
          const p = t.proposals.get(address);
          if (tx !== undefined) hit.transactions.add(tx);
          if (p !== undefined) hit.proposals.add(p);
          if (t.omitted.has(address)) hit.holes.add(address);
        }
      }
    }
    return route.continue();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, web]) => {
    if (location.origin !== web || localStorage.getItem("opensquadron.settings.v1")) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "", explorer: "solscan",
    }));
  }, [...endpoints, origin]);
  const page = await context.newPage();
  page.on("pageerror", () => journal.errors++);
  const wallet = { name: "Preview member", address: t.chain.voter1.publicKey.toBase58() };
  // The browser receives only a public identity. Refuse even the fixture wallet's simulated signatures.
  await page.addInitScript({ content: `(${installFixtureWallet.toString()})(${JSON.stringify(wallet)}); window.__e2eWallet.reject = true;` });
  await page.clock.install({ time: t.now });
  const started = performance.now();
  const report = (phase: string) => {
    console.log("treasury", JSON.stringify({
      phase, elapsedMs: Math.round(performance.now() - started), methods: Object.fromEntries(journal.methods),
      endpoints: journal.endpoints.map(e => ({
        keys: e.keys, transactions: e.transactions.size, proposals: e.proposals.size, holes: e.holes.size, oldest: e.proposals.has(1),
      })),
      refused: journal.refused, noIndex: journal.noIndex, prices: journal.prices, writes: journal.writes, errors: journal.errors,
    }));
  };
  return { journal, page, report };
}
