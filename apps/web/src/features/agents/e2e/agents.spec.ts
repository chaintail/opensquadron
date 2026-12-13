import { expect, test } from "@playwright/test";
import { expectReadable } from "../../../../e2e/support/readability.ts";
import type { Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { canonicalJson } from "@opensquadron/contracts/agentic";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { preparePolicy } from "@opensquadron/policy";
import snapshot from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import record from "@opensquadron/contracts/fixtures/agentic/agent-run.json" with { type: "json" };
import brief from "@opensquadron/contracts/fixtures/core/v1-3/briefing.json" with { type: "json" };
import { base58Encode, DEFAULT_POLICY, signedPolicy } from "../../policy/model.ts";
import { approveMemberSignIn, openMemberPage } from "../../connect/e2e/harness/member.ts";
import { go } from "../../connect/e2e/harness/open.ts";

const multisig = multisigPda(snapshot.createKey);
const root = "/s/" + multisig + "/agents";
const key = snapshot.members.find(entry => entry.kind === "agent")!.key;
type Mode = "active" | "empty" | "bad" | "rpc" | "quiet" | "off" | "badPolicy" | "changed" | "paused";

async function scenario(page: Page, base: string, mode: Mode = "active", path = root, theme: "day" | "night" = "day") {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const voter = base58Encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const body = { ...DEFAULT_POLICY, version: 1 };
  const { hash, message } = await preparePolicy(multisig, body);
  const signed = await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message));
  const policy = signedPolicy(body, hash, voter, new Uint8Array(signed));
  const run = { ...record, multisig, policyHash: hash,
    inputsHash: createHash("sha256").update(canonicalJson(record.inputs)).digest("hex") };
  const report = { ...brief, multisig, runId: record.runId,
    summary: { text: "Private committee report", writer: "template" } };
  const patches: Record<string, unknown>[] = [];
  const requests: string[] = [];
  const privateReads: string[] = [];
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.name + " " + e.message.slice(0, 120)));
  const profile = {
    multisig, key, label: "Treasury agent", state: mode === "paused" ? "paused" : "active",
    duties: ["audit","briefing","watch"], mode: "rule", provider: "none", rentLamports: "17300000",
    createdAt: 10, lastRunId: run.runId, lastRunAt: run.at, proposalsCreated: 4,
    policyApproval: { policyHash: hash, version: 1, state: "approved", message: "Local",
      threshold: 2, validSignatures: 2, signers: [voter,""], remainingSignatures: 0 },
  };
  const state = { runMode: "after" as "after" | "uncertain" | "before", unavailable: false,
    statusWait: undefined as Promise<void> | undefined, defer: undefined as Promise<void> | undefined, missing: mode === "empty", denied: false, tamper: false, change: false, page: false };
  const fixture = await openMemberPage(page, base, path, async ({ route, method, url, member, wallet }) => {
    const endpoint = "/v1/squadrons/" + multisig;
    const suffix = url.pathname.slice(endpoint.length);
    const bad = (status: number, code: string) => route.fulfill({ status, json: { error: { code, message: "test" } } });
    if (!url.pathname.startsWith(endpoint)) return bad(404, "NO_ROUTE");
    requests.push(method + " " + suffix);
    if (member && method === "GET") privateReads.push(suffix);
    if (suffix === "/agent" && method === "GET") {
      expect(member).toBe(false);
      if (mode === "off") return bad(404, "AGENT_NOT_OFFERED");
      if (state.unavailable) await state.statusWait;
      if (mode === "rpc" || state.unavailable) return bad(503, "SQUADRON_UNAVAILABLE");
      if (mode === "quiet") return bad(503, "AGENT_UNAVAILABLE");
      if (state.missing) return bad(404, "AGENT_NOT_FOUND");
      profile.policyApproval.signers = [voter, wallet];
      return route.fulfill({ json: state.change ? { ...profile, label: "Other agent" } : profile });
    }
    if (suffix === "/policy/pending" && method === "GET") return bad(404, "PENDING_POLICY_NOT_FOUND");
    if (suffix === "/policy" && method === "GET") return route.fulfill({
      json: mode === "badPolicy" ? { ...policy, maxSingleAssetPct: 2 } : policy,
    });
    if (member && method === "GET") await state.defer;
    if (!member || state.denied) return bad(403, "MEMBER_REQUIRED");
    if (suffix === "/agent" && (method === "PATCH" || method === "POST")) {
      const value = route.request().postDataJSON();
      patches.push(value);
      if (method === "POST") {
        state.missing = false;
        Object.assign(profile, { label: value.label, duties: value.duties, state: "notMember" });
        return route.fulfill({ status: 201, json: { agent: profile,
          addMember: { op: "addMember", newMember: { key, initiate: true, vote: false, execute: false, kind: "agent" } } } });
      }
      if (value.duties) profile.duties = value.duties;
      if (value.paused !== undefined) profile.state = value.paused ? "paused" : "active";
      if (value.runNow) {
        if (state.runMode === "uncertain") return bad(503, "AGENT_RUN_UNCERTAIN");
        profile.lastRunId = "new-run";
        profile.lastRunAt = Date.now();
        state.unavailable = state.runMode === "before";
        const runReceipt = { state: "recorded", runId: profile.lastRunId, at: profile.lastRunAt, statusRead: state.runMode };
        return route.fulfill({ json: { ...profile, runReceipt, ...(state.unavailable && { policyApproval: undefined }) } });
      }
      return route.fulfill({ json: value.paused ? { ...profile, policyApproval: undefined, rentLamports: "0" } : profile });
    }
    if (suffix === "/agent/runs") {
      expect(url.searchParams.get("limit")).toBe("8");
      if (state.page) {
        if (url.searchParams.has("before")) {
          expect(url.searchParams.get("before")).toBe("item7");
          return route.fulfill({ json: [{ ...run, runId: "item8", at: run.at - 8 }] });
        }
        return route.fulfill({ json: Array.from({ length: 8 }, (_, i) => ({ ...run, runId: "item" + i, at: run.at - i })) });
      }
      return route.fulfill({ json: state.missing ? [] : [{ ...run, runId: profile.lastRunId }] });
    }
    if (suffix.startsWith("/agent/runs/")) return route.fulfill({ json: {
      ...run, runId: suffix.split("/").at(-1), ...(state.tamper && { inputsHash: "a".repeat(64) }),
    } });
    if (suffix === "/agent/briefings") return route.fulfill({ json: [report] });
    if (suffix === "/agent/briefings/" + report.id) return route.fulfill({ json: report });
    return bad(404, "NO_ROUTE");
  }, {
    mode: theme,
    beforeConnect: async wallet => {
      const data = structuredClone(snapshot);
      data.multisig = multisig;
      data.members[0]!.key = wallet;
      data.members[1]!.key = voter;
      data.spendingLimits = [];
      if (mode === "empty") data.members = data.members.filter(m => m.key !== key);
      if (mode === "bad") data.members.find(m => m.key === key)!.vote = true;
      for (const v of data.vaults) v.address = vaultPda(multisig, v.index);
      await page.route(/\/src\/app\/devProvider\.ts(\?.*)?$/, route => route.fulfill({
        contentType: "text/javascript",
        body: [
          'import { createFixtureProvider, createFixtureData } from "/src/data/fixture/index.ts";',
          "export function createDevProvider() {",
          "const data = createFixtureData();",
          "data.snapshot = " + JSON.stringify(data) + ";",
          "data.proposals = [];",
          "data.overview.multisig = data.snapshot.multisig;",
          "return createFixtureProvider(data); }",
        ].join("\n"),
      }));
    },
  });
  const signIn = async () => {
    await page.getByTestId("s22-sign-in").click();
    await approveMemberSignIn(page);
    await expect(page.getByTestId("s22-sign-out")).toBeVisible();
  };
  const clean = async () => {
    await fixture.assertPrivate();
    expect(errors).toEqual([]);
    expect(fixture.stats.blocked).toBe(0);
    const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]));
    expect(stored).not.toContain("Private committee report");
    expect(stored).not.toContain(run.inputsHash);
    expect(stored).not.toContain(run.chosen.reason);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  };
  return { fixture, signIn, clean, state, patches, requests, privateReads, profile, report, run };
}

test("public profile, private run history, briefing and sign out", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!);
  await expect(page.getByTestId("s22-key")).toContainText(key);
  expect(s.fixture.stats.signed).toBe(0);
  expect(s.privateReads).toEqual([]);
  await s.signIn();
  await expect(page.getByTestId("s22-perm-propose")).toContainText("Allowed");
  await expect(page.getByTestId("s22-run-now")).toBeEnabled();
  await expect(page.getByTestId("s22-perm-vote")).toContainText("Off");
  await expect(page.getByTestId("s22-perm-execute")).toContainText("Off");
  await s.clean();
  await page.getByTestId("s22-run-" + record.runId).click();
  await expect(page.getByTestId("s24-inputs-hash")).toContainText(s.run.inputsHash);
  await expect(page.getByTestId("s24-reason")).toContainText(record.chosen.reason);
  await expect(page.getByTestId("s24-open")).toHaveCount(0);
  await expect(page.getByTestId("s24-attribution")).toBeVisible();
  await s.clean();
  await go(page, root + "/briefings");
  await page.getByTestId("s25-entry-" + s.report.id).click();
  await expect(page.getByTestId("s25-summary")).toContainText("Private committee report");
  await expect(page.getByTestId("s25-pending")).toBeVisible();
  await s.clean();
  await page.getByTestId("s22-sign-out").click();
  await expect(page.getByTestId("s25-summary")).toHaveCount(0);
  await expect(page.getByTestId("s22-sign-in")).toBeVisible();
  expect(s.patches).toEqual([]);
  expect(s.fixture.stats.proofs).toBe(1);
});

test("review, cancel, run and pause with no automatic write or borrowed balance", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!);
  await s.signIn();
  await expect(page.getByTestId("s22-run-now")).toBeEnabled();
  await page.getByTestId("s22-run-now").click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(s.patches).toEqual([]);
  await page.getByTestId("s22-run-now").click();
  await page.getByTestId("s22-confirm-run").click();
  await expect(page.getByTestId("s22-run-new-run")).toBeVisible();
  await expect(page.getByTestId("s22-run-receipt").getByRole("link")).toHaveAttribute("href", root + "/runs/new-run");
  expect(s.requests).toContain("GET /policy");
  expect(s.patches).toEqual([{ runNow: true }]);
  await page.getByTestId("s22-pause").click();
  await page.getByTestId("s22-confirm-pause").click();
  await expect(page.getByTestId("s22-state")).toHaveText("Paused");
  await expect(page.getByTestId("s22-rent")).toContainText("0.0173 SOL");
  await page.getByTestId("s22-resume").click();
  await page.getByTestId("s22-confirm-resume").click();
  await expect(page.getByTestId("s22-state")).toHaveText("Active");
  expect(s.patches).toEqual([{ runNow: true }, { paused: true }, { paused: false }]);
  await s.clean();
});

test("outage allows a deliberate pause with no other mutations", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "rpc");
  await expect(page.getByText("Permissions unavailable")).toBeVisible();
  await s.signIn();
  await page.getByTestId("s22-pause").click();
  await page.getByTestId("s22-confirm-pause").click();
  await expect(page.getByText("The service confirmed the pause.", { exact: false })).toBeVisible();
  expect(s.patches).toEqual([{ paused: true }]);
  await expect(page.getByTestId("s22-run-now")).toHaveCount(0);
  await s.clean();
});

test("no hosted service means no automatic sign-in, setup or activity request", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "off");
  await expect(page.getByText("No hosted agent here")).toBeVisible();
  await expect(page.getByTestId("s22-add")).toHaveCount(0);
  await expect(page.getByTestId("s22-sign-in")).toHaveCount(0);
  expect(s.privateReads).toHaveLength(0);
  expect(s.fixture.stats.signed).toBe(0);
  await s.clean();
});

test("member records remain available while the host has no agent key service", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "quiet");
  await s.signIn();
  await expect(page.getByTestId("s22-run-" + s.run.runId)).toBeVisible();
  await expect(page.getByTestId("s22-add")).toHaveCount(0);
  await expect(page.getByTestId("s22-pause")).toHaveCount(0);
  await s.clean();
});

test("a hosted key is separate from the held membership review and never auto-approves", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "empty");
  await s.signIn();
  await page.getByTestId("s22-add").click();
  await page.getByTestId("s22-name").fill("Reserve watcher");
  await expect(page.getByTestId("s22-duty-watch")).not.toBeChecked();
  await page.getByTestId("s22-create-key").click();
  await expect(page.getByTestId("s22-card")).toContainText("Reserve watcher");
  // The server can later be disconnected. Keep the public agent exclusion in this tab only.
  const seen = await page.evaluate(async squadron => {
    const source = "/src/data/live/agentAuthority.ts";
    const { previousAgents } = await import(/* @vite-ignore */ source);
    return {
      current: previousAgents({ network: "mainnet-beta", multisig: squadron }),
      other: previousAgents({ network: "devnet", multisig: squadron }),
    };
  }, multisig);
  expect(seen.current).toContain(key);
  expect(seen.other).toEqual([]);
  await expect(page.getByTestId("s22-add-member")).toBeEnabled();
  await page.getByTestId("s22-add-member").click();
  await expect(page.getByRole("dialog")).toContainText(key);
  await page.getByTestId("s22-add-create").click();
  await expect(page.getByTestId("wc-sign-actions")).toBeVisible();
  await expect(page.getByTestId("wc-sign-actions")).toContainText(key);
  await expect(page.getByTestId("wc-sign-wallet")).toHaveCount(0);
  expect(s.patches).toEqual([{ label: "Reserve watcher", duties: ["audit", "briefing"] }]);
  expect(s.fixture.stats.signed).toBe(1);
  await s.clean();
});

test("an agent with Vote is flagged, pause and removal remain available", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "bad");
  await s.signIn();
  await expect(page.getByTestId("s22-perm-vote")).toContainText("Allowed");
  await expect(page.getByTestId("s22-state")).toHaveText("Review access");
  await expect(page.getByTestId("s22-run-now")).toBeDisabled();
  await expect(page.getByTestId("s22-fund")).toHaveCount(0);
  await expect(page.getByTestId("s22-pause")).toBeEnabled();
  await expect(page.getByTestId("s22-remove")).toBeEnabled();
  await page.getByTestId("s22-remove").click();
  await expect(page.getByRole("dialog")).toContainText(key);
  await page.getByTestId("s22-remove-create").click();
  await expect(page.getByTestId("wc-sign-actions")).toBeVisible();
  expect(s.patches).toEqual([]);
  await s.clean();
});

test("changed policy bytes block the run before service mutation", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "badPolicy");
  await s.signIn();
  await expect(page.getByTestId("s22-run-now")).toBeEnabled();
  await page.getByTestId("s22-run-now").click();
  await page.getByTestId("s22-confirm-run").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  expect(s.requests).toContain("GET /policy");
  expect(s.patches).toEqual([]);
  await s.clean();
});

test("duty reduction is reviewed and a later label change stops another mutation", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "active", root, "night");
  await s.signIn();
  await expect(page.getByTestId("s22-duty-watch")).toBeEnabled();
  await page.getByTestId("s22-duty-watch").uncheck();
  await page.getByTestId("s22-save").click();
  expect(s.patches).toEqual([]);
  await page.getByTestId("s22-confirm-duties").click();
  await expect(page.getByTestId("s22-save")).toHaveCount(0);
  expect(s.patches).toEqual([{ duties: ["audit","briefing"] }]);
  await page.getByTestId("s22-duty-audit").uncheck();
  await page.getByTestId("s22-save").click();
  s.state.change = true;
  await page.getByTestId("s22-confirm-duties").click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("changed");
  expect(s.patches).toHaveLength(1);
  await s.clean();
});

test("private history cursor and revoked member access do not expose older pages", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "active", root + "/runs");
  s.state.page = true;
  await s.signIn();
  await expect(page.getByTestId("s22-run-item7")).toBeVisible();
  await page.getByRole("button", { name: "Older runs" }).click();
  await expect(page.getByTestId("s22-run-item8")).toBeVisible();
  s.state.denied = true;
  await page.getByTestId("s22-runs").getByRole("button", { name: "Refresh" }).click();
  await expect(page.getByTestId("s22-run-item7")).toHaveCount(0);
  await expect(page.getByTestId("s22-runs").getByRole("alert")).toBeVisible();
  await s.clean();
});

for (const view of ["briefing", "runs"] as const) {
  test("hidden " + view + " content is cleared until the member is verified again", async ({ page, baseURL }) => {
    const s = await scenario(page, baseURL!, "active", root + (view === "briefing" ? "/briefings/" + brief.id : "/runs"));
    s.state.page = view === "runs";
    await s.signIn();
    const content = page.getByTestId(view === "briefing" ? "s25-summary" : "s22-run-item7");
    await expect(content).toBeVisible();
    const visibility = (state: "hidden" | "visible") => page.evaluate(value => {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }, state);
    await visibility("hidden");
    await expect(content).toHaveCount(0);
    const requests = s.privateReads.length;
    let resume!: () => void;
    s.state.defer = new Promise<void>(resolve => { resume = resolve; });
    s.state.denied = true;
    try {
      await visibility("visible");
      await expect.poll(() => s.privateReads.length).toBeGreaterThan(requests);
      await expect(content).toHaveCount(0);
      await expect(page.getByTestId("s22")).not.toContainText("Private committee report");
    } finally { resume(); }
    await expect(page.getByTestId("s22").getByRole("alert")).toBeVisible();
    await expect(content).toHaveCount(0);
    expect(s.fixture.stats.signed).toBe(1);
    await s.clean();
  });
}

test("a broken digest never renders the reported choice or a proposal link", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "active", root + "/runs/" + record.runId);
  s.state.tamper = true;
  await s.signIn();
  await expect(page.getByTestId("s22").getByRole("alert")).toBeVisible();
  await expect(page.getByTestId("s24-reason")).toHaveCount(0);
  await expect(page.getByTestId("s24-open")).toHaveCount(0);
  await s.clean();
});

test("a wallet change clears the private record and does not request a new signature", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!, "active", root + "/briefings/" + brief.id);
  await s.signIn();
  await expect(page.getByTestId("s25-summary")).toBeVisible();
  await page.evaluate(() => (window as unknown as { __changeKey: { Phantom(): void } }).__changeKey.Phantom());
  await expect(page.getByTestId("s25-summary")).toHaveCount(0);
  expect(s.fixture.stats.signed).toBe(1);
  await s.clean();
});

test("a real stored plan is matched, then an edited same-ID report loses its link", async ({ page, baseURL }) => {
  const { chain, MULTISIG } = await import("../../../panels/why/tests/chain.ts");
  let bank: Awaited<ReturnType<typeof chain>>;
  const runPath = "/s/" + MULTISIG + "/agents/runs/" + record.runId;
  let tamper = false;
  const loaded = await openMemberPage(page, baseURL!, runPath, async ({ route, url, member }) => {
    if (url.pathname.endsWith("/agent")) {
      expect(member).toBe(false);
      return route.fulfill({ json: bank.agent });
    }
    if (url.pathname.endsWith("/runs/" + bank.run.runId)) {
      expect(member).toBe(true);
      const output = structuredClone(bank.run);
      if (tamper) output.options.find(o => o.id === output.chosen!.id)!.plan.vaultIndex = 4;
      return route.fulfill({ json: output });
    }
    return route.fulfill({ status: 404, json: {} });
  }, {
    beforeConnect: async wallet => {
      bank = await chain(wallet, "both");
      await page.route(/^https:\/\/test-vault-[ab]\.invalid/, async route => {
        const r = route.request();
        const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST" };
        if (r.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
        expect((await r.allHeaders()).authorization).toBeUndefined();
        const message = r.postDataJSON();
        return route.fulfill({ headers, json: Array.isArray(message) ? message.map(bank.reply) : bank.reply(message) });
      });
    },
  });
  await page.getByTestId("s22-sign-in").click();
  await approveMemberSignIn(page);
  await expect(page.getByTestId("s24-open")).toHaveAttribute("href", "/s/" + MULTISIG + "/proposals/6");
  await expect(page.getByTestId("s24-proposal")).toContainText("Instructions match");
  tamper = true;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });
  await expect(page.getByTestId("s24-proposal")).toContainText("Couldn’t match");
  await expect(page.getByTestId("s24-open")).toHaveCount(0);
  await loaded.assertPrivate();
  expect(loaded.stats.blocked).toBe(0);
});

for (const mode of ["day", "night"] as const) {
  test("geometry and reading contrast in " + mode, async ({ page, baseURL }, info) => {
    test.setTimeout(55_000);
    const s = await scenario(page, baseURL!, "active", root, mode);
    await s.signIn();
    await expect(page.getByTestId("s22-run-" + record.runId)).toBeVisible();
    const widths = info.project.name === "desktop" ? [1280, 960, 768] : [390, 320];
    const surface = page.getByTestId("s22");
    for (const [target, marker] of [
      ["", "s22-card"], ["/runs/" + record.runId, "s24-inputs"],
      ["/briefings/" + brief.id, "s25-summary"], ["/briefings", "s25-entry-" + brief.id],
    ] as const) {
      if (target) await go(page, root + target);
      await expect(page.getByTestId(marker)).toBeVisible();
      for (const width of widths) {
        await test.step(mode + " " + marker + " " + width, async () => {
          await page.setViewportSize({ width, height: 844 });
          await expectReadable(surface);
          await s.clean();
        });
      }
    }
  });
}

test("recorded run survives a status outage and stays distinct from a later scheduled run", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!);
  await s.signIn();
  s.state.runMode = "before";
  let release!: () => void;
  s.state.statusWait = new Promise<void>(resolve => { release = resolve; });
  await page.getByTestId("s22-run-now").click();
  await page.getByTestId("s22-confirm-run").click();
  const receipt = page.getByTestId("s22-run-receipt");
  try {
    await expect(receipt).toContainText("Run recorded");
    await expect(receipt).toContainText("Current agent status is unavailable");
    await expect(page.getByTestId("s22-run-now")).toBeDisabled();
    await expect(page.getByTestId("s22-pause")).toBeEnabled();
  } finally {
    release();
  }
  await expect(page.getByTestId("s22-card")).toHaveCount(0);
  await expect(receipt.getByRole("link")).toHaveAttribute("href", root + "/runs/new-run");
  await expect(page.getByTestId("s22-pause")).toBeEnabled();
  s.profile.lastRunId = "scheduled-check";
  s.state.unavailable = false;
  await page.getByRole("button", { name: "Try again", exact: true }).first().click();
  await expect(page.getByTestId("s22-run-now")).toBeEnabled();
  await expect(receipt.getByRole("link")).toHaveAttribute("href", root + "/runs/new-run");
  await expect(receipt).not.toContainText("unavailable");
  await page.getByTestId("s22-sign-out").click();
  await expect(receipt).toHaveCount(0);
  expect(s.patches).toEqual([{ runNow: true }]);
  await s.clean();
});

test("uncertain run never silently retries or links an unrelated record", async ({ page, baseURL }) => {
  const s = await scenario(page, baseURL!);
  await s.signIn();
  s.state.runMode = "uncertain";
  await page.getByTestId("s22-run-now").click();
  await page.getByTestId("s22-confirm-run").click();
  await expect(page.getByRole("dialog")).toContainText("Check recent runs and proposals before trying again");
  await expect(page.getByTestId("s22-confirm-run")).toBeDisabled();
  await expect(page.getByTestId("s22-run-receipt")).toHaveCount(0);
  await page.getByRole("button", { name: "Close and refresh" }).click();
  await expect(page.getByTestId("s22-run-now")).toBeEnabled();
  expect(s.patches).toEqual([{ runNow: true }]);
  await s.clean();
});
