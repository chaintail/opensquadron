import { test } from "node:test";
import assert from "node:assert/strict";
import { serverClient } from "./serverClient.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("status reads linked and the handle", async () => {
  const calls: string[] = [];
  const client = serverClient("https://api.example.org", async (url, init) => {
    calls.push(`${init?.method} ${url}`);
    return json({ linked: true, handle: "@crew" });
  });
  assert.deepEqual(await client.status(), { linked: true, handle: "@crew" });
  assert.deepEqual(calls, ["GET https://api.example.org/v1/notify/telegram"]);
});

test("a link needs an https bot address and a code", async () => {
  const ok = serverClient("https://api.example.org", async () => json({ code: "AB12", botUrl: "https://t.me/bot" }));
  assert.deepEqual(await ok.startLink(), { code: "AB12", botUrl: "https://t.me/bot" });
  const bad = serverClient("https://api.example.org", async () => json({ code: "AB12", botUrl: "javascript:alert(1)" }));
  await assert.rejects(bad.startLink());
});

test("no server and a refusal both fail the call", async () => {
  await assert.rejects(serverClient("", async () => json({})).status());
  await assert.rejects(serverClient("https://api.example.org", async () => json({}, 403)).sendTest());
});

test("a code is sent as one path segment", async () => {
  let seen = "";
  const client = serverClient("https://api.example.org", async (url) => {
    seen = url;
    return json({ linked: false });
  });
  await client.checkLink("a/b?c");
  assert.equal(seen, "https://api.example.org/v1/notify/telegram/link/a%2Fb%3Fc");
});

test("a server without the Telegram route reads as alerts off, other refusals still fail", async () => {
  assert.deepEqual(await serverClient("https://api.example.org", async () => json({}, 404)).status(), { linked: false, off: true });
  await assert.rejects(serverClient("https://api.example.org", async () => json({}, 502)).status());
});

test("a session for a different or unspecified wallet cannot expose a channel", async () => {
  for (const wallet of [undefined, "another"]) {
    const client = serverClient("https://api.example.org", async () => json({ linked: true, handle: "@crew", wallet }), {
      wallet: "current", signal: new AbortController().signal,
    });
    assert.deepEqual(await client.status(), { linked: false, off: true });
  }
});

test("invalid handles and links outside the Telegram bot are rejected", async () => {
  await assert.rejects(serverClient("https://api.example.org", async () => json({ linked: true, handle: "crew" })).status());
  for (const botUrl of ["https://example.org", "https://t.me.example.org/bot", "https://me@t.me/bot", "https://t.me/a/b", "https://t.me/bot?redirect=other"]) {
    const client = serverClient("https://api.example.org", async () => json({ code: "A234", botUrl }));
    await assert.rejects(client.startLink());
  }
});

test("a wallet switch cancels its transport before a later action can start", async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = serverClient("https://api.example.org", async (_url, init) => {
    calls++;
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    return json({ linked: false, wallet: "current" });
  }, { wallet: "current", signal: controller.signal });
  assert.deepEqual(await client.status(), { linked: false });
  controller.abort();
  await assert.rejects(client.unlink());
  assert.equal(calls, 1);
});
