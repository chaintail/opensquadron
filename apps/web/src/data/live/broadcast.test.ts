import "./runtime.ts";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Rpc, SendOptions, Sig, SignatureStatus } from "@opensquadron/contracts";
import { RpcError } from "@opensquadron/solana";
import type { BlockhashExpiryDecision } from "@opensquadron/solana";
import {
  BROADCAST_CONFIRM_TIMEOUT_MS,
  BROADCAST_EXPIRY_POLL_INTERVAL_MS,
  BROADCAST_POLL_INTERVAL_MS,
  BROADCAST_RESEND_INTERVAL_MS,
  BROADCAST_RPC_TIMEOUT_MS,
  broadcastTransaction,
  bytesToBase64,
  extractSignature,
  isDefinitePreflightRefusal,
  isSendMethodUnsupported,
} from "./broadcast.ts";

function makeSignedWireTx(): { bytes: Uint8Array; b64: string; sig: Sig } {
  const payer = Keypair.generate();
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: payer.publicKey, lamports: 1 })],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  tx.sign([payer]);
  const bytes = tx.serialize();
  const b64 = bytesToBase64(bytes);
  const sig = extractSignature(bytes);
  assert.ok(sig !== null);
  return { bytes, b64, sig };
}

interface ScriptedEndpointHandlers {
  send?: (attempt: number, txB64: string, options: SendOptions | undefined) => Promise<Sig>;
  status?: (poll: number, sigs: Sig[]) => Promise<(SignatureStatus | null)[]>;
}

function makeScriptedEndpoint(name: string, handlers: ScriptedEndpointHandlers = {}) {
  const sent: { txB64: string; options: SendOptions | undefined }[] = [];
  let statusPolls = 0;
  const rpc: Rpc = {
    endpoint: `https://${name}.test`,
    getAccount: async () => null,
    getAccounts: async () => [],
    readVerified: async (addrs) => ({
      accounts: addrs.map(() => null),
      read: { match: true, endpoints: ["https://primary.test", "https://secondary.test"], accounts: [] },
    }),
    getProgramAccounts: async () => [],
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 1_000,
      slot: 1_200,
    }),
    simulate: async () => ({ err: null, logs: [], slot: 1_200 }),
    send: async (txB64, options) => {
      sent.push({ txB64, options });
      if (handlers.send) return handlers.send(sent.length, txB64, options);
      return extractSignature(txB64) ?? "1".repeat(88);
    },
    getSignatureStatuses: async (sigs) => {
      statusPolls += 1;
      if (handlers.status) return handlers.status(statusPolls, sigs);
      return sigs.map(() => null);
    },
  };
  return { rpc, sent, statusPolls: () => statusPolls };
}

const VALID_EXPIRY = (blockHeight = 900, slot = 1_200): BlockhashExpiryDecision => ({
  state: "valid",
  blockHeight,
  heights: [blockHeight, blockHeight],
  slots: [slot, slot],
  endpoints: ["https://primary.test", "https://secondary.test"],
});

const EXPIRED_DECISION = (blockHeight = 1_005, slot = 1_300): BlockhashExpiryDecision => ({
  state: "expired",
  blockHeight,
  heights: [blockHeight, blockHeight + 1],
  slots: [slot, slot + 1],
  endpoints: ["https://primary.test", "https://secondary.test"],
});

test("broadcaster defaults match the sign flow timing constants", () => {
  assert.equal(BROADCAST_RESEND_INTERVAL_MS, 2_000);
  assert.equal(BROADCAST_CONFIRM_TIMEOUT_MS, 120_000);
  assert.equal(BROADCAST_POLL_INTERVAL_MS, 2_000);
  assert.equal(BROADCAST_EXPIRY_POLL_INTERVAL_MS, 4_000);
  assert.equal(BROADCAST_RPC_TIMEOUT_MS, 8_000);
});

test("dropped first send lands on re-send 3 with identical bytes on every send and ignored re-send errors counted", async () => {
  const tx = makeSignedWireTx();
  let clock = 0;
  let landed = false;

  const primary = makeScriptedEndpoint("primary", {
    send: async (attempt) => {
      if (attempt === 2) throw new RpcError(-32005, "Node is behind");
      if (attempt === 4) landed = true; // Initial send (1) + re-send 1 (2) + re-send 2 (3) + re-send 3 (4)
      return tx.sig;
    },
    status: async () => [landed ? { signature: tx.sig, slot: 1_210, err: null, confirmationStatus: "confirmed" } : null],
  });
  const secondary = makeScriptedEndpoint("secondary", {
    send: async (attempt) => {
      if (attempt === 3) throw new Error("HTTP 503 temporary outage");
      return tx.sig;
    },
    status: async () => [landed ? { signature: tx.sig, slot: 1_210, err: null, confirmationStatus: "confirmed" } : null],
  });

  const result = await broadcastTransaction({
    signed: tx.bytes,
    lastValidBlockHeight: 1_000,
    endpoints: [primary.rpc, secondary.rpc],
    checkBlockhashExpiry: async () => VALID_EXPIRY(),
    resendIntervalMs: 2_000,
    pollIntervalMs: 2_000,
    expiryPollIntervalMs: 4_000,
    confirmTimeoutMs: 120_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(result.state, "confirmed");
  assert.equal(result.signature, tx.sig);
  assert.equal(primary.sent.length, 4);
  assert.equal(secondary.sent.length, 4);
  assert.equal(result.stats.resendRounds, 3);
  assert.equal(result.stats.resendErrors, 2);
  assert.equal(result.stats.resendAccepted, 4);
  assert.equal(result.stats.sends, 8);
  // Every single send on both endpoints must carry the exact identical signed bytes.
  for (const call of [...primary.sent, ...secondary.sent]) {
    assert.equal(call.txB64, tx.b64);
    assert.equal(call.options?.maxRetries, 0);
  }
  assert.equal(primary.sent[0]!.options?.skipPreflight, undefined);
  assert.equal(primary.sent[1]!.options?.skipPreflight, true);
  assert.equal(secondary.sent[1]!.options?.skipPreflight, true);
});

test("primary refuses while secondary accepts, and secondary refusing sendTransaction is skipped on re-sends", async () => {
  const tx = makeSignedWireTx();

  // Case 1: primary refuses (-32002) while secondary accepts -> continues and confirms via secondary.
  {
    let clock = 0;
    let landed = false;
    const primary = makeScriptedEndpoint("primary", {
      send: async () => {
        throw new RpcError(-32002, "Transaction simulation failed: stale bank");
      },
      status: async () => [landed ? { signature: tx.sig, slot: 1_215, err: null, confirmationStatus: "confirmed" } : null],
    });
    const secondary = makeScriptedEndpoint("secondary", {
      send: async (attempt) => {
        if (attempt >= 2) landed = true;
        return tx.sig;
      },
      status: async () => [landed ? { signature: tx.sig, slot: 1_215, err: null, confirmationStatus: "confirmed" } : null],
    });

    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => VALID_EXPIRY(),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "confirmed");
    assert.equal(primary.sent.length, 2);
    assert.equal(secondary.sent.length, 2);
    assert.equal(result.stats.resendErrors, 1);
    assert.equal(result.stats.resendAccepted, 1);
  }

  // Case 2: secondary refuses sendTransaction (-32601) -> primary succeeds and secondary is skipped on all re-sends.
  {
    let clock = 0;
    let landed = false;
    const primary = makeScriptedEndpoint("primary", {
      send: async (attempt) => {
        if (attempt >= 3) landed = true;
        return tx.sig;
      },
      status: async () => [landed ? { signature: tx.sig, slot: 1_220, err: null, confirmationStatus: "confirmed" } : null],
    });
    const secondary = makeScriptedEndpoint("secondary", {
      send: async () => {
        throw new RpcError(-32601, "Method not allowed");
      },
      status: async () => [landed ? { signature: tx.sig, slot: 1_220, err: null, confirmationStatus: "confirmed" } : null],
    });

    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => VALID_EXPIRY(),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "confirmed");
    assert.equal(primary.sent.length, 3);
    assert.equal(secondary.sent.length, 1, "secondary refusing sendTransaction must not be called again");
    assert.equal(result.stats.secondaryUnsupported, true);
  }
});

test("all first sends fail: definite preflight refusal stops as notSent, while transient failures keep re-sending", async () => {
  const tx = makeSignedWireTx();
  assert.equal(isDefinitePreflightRefusal(new RpcError(-32002, "Transaction simulation failed: custom error")), true);
  assert.equal(isDefinitePreflightRefusal(new RpcError(-32002, "This transaction has already been processed")), false);
  assert.equal(isDefinitePreflightRefusal(new RpcError(-32002, "Blockhash not found")), false);
  assert.equal(isSendMethodUnsupported(new RpcError(-32601, "Method not found")), true);

  // Subcase A: primary -32002 + secondary -32601 -> notSent immediately with 0 re-sends.
  {
    const primary = makeScriptedEndpoint("primary", {
      send: async () => {
        throw new RpcError(-32002, "Transaction simulation failed: insufficient lamports");
      },
    });
    const secondary = makeScriptedEndpoint("secondary", {
      send: async () => {
        throw new RpcError(-32601, "Method not allowed");
      },
    });

    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => VALID_EXPIRY(),
    });

    assert.equal(result.state, "notSent");
    assert.match(result.message, /insufficient lamports/);
    assert.equal(primary.sent.length, 1);
    assert.equal(secondary.sent.length, 1);
    assert.equal(result.stats.resendRounds, 0);
  }

  // Subcase B: both fail transiently on round 1 -> NOT notSent; re-sends and lands on round 2.
  {
    let clock = 0;
    let landed = false;
    const primary = makeScriptedEndpoint("primary", {
      send: async (attempt) => {
        if (attempt === 1) throw new Error("network timeout");
        landed = true;
        return tx.sig;
      },
      status: async () => [landed ? { signature: tx.sig, slot: 1_230, err: null, confirmationStatus: "confirmed" } : null],
    });
    const secondary = makeScriptedEndpoint("secondary", {
      send: async (attempt) => {
        if (attempt === 1) throw new RpcError(-32002, "This transaction has already been processed");
        return tx.sig;
      },
      status: async () => [landed ? { signature: tx.sig, slot: 1_230, err: null, confirmationStatus: "confirmed" } : null],
    });

    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => VALID_EXPIRY(),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "confirmed");
    assert.equal(primary.sent.length, 2);
    assert.equal(secondary.sent.length, 2);
  }
});

test("confirmed at once finishes with zero re-sends", async () => {
  const tx = makeSignedWireTx();
  const status: SignatureStatus = { signature: tx.sig, slot: 1_201, err: null, confirmationStatus: "confirmed" };
  const primary = makeScriptedEndpoint("primary", { status: async () => [status] });
  const secondary = makeScriptedEndpoint("secondary", { status: async () => [status] });

  const result = await broadcastTransaction({
    signed: tx.bytes,
    lastValidBlockHeight: 1_000,
    endpoints: [primary.rpc, secondary.rpc],
    checkBlockhashExpiry: async () => VALID_EXPIRY(),
  });

  assert.equal(result.state, "confirmed");
  assert.equal(primary.sent.length, 1);
  assert.equal(secondary.sent.length, 1);
  assert.equal(result.stats.resendRounds, 0);
});

test("expired on both endpoints stops after final history recheck; boundary landing confirms instead", async () => {
  const tx = makeSignedWireTx();

  // Expired on both endpoints with empty recheck -> expired.
  {
    let clock = 0;
    const primary = makeScriptedEndpoint("primary");
    const secondary = makeScriptedEndpoint("secondary");
    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => (clock >= 4_000 ? EXPIRED_DECISION(1_005, 1_300) : VALID_EXPIRY()),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "expired");
    if (result.state === "expired") {
      assert.equal(result.blockHeight, 1_005);
      assert.equal(result.slot, 1_300);
    }
    assert.equal(primary.sent.length, 2);
    assert.equal(secondary.sent.length, 2);
  }

  // Landed at boundary: expired height triggers history recheck, which observes confirmed -> confirmed!
  {
    let clock = 0;
    let expiryChecked = false;
    const confirmed: SignatureStatus = { signature: tx.sig, slot: 1_299, err: null, confirmationStatus: "confirmed" };
    const primary = makeScriptedEndpoint("primary", { status: async () => [expiryChecked ? confirmed : null] });
    const secondary = makeScriptedEndpoint("secondary", { status: async () => [expiryChecked ? confirmed : null] });
    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => {
        expiryChecked = true;
        return EXPIRED_DECISION(1_005, 1_300);
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "confirmed");
  }
});

test("failed on chain stops at once with zero further re-sends", async () => {
  const tx = makeSignedWireTx();
  let clock = 0;
  const failed: SignatureStatus = {
    signature: tx.sig,
    slot: 1_205,
    err: '{"InstructionError":[0,{"Custom":6001}]}',
    confirmationStatus: "confirmed",
  };
  const primary = makeScriptedEndpoint("primary", { status: async () => [failed] });
  const secondary = makeScriptedEndpoint("secondary", { status: async () => [failed] });

  const result = await broadcastTransaction({
    signed: tx.bytes,
    lastValidBlockHeight: 1_000,
    endpoints: [primary.rpc, secondary.rpc],
    checkBlockhashExpiry: async () => VALID_EXPIRY(),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(result.state, "failed");
  if (result.state === "failed") assert.match(result.err, /6001/);
  assert.equal(primary.sent.length, 1);
  assert.equal(secondary.sent.length, 1);
  assert.equal(result.stats.resendRounds, 0);
});

test("cancelled via AbortSignal stops polling and re-sending at once", async () => {
  const tx = makeSignedWireTx();
  const abort = new AbortController();
  let clock = 0;
  const primary = makeScriptedEndpoint("primary");
  const secondary = makeScriptedEndpoint("secondary");

  const result = await broadcastTransaction({
    signed: tx.bytes,
    lastValidBlockHeight: 1_000,
    endpoints: [primary.rpc, secondary.rpc],
    checkBlockhashExpiry: async () => VALID_EXPIRY(),
    signal: abort.signal,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (clock >= 2_000) abort.abort();
    },
  });

  assert.equal(result.state, "cancelled");
  assert.equal(primary.sent.length, 1);
  assert.equal(secondary.sent.length, 1);
  assert.equal(result.stats.resendRounds, 0);
});

test("undecided at 120 s cap performs a final status and expiry check before returning undecided", async () => {
  const tx = makeSignedWireTx();

  // Still unseen and valid at the cap -> returns undecided after final check.
  {
    let clock = 0;
    let expiryCalls = 0;
    const primary = makeScriptedEndpoint("primary");
    const secondary = makeScriptedEndpoint("secondary");

    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => {
        expiryCalls += 1;
        return VALID_EXPIRY();
      },
      confirmTimeoutMs: 6_000,
      resendIntervalMs: 2_000,
      pollIntervalMs: 2_000,
      expiryPollIntervalMs: 4_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "undecided");
    assert.equal(result.signature, tx.sig);
    assert.ok(expiryCalls >= 3, `expected final expiry check at cap, got ${expiryCalls}`);
    assert.ok(primary.sent.every((s) => s.txB64 === tx.b64));
  }

  // Final check at the cap observes expiry -> returns expired instead of undecided.
  {
    let clock = 0;
    const primary = makeScriptedEndpoint("primary");
    const secondary = makeScriptedEndpoint("secondary");

    const result = await broadcastTransaction({
      signed: tx.bytes,
      lastValidBlockHeight: 1_000,
      endpoints: [primary.rpc, secondary.rpc],
      checkBlockhashExpiry: async () => (clock >= 6_000 ? EXPIRED_DECISION(1_010, 1_310) : VALID_EXPIRY()),
      confirmTimeoutMs: 6_000,
      resendIntervalMs: 2_000,
      pollIntervalMs: 2_000,
      expiryPollIntervalMs: 4_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });

    assert.equal(result.state, "expired");
  }
});

test("guard: no direct rpc.send( outside the shared broadcaster in apps/web/src", () => {
  const srcRoot = fileURLToPath(new URL("../../", import.meta.url));
  const broadcasterRel = "data/live/broadcast.ts";
  const violations: string[] = [];

  const isTestFile = (rel: string) =>
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel) || /(?:^|\/)(?:e2e|check|tests|testsupport)\//.test(rel);
  const isFixtureImpl = (rel: string) => /(?:^|\/)(?:fixture|dev)\//.test(rel);

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const rel = relative(srcRoot, full).replace(/\\/g, "/");
      if (rel === broadcasterRel || isTestFile(rel)) continue;

      const text = readFileSync(full, "utf8");
      const lines = text.split("\n");
      lines.forEach((line, idx) => {
        // Ignore single-line comments.
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        // Direct rpc.send( (or any RPC client variable calling .send() directly) is forbidden anywhere outside broadcast.ts.
        if (/\b(?:rpc|primarySender|secondarySender|ep|endpoint|client)\.send\s*\(/i.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${trimmed}`);
          return;
        }
        // In non-fixture product modules, any .send( call outside broadcast.ts (except sign/flow.ts calling SignEngine.send -> broadcaster) is forbidden.
        if (!isFixtureImpl(rel) && rel !== "features/sign/flow.ts" && /\.send\s*\(/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${trimmed}`);
        }
      });
    }
  };

  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Direct RPC send calls found outside ${broadcasterRel}:\n${violations.join("\n")}`,
  );
});
