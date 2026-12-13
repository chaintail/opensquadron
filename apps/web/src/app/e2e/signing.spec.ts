import { expect, test, type Page } from "@playwright/test";
import { GENESIS_HASH } from "../cluster.ts";
import { STORAGE_KEY } from "../settings.ts";

type Probe = Window["__signingProbe"];
type Change = Parameters<Probe["change"]>[0];
type Request = Parameters<Probe["run"]>[0];

async function start(page: Page) {
  const endpoints = ["https://alpha.test", "https://bravo.invalid"];
  const reads: string[] = [], blocked: string[] = [];
  let wait: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  await page.route(/\/src\/app\/main\.tsx(\?.*)?$/, route => route.fulfill({
    contentType: "text/javascript",
    body: 'import "/src/app/globals.ts"; await import("/src/app/e2e/signingHarness.tsx")',
  }));
  await page.route(/^https?:\/\/(?!localhost[:/]|127\.0\.0\.1[:/])/, async route => {
    const req = route.request(), origin = new URL(req.url()).origin;
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" };
    if (endpoints.includes(origin)) {
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (req.method() === "POST" && req.postDataJSON()?.method === "getGenesisHash") {
        reads.push(origin);
        if (wait) await wait.promise;
        return route.fulfill({ headers, json: { jsonrpc: "2.0", id: req.postDataJSON().id, result: GENESIS_HASH["mainnet-beta"] } });
      }
    }
    blocked.push(origin);
    return route.abort();
  });
  await page.addInitScript(([key, first, second]) => {
    localStorage.setItem(key!, JSON.stringify({ rpcPrimary: first, rpcSecondary: second }));
  }, [STORAGE_KEY, ...endpoints]);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  await page.goto("/");
  await page.getByRole("button", { name: "Connect fixture" }).click({ timeout: 8000 });
  await expect(page.getByRole("button", { name: "Ready" })).toBeVisible();
  const calls = () => page.evaluate(() => window.__signingProbe.calls);
  const run = (kind: Request = "v0", prior: boolean | "review" = false) => page.evaluate(([k, old]) => window.__signingProbe.run(k, old), [kind, prior] as const);
  const change = (kind: Change) => page.evaluate(async k => {
    await window.__signingProbe.change(k);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, kind);
  return {
    reads, endpoints, calls, change, run,
    holdPair() { wait = Promise.withResolvers<void>(); },
    resume() { wait?.resolve(); wait = undefined; },
    async verify() {
      expect(errors).toEqual([]);
      expect(blocked).toEqual([]);
      expect((await calls()).wrongKey).toBe(0);
      expect(reads.filter(x => x === endpoints[0])).toHaveLength(reads.length / 2);
    },
  };
}

test("ordinary legacy and v0 signing return the exact reviewed messages through the installed bridge", async ({ page }) => {
  const lab = await start(page);
  for (const version of ["legacy", "v0", "all"] as const) expect(await lab.run(version)).toBe("delivered");
  expect(await lab.calls()).toMatchObject({ prompts: 3, delivered: 3, signed: 4, sent: 0 });
  expect(lab.reads).toHaveLength(6);
  await lab.verify();
});

test("an account cycle retires the captured review before React renders and reopening starts a new intent", async ({ page }) => {
  const lab = await start(page);
  const beforeAndAfter = await page.evaluate(() => {
    const p = window.__signingProbe;
    p.remember();
    const valid = p.current();
    void p.change("cycle");
    return [valid, p.current()];
  });
  expect(beforeAndAfter).toEqual([true, false]);
  expect(await lab.run("v0", true)).toBe("session");
  expect(await lab.run("v0", "review")).toBe("session");
  expect(lab.reads).toHaveLength(0);
  expect((await lab.calls()).prompts).toBe(0);
  await page.evaluate(() => window.__signingProbe.reopen());
  await expect.poll(() => page.evaluate(() => window.__signingProbe.current())).toBe(true);
  expect(await lab.run("v0", "review")).toBe("delivered");
  expect(await lab.run("v0", true)).toBe("session");
  expect((await lab.calls()).prompts).toBe(1);
  await lab.verify();
});

for (const kind of ["cycle", "disconnect", "swap", "replaceSign", "chain", "uncapable"] as const) {
  test("an interruption while the pair waits never reaches the wallet, " + kind, async ({ page }) => {
    const lab = await start(page);
    lab.holdPair();
    const signed = lab.run(kind === "cycle" ? "all" : "v0");
    try {
      await expect.poll(() => lab.reads.length).toBe(2);
      await lab.change(kind);
    } finally { lab.resume(); }
    expect(await signed).toBe("session");
    expect(await lab.calls()).toMatchObject({ prompts: 0, delivered: 0, sent: 0 });
    await lab.verify();
  });
}

for (const kind of ["cycle", "disconnect", "swap", "legacySign"] as const) {
  test("a valid wallet response is ignored after " + kind, async ({ page }) => {
    const lab = await start(page);
    await page.evaluate(() => window.__signingProbe.hold());
    const signed = lab.run(kind === "cycle" ? "all" : "v0");
    await expect.poll(async () => (await lab.calls()).prompts).toBe(1);
    expect(await lab.run()).toBe("busy");
    await lab.change(kind);
    await page.evaluate(() => window.__signingProbe.release());
    expect(await signed).toBe("session");
    expect(await lab.calls()).toMatchObject({ prompts: 1, signed: kind === "cycle" ? 2 : 1, delivered: 0, sent: 0 });
    await lab.verify();
  });
}

for (const [kind, expected] of [
  ["chain", "walletNetwork"], ["accountChain", "walletNetwork"], ["malformed", "session"], ["absent", "session"],
  ["legacySign", "unsupported"], ["uncapable", "noSigner"],
] as const) {
  test("the selected account and actual signing declaration must support the request, " + kind, async ({ page }) => {
    const lab = await start(page);
    await lab.change(kind);
    const result = await lab.run();
    if (kind === "uncapable") expect(["unsupported", "noSigner"]).toContain(result);
    else expect(result).toBe(expected);
    expect(lab.reads).toHaveLength(0);
    expect((await lab.calls()).prompts).toBe(0);
    if (kind === "legacySign") {
      expect(await lab.run("all")).toBe("unsupported");
      expect(await lab.run("legacy")).toBe("delivered");
    }
    await lab.verify();
  });
}

test("a nonmaterial event and a send-only version change keep the sign-only review usable", async ({ page }) => {
  const lab = await start(page);
  await lab.change("unrelated");
  await lab.change("legacySend");
  expect(await page.evaluate(() => window.__signingProbe.current())).toBe(true);
  expect(await lab.run("send")).toBe("unsupported");
  expect(await lab.run("v0", "review")).toBe("delivered");
  expect(await lab.calls()).toMatchObject({ sent: 0, prompts: 1, delivered: 1 });
  await lab.verify();
});

test("a request already handed to sign-and-send is uncertain on account change and never repeated", async ({ page }) => {
  const lab = await start(page);
  await page.evaluate(() => window.__signingProbe.hold());
  const submitted = lab.run("send");
  await expect.poll(async () => (await lab.calls()).sent).toBe(1);
  await lab.change("cycle");
  await page.evaluate(() => window.__signingProbe.release());
  expect(await submitted).toBe("uncertain");
  await expect(page.getByTestId("signing-network")).toContainText("Check the transaction status");
  expect(await lab.calls()).toMatchObject({ sent: 1, delivered: 0, prompts: 0 });
  await lab.verify();
});

test("a long-lived composer can cancel only its active review and start another", async ({ page }) => {
  const lab = await start(page);
  await page.evaluate(() => {
    const p = window.__signingProbe;
    p.capture();
    p.hold();
  });
  const signed = lab.run("v0", "review");
  await expect.poll(async () => (await lab.calls()).prompts).toBe(1);
  expect(await page.evaluate(() => {
    const p = window.__signingProbe;
    p.cancel();
    p.release();
    return p.current();
  })).toBe(false);
  expect(await signed).toBe("session");
  expect((await lab.calls()).delivered).toBe(0);
  await page.evaluate(() => window.__signingProbe.capture());
  expect(await lab.run("v0", "review")).toBe("delivered");
  await lab.verify();
});

for (const operation of ["transaction", "reorder", "reopen"] as const) {
  test("an old request cannot survive a late " + operation, async ({ page }) => {
    const lab = await start(page);
    lab.holdPair();
    const signed = lab.run(operation === "reorder" ? "all" : "v0", operation === "reopen" && "review");
    try {
      await expect.poll(() => lab.reads.length).toBe(2);
      await page.evaluate(async action => {
        const p = window.__signingProbe;
        if (action === "transaction") p.changed();
        else if (action === "reorder") p.reorder();
        else p.reopen();
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }, operation);
    } finally { lab.resume(); }
    expect(await signed).toBe(operation === "reopen" ? "session" : "transaction");
    expect((await lab.calls()).prompts).toBe(0);
    if (operation === "reopen") expect(await lab.run("v0", "review")).toBe("delivered");
    await lab.verify();
  });
}
