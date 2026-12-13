import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { APP, grant, outcome, publicKey, reviewer, siteDocument, siteOrigin, unsigned } from "../companion/policy.mjs";

const manifest = JSON.parse(readFileSync(new URL("../companion/manifest.json", import.meta.url)));
const id = "bchnjafljcaeaampbhabfhmgknfhflmp";
const address = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a";
const origin = "https://trade.example.test";

test("only a user-selected tab is eligible, without storage or host permissions", () => {
  const bytes = Buffer.from(manifest.key, "base64");
  const actual = createHash("sha256").update(bytes).digest("hex").slice(0, 32).replace(/./g, (s) => String.fromCharCode(97 + parseInt(s, 16)));
  assert.equal(actual, id);
  assert.deepEqual(manifest.permissions, ["activeTab", "scripting"]);
  assert.deepEqual(manifest.externally_connectable, { matches: [APP + "/*"] });
  for (const key of ["content_scripts", "web_accessible_resources", "host_permissions", "optional_host_permissions"]) {
    assert.equal(key in manifest, false);
  }
});
test("the reviewer belongs to the exact top-level Apps page in a browser document", () => {
  const caller = { tab: { id: 1 }, frameId: 0, documentId: "a", origin: APP, url: APP + "/s/" + address + "/apps" };
  assert.ok(reviewer(caller));
  for (const changed of [
    { url: APP + "/s/" + address + "/import" }, { frameId: 2 }, { origin }, { documentId: "" }, { tab: null },
    { url: caller.url.replace(APP, origin) }, { id }, { url: caller.url.replace(address, "1".repeat(44)) },
  ]) assert.equal(reviewer({ ...caller, ...changed }), false);
});
test("public key validation is exact and vault index is bounded", () => {
  assert.deepEqual(publicKey("1".repeat(32)), Array(32).fill(0));
  assert.equal(publicKey(address).length, 32);
  for (const bad of ["1".repeat(31), "1".repeat(33), "1" + address, "x".repeat(44), "x\n", 4, {}, null]) assert.equal(publicKey(bad), null);
  for (const index of [0, 1, 255]) assert.equal(grant({ address, origin, index }).index, index);
  for (const index of ["0", 256, -1, 0.1, null]) assert.equal(grant({ address, origin, index }), null);
});
test("no credentials, opaque URLs, reviewer host, numeric hosts, paths, local names or non-HTTPS", () => {
  assert.equal(siteOrigin(origin + "/"), origin);
  for (const value of [APP, "http://example.test", "https://example.test:999", "https://user@example.test", "https://localhost",
    "https://127.0.0.1", "https://example.test/extra", origin + "?x=1", origin + "#note", "file:///tmp", "data:,test", " https://example.test"]) {
    assert.equal(siteOrigin(value), null, value);
  }
});
test("consent belongs to one tab, origin, extension and top-level document", () => {
  const s = { siteId: 7, grant: grant({ origin, address, index: 1 }) };
  const sender = { tab: { id: 7 }, id, origin, url: origin + "/swap", frameId: 0, documentId: "doc" };
  assert.ok(siteDocument(sender, s, id));
  for (const changed of [{ id: "b" }, { tab: { id: 8 } }, { origin: APP }, { url: APP }, { documentId: "" }, { frameId: 3 }]) {
    assert.equal(siteDocument({ ...sender, ...changed }, s, id), false);
  }
});
test("the transport accepts only a single empty signature slot and supported message versions", () => {
  const wire = Buffer.alloc(166);
  wire[0] = 1; wire[65] = 1;
  assert.ok(unsigned(wire.toString("base64")));
  wire[65] = 128; wire[66] = 1;
  assert.ok(unsigned(wire.toString("base64")));
  for (const [offset, value] of [[1, 2], [64, 1], [0, 2], [65, 129], [66, 2]]) {
    const altered = Buffer.from(wire); altered[offset] = value;
    assert.equal(unsigned(altered.toString("base64")), false);
  }
  for (const bad of ["", "x".repeat(1650), "a", wire.toString("base64") + "\n", null]) assert.equal(unsigned(bad), false);
});
test("only a proposal status and exact u64 index leave the review", () => {
  for (const status of ["submitted", "pending"]) {
    const result = { status, index: "18446744073709551615" };
    assert.deepEqual(outcome({ ...result, signature: "do not forward" }), result);
  }
  for (const index of [1, "0", "01", "1.0", "-1", "18446744073709551616"]) assert.equal(outcome({ status: "submitted", index }), null);
  assert.equal(outcome({ status: "executed", index: "1" }), null);
});
