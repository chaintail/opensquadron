import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { LlmChoiceInput, LlmProvider } from "@opensquadron/contracts/agentic";
import { chooseOption, createRuleProvider, renderTemplate, ruleChoice } from "./index.ts";
import { createAnthropicProvider, createLlmProvider, createOpenAiCompatibleProvider } from "./server.ts";

const input: LlmChoiceInput = {
  facts: { breach: "singleAsset:SOL" },
  options: [
    { id: "swap-sol-usdc", summary: "Swap 40 SOL to USDC" },
    { id: "hedge-sol", summary: "Open a SOL short" },
  ],
};

function fake(reply: unknown): LlmProvider {
  return { choose: () => Promise.resolve(reply as never), write: () => Promise.resolve("text") };
}

// ---- rule mode (provider none) ----

test("rule mode needs no key and picks the first option", async () => {
  const p = createRuleProvider();
  assert.equal(p.providerId, "none");
  const c = await p.choose(input);
  assert.equal(c.id, "swap-sol-usdc");
  assert.match(c.reason, /Rule order/);
  assert.match(c.reason, /Swap 40 SOL to USDC/);
  assert.ok(c.reason.length <= 1000);
});

test("rule mode with no option throws; chooseOption returns null", async () => {
  assert.throws(() => ruleChoice({ facts: {}, options: [] }));
  assert.equal(await chooseOption(createRuleProvider(), { facts: {}, options: [] }), null);
});

test("chooseOption on rule mode records by rule", async () => {
  const c = await chooseOption(createRuleProvider(), input);
  assert.deepEqual(c && { id: c.id, by: c.by }, { id: "swap-sol-usdc", by: "rule" });
  assert.equal(c?.model, undefined);
});

test("templates are deterministic and copy figures as written", async () => {
  const facts = { nav: "1234.50", changes: ["SOL +2.10%", "USDC 0.00%"], pending: { count: 2, ids: ["a", "b"] } };
  const a = await createRuleProvider().write("briefing", facts);
  assert.equal(a, renderTemplate("briefing", facts));
  assert.equal(a, await createRuleProvider().write("briefing", facts));
  assert.match(a, /^Briefing\n/);
  assert.match(a, /nav\n1234\.50/);
  assert.match(a, /- SOL \+2\.10%/);
  assert.match(a, /- count: 2/);
  assert.match(renderTemplate("audit", "clean"), /^Audit\n\nclean$/);
  assert.match(renderTemplate("audit", [{ check: "memo", ok: true }]), /- check: memo/);
});

// ---- contract test with a fake provider ----

test("a fake provider naming an offered id is used, by model", async () => {
  const c = await chooseOption(fake({ id: "hedge-sol", reason: "Cheaper to unwind" }), input);
  assert.deepEqual(c, { id: "hedge-sol", by: "model", reason: "Cheaper to unwind" });
});

test("a provider that returns an unknown option id is ignored and rule order applies", async () => {
  const c = await chooseOption(fake({ id: "drain-everything", reason: "trust me" }), input);
  assert.equal(c?.id, "swap-sol-usdc");
  assert.equal(c?.by, "rule");
});

test("unusable replies and failures fall back to rule order", async () => {
  for (const reply of [null, undefined, "hedge-sol", {}, { id: "hedge-sol" }, { id: "hedge-sol", reason: "" }, { id: 7, reason: "x" }]) {
    const c = await chooseOption(fake(reply), input);
    assert.equal(c?.by, "rule");
    assert.equal(c?.id, "swap-sol-usdc");
  }
  const throwing: LlmProvider = { choose: () => Promise.reject(new Error("down")), write: () => Promise.reject(new Error("down")) };
  assert.equal((await chooseOption(throwing, input))?.by, "rule");
});

// ---- providers against a local fake server ----

interface Seen {
  url: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

async function withServer(
  respond: (seen: Seen) => { status?: number; body: unknown },
  run: (baseUrl: string, seen: Seen[]) => Promise<void>,
): Promise<void> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d: Buffer) => (raw += d.toString()));
    req.on("end", () => {
      const s: Seen = { url: req.url ?? "", headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> };
      seen.push(s);
      const r = respond(s);
      res.writeHead(r.status ?? 200, { "content-type": "application/json" });
      res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen);
  } finally {
    await new Promise<void>((ok) => server.close(() => ok()));
  }
}

const oa = (content: string) => ({ choices: [{ message: { role: "assistant", content } }] });
const an = (text: string) => ({ content: [{ type: "text", text }] });

test("openai-compatible: local server without a key, options sent as id and summary", async () => {
  await withServer(
    () => ({ body: oa('```json\n{"id":"hedge-sol","reason":"Keeps the stable balance"}\n```') }),
    async (base, seen) => {
      const p = createOpenAiCompatibleProvider({ baseUrl: `${base}/v1/`, model: "local-model" });
      const c = await chooseOption(p, input);
      assert.deepEqual(c, { id: "hedge-sol", by: "model", reason: "Keeps the stable balance", model: "local-model" });
      assert.equal(seen[0]?.url, "/v1/chat/completions");
      assert.equal(seen[0]?.headers.authorization, undefined);
      assert.equal(seen[0]?.body.model, "local-model");
      const user = JSON.stringify(seen[0]?.body.messages);
      assert.match(user, /hedge-sol: Open a SOL short/);
      assert.match(user, /Do not compute, change or propose any amount/);
    },
  );
});

test("openai-compatible: a key is sent as a bearer token", async () => {
  await withServer(
    () => ({ body: oa("A short note.") }),
    async (base, seen) => {
      const p = createOpenAiCompatibleProvider({ baseUrl: base, model: "m", apiKey: "k-test" });
      assert.equal(await p.write("briefing", { nav: "1.00" }), "A short note.");
      assert.equal(seen[0]?.headers.authorization, "Bearer k-test");
      assert.equal(seen[0]?.url, "/chat/completions");
    },
  );
});

test("openai-compatible: an unknown id from the server is ignored, rule order applies", async () => {
  await withServer(
    () => ({ body: oa('{"id":"not-offered","reason":"x"}') }),
    async (base) => {
      const c = await chooseOption(createOpenAiCompatibleProvider({ baseUrl: base, model: "m" }), input);
      assert.equal(c?.by, "rule");
      assert.equal(c?.id, "swap-sol-usdc");
    },
  );
});

test("openai-compatible: server error and non-JSON text fall back to rule order", async () => {
  await withServer(
    () => ({ status: 500, body: "boom" }),
    async (base) => {
      const p = createOpenAiCompatibleProvider({ baseUrl: base, model: "m", apiKey: "k-secret" });
      await assert.rejects(p.choose(input), (e: Error) => /HTTP 500/.test(e.message) && !e.message.includes("k-secret"));
      assert.equal((await chooseOption(p, input))?.by, "rule");
    },
  );
  await withServer(
    () => ({ body: oa("I would pick the hedge.") }),
    async (base) => {
      assert.equal((await chooseOption(createOpenAiCompatibleProvider({ baseUrl: base, model: "m" }), input))?.by, "rule");
    },
  );
});

test("openai-compatible: a request that times out falls back to rule order", async () => {
  const server = createServer(() => {
    // never answers
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const p = createOpenAiCompatibleProvider({ baseUrl: base, model: "m", timeoutMs: 100 });
    assert.equal((await chooseOption(p, input))?.by, "rule");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
  }
});

test("anthropic: messages request with key and version headers", async () => {
  await withServer(
    () => ({ body: an('{"id":"swap-sol-usdc","reason":"Smallest change"}') }),
    async (base, seen) => {
      const p = createAnthropicProvider({ apiKey: "k-test", model: "m1", baseUrl: base });
      const c = await chooseOption(p, input);
      assert.deepEqual(c, { id: "swap-sol-usdc", by: "model", reason: "Smallest change", model: "m1" });
      assert.equal(seen[0]?.url, "/v1/messages");
      assert.equal(seen[0]?.headers["x-api-key"], "k-test");
      assert.equal(seen[0]?.headers["anthropic-version"], "2023-06-01");
      assert.equal(typeof seen[0]?.body.system, "string");
    },
  );
  assert.throws(() => createAnthropicProvider({ apiKey: "", model: "m" }));
});

test("anthropic: reply without text is an error and rule order applies", async () => {
  await withServer(
    () => ({ body: { content: [] } }),
    async (base) => {
      const p = createAnthropicProvider({ apiKey: "k", model: "m", baseUrl: base });
      await assert.rejects(p.write("audit", {}));
      assert.equal((await chooseOption(p, input))?.by, "rule");
    },
  );
});

test("createLlmProvider: none is rule mode; a model that fails to write falls back to the template", async () => {
  assert.equal(createLlmProvider({ provider: "none" }).providerId, "none");
  await withServer(
    () => ({ status: 503, body: "down" }),
    async (base) => {
      const p = createLlmProvider({ provider: "openai-compatible", baseUrl: base, model: "m" });
      assert.equal(await p.write("audit", { verdict: "clear" }), renderTemplate("audit", { verdict: "clear" }));
    },
  );
});
