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
