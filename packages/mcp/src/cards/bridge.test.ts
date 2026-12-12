import { test } from "node:test";
import assert from "node:assert/strict";
import { connectFrame } from "./client/bridge.ts";

type Envelope = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; jsonrpc?: string };

function host(t: import("node:test").TestContext) {
  const writes: { message: Envelope; origin: string }[] = [];
  const parent = { postMessage(message: Envelope, origin: string) { writes.push({ message, origin }); } };
  const events = new EventTarget();
  const local = {
    parent, setTimeout, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  const prior = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: local, configurable: true });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, "window", prior);
    else Reflect.deleteProperty(globalThis, "window");
  });
  function send(message: Envelope, origin = "https://host.example", source: object = parent) {
    events.dispatchEvent(Object.assign(new Event("message"), { data: { jsonrpc: "2.0", ...message }, source, origin }));
  }
  const view = connectFrame(() => {})!;
  const init = writes[0]!.message;
  assert.equal(init.method, "ui/initialize");
  assert.equal(init.params?.protocolVersion, "2026-01-26");
  const open = async (capabilities: object) => {
    send({ id: init.id, result: { protocolVersion: "2026-01-26", hostCapabilities: capabilities, hostContext: { theme: "dark" } } });
    await Promise.resolve();
    assert.equal(writes[1]!.message.method, "ui/notifications/initialized");
    assert.equal(writes[1]!.origin, "https://host.example");
    assert.equal(view.theme, "dark");
  };
  return { view, writes, send, open };
}

test("a frame accepts complete results only from its initialized parent, and clears state at teardown", async t => {
  const { view, writes, send, open } = host(t);
  const params = { structuredContent: { kind: "draft" }, _meta: { private: true } };
  const result = { method: "ui/notifications/tool-result", params };
  send(result);
  assert.equal(view.toolOutput, undefined);
  await open({ serverTools: {}, openLinks: {} });
  send(result, "https://other.example");
  send(result, "https://host.example", {});
  assert.equal(view.toolOutput, undefined);
  send(result);
  assert.deepEqual(view.toolOutput, params.structuredContent);
  assert.deepEqual(view.toolResponseMetadata, params._meta);
  const pending = view.callTool!("submit_proposal", { draftId: "example" });
  const last = writes.at(-1)!;
  assert.equal(last.origin, "https://host.example");
  assert.equal(last.message.method, "tools/call");
  send({ id: last.message.id, result: { ok: true } });
  assert.deepEqual(await pending, { ok: true });
  const interrupted = view.callTool!("submit_proposal", {});
  send({ method: "ui/resource-teardown", id: 81 });
  await assert.rejects(interrupted);
  assert.equal(writes.at(-1)?.message.id, 81);
  send(result);
  assert.equal(view.toolOutput, null);
  assert.equal(view.toolResponseMetadata, null);
});

test("no tool or link bridge without the corresponding host capability", async t => {
  const { view, send, open } = host(t);
  await open({});
  assert.equal(view.callTool, undefined);
  assert.equal(view.openExternal, undefined);
  send({ method: "ui/notifications/tool-result", params: { structuredContent: { kind: "proposal" } } });
  send({ method: "ui/notifications/tool-cancelled", params: {} });
  assert.equal(view.toolOutput, null);
  send({ method: "ui/resource-teardown", id: 2 });
});
