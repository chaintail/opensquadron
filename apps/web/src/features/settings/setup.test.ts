import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { PairResult } from "../../app/settings.ts";
import { memberDestination } from "../connect/memberSession.ts";
import { SLOT_GAP } from "./probe.ts";
import { readHelp, rpcHelp, serviceHelp, walletHelp } from "./setup.ts";

const first = "https://rpc.example.com/private-key?token=secret";
const second = "https://rpc.example.org/private-key?token=secret";
const pair: PairResult = { ok: true, pair: [first, second] };
const missing: PairResult = { ok: false, problem: "secondMissing", pair: [first, null] };
const ok = { ok: true, ms: 20, slot: 300, data: "AQ==" } as const;
const failed = { ok: false } as const;
const limited = { ...failed, limited: true };

test("only one named topic can open from a link", () => {
  for (const topic of ["setup", "access", "rpc", "server"]) {
    assert.equal(readHelp("?help=" + topic + "&address=other&test=1&serverUrl=other"), topic);
  }
  for (const query of ["", "?help=RPC", "?help=test", "?help=rpc&help=server", "?help=setup&help=setup", "?help=/connect"]) {
    assert.equal(readHelp(query), null);
  }
});

test("watch and wallet guidance never assumes membership", () => {
  assert.equal(walletHelp("none").action, "Connect or watch");
  assert.match(walletHelp("watch").detail, /wallet that has permission/);
  assert.match(walletHelp("wallet").detail, /Check Members in each squadron/);
});

test("only this app or its configured server permits member sign-in", () => {
  const app = "https://app.example.com";
  const configured = "https://member.example.com";
  for (const server of [app, configured]) assert.equal(memberDestination(app, server, configured).ok, true);
  for (const [url, status] of [
    ["", "No server set"],
    ["https://custom.example.org", "Custom server · Sign-in off"],
    ["http://custom.example.org", "Secure connection needed"],
  ] as const) {
    const result = memberDestination(app, url, configured);
    assert(!result.ok);
    assert.equal(serviceHelp({ state: "off", reason: result.reason }, pair).status, status);
  }
});

test("member prerequisites, wallet prompts and sign-in states stay separate from availability", () => {
  assert.equal(serviceHelp({ state: "idle", reason: undefined }, missing).status, "RPC setup needed");
  for (const [state, status] of [
    ["disconnected", "Wallet needed"], ["unsupported", "Message signing unavailable"],
    ["review", "Sign-in pending"], ["signing", "Sign-in pending"],
    ["idle", "Server set · Signed out"], ["active", "Signed in"],
  ] as const) assert.equal(serviceHelp({ state, reason: undefined }, pair).status, status);
  assert.match(serviceHelp({ state: "idle", reason: undefined }, pair).detail, /cannot confirm/);
});

test("rate limits identify the affected endpoint, including a second failure", () => {
  for (const [a, b, which] of [[limited, ok, 1], [ok, limited, 2], [failed, limited, 2]] as const) {
    const help = rpcHelp("Devnet", pair, [a, b]);
    assert.equal(help.edit, which);
    assert.match(help.detail, /Wait before testing again/);
    assert.match(help.detail, /Devnet/);
    assert(!JSON.stringify(help).includes("secret"));
    if (!a.ok && !b.ok) assert.match(help.detail, /other endpoint also failed/);
  }
  const both = rpcHelp("Devnet", pair, [limited, limited]);
  assert.equal(both.status, "Both providers rate limited");
  assert.equal(both.edit, undefined);
});

test("pair guidance follows the sample check without implying an authorization", () => {
  assert.equal(rpcHelp("Mainnet", missing).edit, 2);
  assert.equal(rpcHelp("Mainnet", pair).status, "Two providers set");
  assert.equal(rpcHelp("Mainnet", pair, [ok, failed]).edit, 2);
  assert.equal(rpcHelp("Mainnet", pair, [failed, ok]).edit, 1);
  assert.equal(rpcHelp("Mainnet", pair, [failed, failed]).status, "Both providers failed");
  const sample = rpcHelp("Mainnet", pair, [ok, { ...ok, slot: ok.slot + SLOT_GAP }]);
  assert.equal(sample.status, "Last test matched");
  assert.match(sample.detail, /one public account/);
  for (const probe of [{ ...ok, slot: ok.slot + SLOT_GAP + 1 }, { ...ok, data: "Ag==" }]) {
    assert.equal(rpcHelp("Mainnet", pair, [ok, probe]).status, "Providers disagree");
  }
});

test("refused browser access identifies the correct endpoint and preserves both failures", () => {
  const denied = { ...failed, denied: true };
  for (const [a, b, which] of [[denied, ok, 1], [ok, denied, 2], [denied, failed, 1], [limited, denied, 2]] as const) {
    const help = rpcHelp("Devnet", pair, [a, b]);
    assert.equal(help.edit, which);
    assert.equal(help.status, `Endpoint ${which} refused access`);
    assert.match(help.detail, /browser requests/);
    assert.match(help.detail, /Devnet/);
    if (b === failed) assert.match(help.detail, /Endpoint 2 also failed/);
    if (a === limited) assert.match(help.detail, /Endpoint 1 is rate limited/);
  }
  const both = rpcHelp("Mainnet", pair, [denied, denied]);
  assert.equal(both.status, "Both providers refused access");
  assert.equal(both.edit, undefined);
});

test("one endpoint can diagnose connectivity but can never establish a verified match", () => {
  const ready = rpcHelp("Mainnet", missing, undefined, ok);
  assert.equal(ready.status, "Endpoint 1 responded");
  assert.match(ready.detail, /second independent provider/);
  assert.equal(ready.edit, 2);
  for (const probe of [limited, failed, { ...failed, denied: true }]) {
    const result = rpcHelp("Mainnet", missing, undefined, probe);
    assert.equal(result.edit, 1);
    assert.match(result.status, /^Endpoint 1 (rate limited|failed|refused access)$/);
    assert.doesNotMatch(result.detail, /secret|private-key/);
  }
  assert.equal(rpcHelp("Mainnet", pair, undefined, ok).status, "Two providers set");
});
