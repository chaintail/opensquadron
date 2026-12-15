import assert from "node:assert/strict";
import test from "node:test";
import { checkEndpointPair, verificationEndpoint } from "../src/domains.ts";

test("verificationEndpoint rejects non-HTTP(S) protocols even on loopback", () => {
  assert.throws(() => verificationEndpoint("ftp://localhost:8899"), /HTTPS/);
  assert.throws(() => verificationEndpoint("ws://127.0.0.1:8899"), /HTTPS/);
  assert.equal(checkEndpointPair("ftp://localhost:8899", "ws://127.0.0.1:8899").ok, false);
  assert.equal(checkEndpointPair("http://127.0.0.1:8899", "http://localhost:8899").ok, true);
  assert.equal(checkEndpointPair("https://rpc.one.example", "https://rpc.two.example").ok, true);
});
