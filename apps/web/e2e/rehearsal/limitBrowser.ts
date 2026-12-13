/** Each local user gets a separate browser context, settings, key and receipt store. */
import assert from "node:assert/strict";
import { expect, type BrowserContext } from "@playwright/test";
import { attachEd25519Wallet } from "../support/wallet.ts";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import type { Change, LimitLedger, Step } from "./limitLedger.ts";

export const clock = (run: LimitLedger) => Number(run.chain.svm.getClock().unixTimestamp) * 1_000;
type Call = { method: string; params: unknown[] };
type Permit = {
  change: Change; step: Step; fault: boolean; prompted: boolean;
  verify?: (wire: string) => string; atPrompt?: number[];
};

export async function limitBrowser(context: BrowserContext, app: string, run: LimitLedger, actor: "creator" | "spender") {
  const { chain } = run;
  const { endpoints, multisig } = chain;
  const { origin, protocol, hostname } = new URL(app);
  assert(protocol === "http:" && ["127.0.0.1", "localhost"].includes(hostname));
  assert.deepEqual(endpoints.map(url => new URL(url).hostname).sort(), ["127.0.0.1", "localhost"]);
  const signer = actor === "creator" ? chain.voter1 : chain.voter2;
  const reads = endpoints.map(() => ({ group: 0, listings: 0, simulations: 0, genesis: 0, keys: new Set<string>() }));
  const stats = { attempts: 0, broadcasts: 0, errors: 0, denied: 0, writes: new Set<string>() };
  let permit: Permit | undefined;
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin === origin) return route.continue();
    const counts = reads[endpoints.indexOf(target.origin)];
    if (!counts || target.protocol !== "http:") return route.abort();
    if (request.method() !== "POST") return route.continue();
    const json = request.postDataJSON();
    const calls: Call[] = Array.isArray(json) ? json : [json];
    for (const { method, params } of calls) {
      if (method === "getGenesisHash") counts.genesis++;
      if (method === "getProgramAccounts") counts.listings++;
      if (method === "simulateTransaction") counts.simulations++;
      if (method === "getMultipleAccounts" || method === "getAccountInfo") {
        const keys = Array.isArray(params[0]) ? params[0] : [params[0]];
        if (keys.includes(multisig)) counts.group++;
        for (const key of keys) if (typeof key === "string") counts.keys.add(key);
      }
      if (method !== "sendTransaction") continue;
      stats.broadcasts++;
      try {
        assert(permit && !permit.fault && permit.prompted && permit.verify);
        assert(typeof params[0] === "string");
        stats.writes.add(permit.verify(params[0]));
      } catch {
        stats.denied++;
        return route.abort();
      }
    }
    return route.continue();
  });
  await context.addInitScript(([rpcPrimary, rpcSecondary, locationOrigin]) => {
    if (location.origin !== locationOrigin || localStorage.getItem("opensquadron.settings.v1")) return;
    localStorage.setItem("opensquadron.settings.v1", JSON.stringify({
      version: 1, network: "mainnet-beta", rpcPrimary, rpcSecondary, serverUrl: "", explorer: "solscan",
    }));
  }, [...endpoints, origin]);
  const page = await context.newPage();
  page.on("pageerror", () => stats.errors++);
  await page.clock.install({ time: clock(run) });
  const wallet = await attachEd25519Wallet(page, signer, {
    name: actor === "creator" ? "Treasury proposer" : "Treasury reviewer",
    beforeSign(wire) {
      stats.attempts++;
      assert(permit && !permit.prompted, "Unexpected signature prompt");
      const { step, change } = permit;
      permit.prompted = true;
      assert(run.member(step).equals(signer.publicKey));
      for (const row of reads) {
        assert(row.group > 0 && row.listings > 0);
        if (step !== "create") {
          const { transaction, proposal } = run.pdas(change);
          assert(row.keys.has(transaction.toBase58()) && row.keys.has(proposal.toBase58()));
        }
        if (change === "remove") assert(row.keys.has(run.address().toBase58()));
      }
      permit.verify = run.inspect(change, step, wire);
      permit.atPrompt = reads.map(row => row.group);
      if (permit.fault) chain.setSecondaryTamper(multisig);
    },
  });

  async function sign(change: Change, step: Step, touch = false, fault = false) {
    const target = page.getByTestId(step === "create" ? "wc-hold" : "s11-hold");
    const before = { attempts: stats.attempts, writes: stats.writes.size, sent: stats.broadcasts };
    await expect(target).toBeEnabled();
    await target.click({ trial: true });
    await assertNoHorizontalOverflow(page);
    expect(stats.attempts).toBe(wallet.signedSignatures.length);
    const action: Permit = { change, step, fault, prompted: false };
    permit = action;
    try {
      const finished = async () => target.waitFor({ state: "detached", timeout: 10_000 });
      if (!touch) {
        await target.focus();
        await expect(target).toBeFocused();
        await page.keyboard.down("Space");
        try { await finished(); }
        finally { await page.keyboard.up("Space"); }
      } else {
        const { x, y, width, height } = (await target.boundingBox())!;
        const session = await context.newCDPSession(page);
        try {
          await session.send("Input.dispatchTouchEvent", {
            type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }],
          });
          try { await finished(); }
          finally { await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
        } finally { await session.detach(); }
      }
      if (fault) {
        await expect(page.getByTestId("wc-sign-failed")).toContainText(/endpoints disagree/i);
        expect(stats.broadcasts).toBe(before.sent);
        for (const [i, row] of reads.entries()) expect(row.group).toBeGreaterThan(action.atPrompt![i]!);
        run.unchanged();
      } else {
        if (step === "create") {
          const detail = "/s/" + multisig + "/proposals/" + run.index(change);
          await expect.poll(async () => new URL(page.url()).pathname === detail ? "created" : {
            attempts: stats.attempts, sent: stats.broadcasts, denied: stats.denied,
            alert: await page.locator("[role=alert]").allTextContents(),
          }).toBe("created");
        } else {
          await expect(page.getByTestId("s11-result")).toContainText(
            step === "first" ? "Voted to approve" : step === "second" ? "Approved" : "Executed");
          await expect(page.getByTestId("s11-signature")).toBeVisible();
        }
        expect(stats.writes.size).toBe(before.writes + 1);
        run.check(change, step);
      }
      expect(stats.attempts).toBe(before.attempts + 1);
      expect(wallet.signedSignatures).toHaveLength(stats.attempts);
      expect(stats.errors + stats.denied).toBe(0);
    } finally {
      permit = undefined;
      if (fault) chain.setSecondaryTamper(null);
    }
  }
  return { page, reads, stats, wallet, run, sign };
}

export type LimitBrowser = Awaited<ReturnType<typeof limitBrowser>>;
