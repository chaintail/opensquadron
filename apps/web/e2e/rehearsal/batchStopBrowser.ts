/** Loopback-only stop-vote driver. No private key is exposed to the application. */
import assert from "node:assert/strict";
import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { Keypair } from "@solana/web3.js";
import { attachEd25519Wallet, type AttachedEd25519Wallet } from "../support/wallet.ts";
import { assertNoHorizontalOverflow } from "../support/page.ts";
import type { BatchLedger } from "./batchLedger.ts";
import { observeBatch } from "./batchReads.ts";
import { voteProof, type StopAction } from "./batchVote.ts";
import type { RehearsalChainFixture } from "./litesvm-rpc.ts";

export async function activate(button: Locator, touch: boolean) {
  await expect(button).toBeEnabled();
  if (touch) return button.tap();
  await button.focus();
  await expect(button).toBeFocused();
  await button.press("Enter");
}

export async function hold(page: Page, touch: boolean, recheck = false, testId = "s11-hold") {
  const target = page.getByTestId(testId);
  // A renewed review can replace the button immediately under the same test id.
  const finished = () => recheck
    ? page.getByTestId("s11-changed").waitFor({ state: "visible", timeout: 10_000 })
    : target.waitFor({ state: "detached", timeout: 10_000 });
  await expect(target).toBeEnabled();
  await target.click({ trial: true });
  await assertNoHorizontalOverflow(page);
  if (!touch) {
    await target.focus();
    await expect(target).toBeFocused();
    await page.keyboard.down("Space");
    try { await finished(); }
    finally { await page.keyboard.up("Space"); }
    return;
  }
  const rect = await target.boundingBox();
  assert(rect);
  const session = await page.context().newCDPSession(page);
  const touchPoints = [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }];
  try {
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints });
    try { await finished(); }
    finally { await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }); }
  } finally { await session.detach(); }
}

export async function observeStop(context: BrowserContext, app: string, chain: RehearsalChainFixture,
  batch: BatchLedger, signer: Keypair, action: StopAction) {
  const proof = voteProof(chain, batch, signer.publicKey, action);
  const state = {
    allowPrompt: false, allowSend: false, attempts: 0, simulations: 0, broadcasts: 0,
    hideConfirmation: false, hidden: 0, recovered: new Set<number>(),
    atPrompt: [] as { proposal: number; parent: number }[],
    distinct: new Set<string>(), duringPrompt: undefined as (() => void) | undefined,
  };
  let wallet!: AttachedEd25519Wallet;
  const { page, journal, report } = await observeBatch(context, app, chain, batch, async page => {
    wallet = await attachEd25519Wallet(page, signer, {
      name: "Local reviewer",
      beforeSign(unsigned) {
        state.attempts++;
        assert(state.allowPrompt && state.attempts === 1, "Unexpected wallet request");
        proof.inspect(unsigned);
        state.atPrompt = journal.sources.map(s => ({ proposal: s.proposal, parent: s.progress.length }));
        state.duringPrompt?.();
      },
    });
  });
  // Playwright dispatches routes in reverse registration order. Anything except the two methods
  // below must go through the original loopback-only, read-only observer and byte comparisons.
  await context.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (!chain.endpoints.includes(url.origin) || url.pathname !== "/" || req.method() !== "POST") return route.fallback();
    const body = req.postDataJSON();
    const calls: { method: string; params: unknown[] }[] = Array.isArray(body) ? body : [body];
    if (wallet.signedSignatures.length === 1 && calls.some(c => c.method === "getSignatureStatuses" &&
      Array.isArray(c.params[0]) && c.params[0].includes(wallet.signedSignatures[0]))) {
      if (state.hideConfirmation) {
        state.hidden++;
        return route.abort();
      }
      state.recovered.add(chain.endpoints.indexOf(url.origin));
    }
    if (!calls.length || !calls.every(c => c.method === "simulateTransaction" || c.method === "sendTransaction")) {
      return route.fallback();
    }
    for (const call of calls) {
      if (call.method === "simulateTransaction") {
        state.simulations++;
        continue;
      }
      state.broadcasts++;
      try {
        assert(state.allowSend && state.attempts === 1 && wallet.signedSignatures.length === 1);
        for (const [i, source] of journal.sources.entries()) {
          const then = state.atPrompt[i]!;
          assert(then && then.parent && then.proposal && source.progress.length > then.parent && source.proposal > then.proposal,
            "Missing independent post-wallet vote or progress refresh");
        }
        const wire = call.params[0];
        assert(typeof wire === "string");
        state.distinct.add(proof.inspect(wire, true));
        assert.equal(state.distinct.size, 1);
      } catch {
        journal.forbidden++;
        return route.abort();
      }
    }
    return route.continue();
  });
  const path = "/s/" + chain.multisig + "/proposals/" + batch.idx;
  const check = (expected: "none" | "held" | "sent" = "none") => {
    const n = expected === "none" ? 0 : 1;
    expect(state.attempts).toBe(n);
    expect(wallet.signedSignatures.length).toBe(n);
    expect(state.distinct.size).toBe(expected === "sent" ? 1 : 0);
    if (expected === "sent") {
      expect(state.simulations).toBeGreaterThan(0);
      expect(state.broadcasts).toBeGreaterThan(0);
    } else expect(state.broadcasts).toBe(0);
    expect(journal.errors + journal.forbidden).toBe(0);
    for (const source of journal.sources) {
      expect(source.proposal).toBeGreaterThan(0);
      expect(source.progress.length).toBeGreaterThan(0);
    }
  };
  return { page, journal, state, path, check,
    async recoverInNewTab() {
      assert(page.isClosed() && state.hidden && state.allowSend && !state.recovered.size);
      state.allowSend = state.allowPrompt = state.hideConfirmation = false;
      const fresh = await context.newPage();
      fresh.on("pageerror", () => journal.errors++);
      await attachEd25519Wallet(fresh, signer, {
        name: "Local reviewer",
        beforeSign() { state.attempts++; throw new Error("Recovery is read-only"); },
      });
      await fresh.clock.install({ time: Number(chain.svm.getClock().unixTimestamp) * 1000 });
      return fresh;
    },
    report() {
      report();
      console.log("stop", JSON.stringify({ action, attempts: state.attempts, signed: wallet.signedSignatures.length,
        withheld: state.hidden, checkedBy: state.recovered.size,
        simulations: state.simulations, broadcasts: state.broadcasts, distinct: state.distinct.size }));
    },
  };
}

export type Reviewer = Awaited<ReturnType<typeof observeStop>>;
