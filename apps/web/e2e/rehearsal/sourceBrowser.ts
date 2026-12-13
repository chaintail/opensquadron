/** Offline-only source discovery for the loopback rehearsal. Every verified read, simulation,
 * proposal write and confirmation uses the existing paired RPC servers and actual LiteSVM state. */
import assert from "node:assert/strict";
import type { BrowserContext } from "@playwright/test";
import { TOKEN, USDC } from "@opensquadron/testkit";
import { attachEd25519Wallet } from "../support/wallet.ts";
import { initial, type SourceLedger } from "./sourceLedger.ts";

type Call = { method: string; params: unknown[]; id: number };

export async function sourceBrowser(context: BrowserContext, app: string, ledger: SourceLedger) {
  const { chain, source, other, inspect } = ledger;
  const { svm, endpoints } = chain;
  const { origin, hostname, protocol } = new URL(app);
  assert(["localhost", "127.0.0.1"].includes(hostname) && protocol === "http:");
  assert.deepEqual(endpoints.map(url => new URL(url).hostname).sort(), ["127.0.0.1", "localhost"]);
  const read = endpoints.map(() => ({ mint: 0, source: 0, other: 0, returned: 0 }));
  const state = {
    allowSign: false, allowWrite: false, changeAtWallet: false, hideConfirmation: false,
    attempts: 0, requests: 0, simulations: 0, forbidden: 0, hidden: 0, errors: 0,
    signed: false, signatures: [] as string[], writes: new Set<string>(), readsAtPrompt: [] as number[],
  };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin === origin) return route.continue();
    const endpoint = endpoints.indexOf(target.origin);
    if (endpoint < 0 || target.protocol !== "http:") return route.abort();
    if (request.method() !== "POST") return route.continue();
    const counts = read[endpoint]!;
    const body = request.postDataJSON();
    const calls: Call[] = Array.isArray(body) ? body : [body];
    if (calls.every(call => call.method === "getTokenAccountsByOwner")) {
      // The stock fixture has no token index. Serve the two actual vault-owned account
      // records in descending balance order, leaving the authoritative paired reads untouched.
      const rows = calls.map(({ id, params }) => {
        const filter = params[1] as { programId?: string };
        const matches = params[0] === chain.vault && filter.programId === TOKEN.toBase58();
        const value = !matches ? [] : [other, source].flatMap(key => {
          const info = svm.getAccount(key);
          if (!info) return [];
          return [{ pubkey: key.toBase58(), account: {
            owner: info.owner.toBase58(), executable: info.executable, lamports: Number(info.lamports),
            data: [info.data.toString("base64"), "base64"], rentEpoch: 0, space: info.data.length,
          } }];
        });
        return { jsonrpc: "2.0", id, result: { context: { slot: Number(svm.getClock().slot) }, value } };
      });
      return route.fulfill({ json: Array.isArray(body) ? rows : rows[0], headers: { "access-control-allow-origin": origin } });
    }
    for (const { method, params } of calls) {
      if (method === "getMultipleAccounts" || method === "getAccountInfo") {
        const keys = Array.isArray(params[0]) ? params[0] : [params[0]];
        if (keys.includes(source.toBase58())) counts.source++;
        if (keys.includes(other.toBase58())) counts.other++;
        if (keys.includes(USDC.toBase58())) counts.mint++;
      }
      if (method === "simulateTransaction") state.simulations++;
      if (method === "getSignatureStatuses" && state.signed && Array.isArray(params[0]) && params[0].includes(state.signatures[0])) {
        if (state.hideConfirmation) {
          state.hidden++;
          return route.abort();
        }
        counts.returned++;
      }
      if (method !== "sendTransaction") continue;
      state.requests++;
      try {
        assert(state.allowWrite && state.signed && state.signatures.length === 1 && state.attempts === 1);
        assert(read.every((pair, i) => pair.source > state.readsAtPrompt[i]!), "Missing independent post-wallet source read");
        assert(typeof params[0] === "string");
        state.writes.add(inspect(params[0], true));
      } catch {
        state.forbidden++;
        return route.abort();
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

  async function tab(recovery = false) {
    const page = await context.newPage();
    page.on("pageerror", () => state.errors++);
    await page.clock.install({ time: Number(svm.getClock().unixTimestamp) * 1000 });
    const wallet = await attachEd25519Wallet(page, chain.voter1, {
      name: "Treasury member",
      beforeSign(unsigned) {
        state.attempts++;
        assert(!recovery && state.allowSign && state.attempts === 1);
        inspect(unsigned);
        assert(read.every(row => row.mint && row.source && row.other));
        state.readsAtPrompt = read.map(row => row.source);
        if (state.changeAtWallet) {
          const current = svm.getAccount(source)!;
          current.data.writeBigUInt64LE(initial + 1n, 64);
          svm.setAccount(source, current);
        }
        state.signed = true;
      },
    });
    if (!recovery) state.signatures = wallet.signedSignatures;
    return { page, wallet };
  }
  return { state, read, tab };
}
