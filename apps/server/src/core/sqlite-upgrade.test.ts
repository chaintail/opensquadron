/**
 * Gap #12: SQLite schema migration / upgrade over realistic pre-upgrade live data + backup compatibility.
 *
 * Constructs an on-disk pre-upgrade SQLite database containing:
 *   - Core v1 tables (`sessions`, `siws_nonces`, `rate_limits`) with live rows,
 *   - Pre-`submit_with` `mcp_confirm` plus live `mcp_oauth`, `mcp_grants`, `mcp_activity`, `mcp_auth_settings`,
 *   - Pre-`lock_expires_at`/`revision_count` `agent_pending_policies` plus live `agent_policies`,
 *     `agent_policy_promotions`, `agent_audit_events`, and `agent_profiles`,
 *   - Live notification & watcher tables (`notify_devices`, `notify_consent`, `notify_events`,
 *     `notify_event_time`, `notify_deliveries`, `watcher_proposals`).
 *
 * Boots every store (`Store`, `AgentHostStore`, `AuthStore`/`ConfirmCodeStore`, `NotificationStore` +
 * `ProposalWatcher`, and full `createApp`) twice for idempotency, asserts `PRAGMA integrity_check`,
 * `PRAGMA foreign_key_check`, preservation of every legacy row (legacy drafts default to `wallet`,
 * append-only triggers reject UPDATE/DELETE), and invokes `python3 ops/backups/snapshot.py backup`
 * and `verify` against the upgraded database with a throwaway RSA-3072 OpenSSL certificate.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as edSign } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import type { Notification, PushPayload } from "@opensquadron/contracts";
import { canonicalJson } from "@opensquadron/contracts/agentic";
import type { DraftRequest, McpPrincipal, Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { preparePolicy } from "@opensquadron/policy";
import { AgentHostStore } from "../agent-host/runner/store.ts";
import { ConfirmCodeStore } from "../mcp-host/auth/confirm.ts";
import { AuthStore, digest } from "../mcp-host/auth/store.ts";
import { NotificationStore, Notifier } from "../notify/index.ts";
import { ProposalWatcher } from "../watcher/watcher.ts";
import { createApp } from "./app.ts";
import { encodeBase58 } from "./base58.ts";
import { loadConfig } from "./config.ts";
import { Store } from "./store.ts";

const SNAPSHOT_SCRIPT = fileURLToPath(new URL("../../../../ops/backups/snapshot.py", import.meta.url));

function makeWallet() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const seed = Buffer.from(privateKey.export({ format: "jwk" }).d as string, "base64url");
  const keypair = Keypair.fromSeed(seed);
  return {
    keypair,
    address: keypair.publicKey.toBase58(),
    signMessage(message: string): string {
      return encodeBase58(edSign(null, Buffer.from(message, "utf8"), privateKey));
    },
  };
}

async function makeSignedPolicy(multisig: string, signer: ReturnType<typeof makeWallet>, version: number): Promise<Policy> {
  const body: PolicyBody = {
    version,
    monthlySpendUsd: "10000",
    minRunwayMonths: 6,
    maxSingleAssetPct: 40,
    maxExecutionDiscountBps: 300,
    maxProviderSpreadBps: 100,
    maxPoolImpactBps: 100,
    hedgeBandPct: [{ symbol: "SOL", min: 0, max: 100 }],
    maxLeverage: "3",
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap"] },
  };
  const { hash, message } = await preparePolicy(multisig, body);
  return { ...body, hash, signedBy: signer.address, sig: signer.signMessage(message) };
}

function generateBackupRecipientCert(dir: string): { certPath: string; keyPath: string; certSha256: string } {
  const certPath = join(dir, "backup-recipient.pem");
  const keyPath = join(dir, "backup-recipient.key");
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "rsa:3072", "-nodes",
      "-keyout", keyPath, "-out", certPath,
      "-subj", "/CN=opensquadron-upgrade-backup-test",
      "-days", "7",
    ],
    { stdio: "ignore" },
  );
  chmodSync(certPath, 0o644);
  chmodSync(keyPath, 0o600);
  const der = execFileSync("openssl", ["x509", "-in", certPath, "-outform", "DER"]);
  const certSha256 = createHash("sha256").update(der).digest("hex");
  return { certPath, keyPath, certSha256 };
}

test("Gap #12: pre-upgrade on-disk SQLite migrates idempotently across all stores, preserves legacy rows & triggers, and passes snapshot.py backup", { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "gap12-sqlite-upgrade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dbDir = join(root, "state");
  const scratchDir = join(root, "scratch");
  const archiveDir = join(root, "archive");
  const certDir = join(root, "certs");
  mkdirSync(dbDir, { mode: 0o700 });
  mkdirSync(scratchDir, { mode: 0o700 });
  mkdirSync(archiveDir, { mode: 0o700 });
  mkdirSync(certDir, { mode: 0o700 });

  const dbPath = join(dbDir, "opensquadron.sqlite");
  const now = 1_770_000_000_000;

  const member = makeWallet();
  const multisigAddr = Keypair.generate().publicKey.toBase58();
  const recipientAddr = Keypair.generate().publicKey.toBase58();

  const rawSessionToken = randomBytes(32).toString("base64url");
  const sessionTokenHash = createHash("sha256").update(rawSessionToken).digest("hex");
  const legacyNonce = "legacy-siws-nonce-001";

  const activePolicyV1 = await makeSignedPolicy(multisigAddr, member, 1);
  const pendingPolicyV2 = await makeSignedPolicy(multisigAddr, member, 2);
  const pendingExpiresAt = now + 86_400_000;

  const legacyDraftId = randomBytes(32).toString("base64url");
  const legacyConfirmCode = randomBytes(32).toString("base64url");
  const legacyDraftRequest: DraftRequest = {
    tool: "draft_transfer",
    args: { multisig: multisigAddr, to: recipientAddr, mint: "SOL", amount: "1.5" },
  };
  const legacyRequestCanonical = canonicalJson(legacyDraftRequest);
  const legacyGrantId = "grant-legacy-1";
  const legacyAccessTokenId = "at-legacy-1";
  const legacyJwks = { keys: [{ kty: "EC", crv: "P-256", x: "legacyX", y: "legacyY", d: "legacyD", use: "sig", alg: "ES256", kid: "legacy-kid" }] };

  const legacyDeviceId = "dev-legacy-telegram-1";
  const legacyEventKey = createHash("sha256").update("legacy-proposal-new-1").digest("hex");
  const legacyScope = createHash("sha256").update("telegram/123456").digest("hex");
  const legacyNotification: Notification = {
    dedupeKey: legacyEventKey,
    type: "proposal.new",
    title: "New proposal",
    body: "Proposal #1 created",
    link: `https://treasury.example/s/${multisigAddr}/p/1`,
    severity: "info",
  };
  const legacyPayload: PushPayload = {
    type: "proposal.new",
    multisig: multisigAddr,
    index: "1",
    title: "New proposal",
    body: "Proposal #1 created",
  };

  // 1. Seed a realistic pre-upgrade v1 database on disk (missing `mcp_confirm.submit_with` and
  //    missing `agent_pending_policies.lock_expires_at` / `revision_count`).
  const seed = new DatabaseSync(dbPath);
  try {
    seed.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      BEGIN IMMEDIATE;

      -- Core v1 schema
      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY, address TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX sessions_expiry ON sessions(expires_at);
      CREATE TABLE siws_nonces (
        address TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY(address, nonce)
      ) STRICT;
      CREATE INDEX nonces_expiry ON siws_nonces(expires_at);
      CREATE TABLE rate_limits (
        key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX rate_limits_expiry ON rate_limits(expires_at);

      -- Pre-upgrade MCP auth tables (mcp_confirm intentionally lacks submit_with)
      CREATE TABLE mcp_oauth (
        model TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL,
        expires_at INTEGER, uid TEXT, user_code TEXT, grant_id TEXT,
        PRIMARY KEY(model, id)
      ) STRICT;
      CREATE TABLE mcp_grants (id TEXT PRIMARY KEY, multisig TEXT NOT NULL) STRICT;
      CREATE TABLE mcp_activity (grant_id TEXT PRIMARY KEY, paired_at INTEGER NOT NULL, last_call INTEGER) STRICT;
      CREATE TABLE mcp_login (
        uid TEXT PRIMARY KEY, csrf_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
        address TEXT, message TEXT, multisig TEXT
      ) STRICT;
      CREATE TABLE mcp_confirm (
        id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, principal TEXT NOT NULL,
        mode TEXT NOT NULL, multisig TEXT NOT NULL, request TEXT NOT NULL,
        request_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE mcp_auth_settings (id TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;

      -- Pre-upgrade AgentHost tables (agent_pending_policies intentionally lacks lock_expires_at & revision_count)
      CREATE TABLE agent_audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        multisig TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('attempt', 'run')),
        run_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        status TEXT,
        breach_key TEXT,
        resolution TEXT,
        payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE agent_policies (
        multisig TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL,
        policy_json TEXT NOT NULL, stored_at INTEGER NOT NULL,
        PRIMARY KEY(multisig, version)
      ) STRICT;
      CREATE TABLE agent_policy_signatures (
        multisig TEXT NOT NULL, policy_hash TEXT NOT NULL, version INTEGER NOT NULL,
        signed_by TEXT NOT NULL, sig TEXT NOT NULL, stored_at INTEGER NOT NULL,
        PRIMARY KEY(multisig, policy_hash, signed_by)
      ) STRICT;
      CREATE TABLE agent_policy_promotions (
        multisig TEXT NOT NULL, version INTEGER NOT NULL, policy_hash TEXT NOT NULL,
        threshold_at_promotion INTEGER NOT NULL, signer_count INTEGER NOT NULL,
        signers_json TEXT NOT NULL, promoted_at INTEGER NOT NULL, promoted_by TEXT NOT NULL,
        PRIMARY KEY(multisig, version)
      ) STRICT;
      CREATE TABLE agent_pending_policies (
        multisig TEXT PRIMARY KEY,
        version INTEGER NOT NULL,
        hash TEXT NOT NULL,
        signed_by TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        stored_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE agent_profiles (
        multisig TEXT PRIMARY KEY, label TEXT NOT NULL, duties TEXT NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;

      -- Notifications & Watcher tables
      CREATE TABLE notify_devices (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, multisig TEXT NOT NULL,
        channel TEXT NOT NULL, target TEXT NOT NULL, events TEXT NOT NULL,
        UNIQUE(multisig, channel, target)
      ) STRICT;
      CREATE TABLE notify_events (
        key TEXT PRIMARY KEY, notification TEXT NOT NULL, payload TEXT NOT NULL
      ) STRICT;
      CREATE TABLE notify_deliveries (
        device_id TEXT NOT NULL REFERENCES notify_devices(id) ON DELETE CASCADE,
        event_key TEXT NOT NULL REFERENCES notify_events(key),
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL,
        claim TEXT, claimed_until INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(device_id, event_key)
      ) STRICT;
      CREATE TABLE notify_consent (
        device_id TEXT PRIMARY KEY REFERENCES notify_devices(id) ON DELETE CASCADE,
        scope TEXT NOT NULL, registered_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE notify_event_time (
        event_key TEXT PRIMARY KEY REFERENCES notify_events(key) ON DELETE CASCADE, queued_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE watcher_proposals (
        multisig TEXT NOT NULL, proposal_index TEXT NOT NULL, status TEXT NOT NULL,
        status_at INTEGER NOT NULL, slot INTEGER NOT NULL, PRIMARY KEY(multisig, proposal_index)
      ) STRICT;

      PRAGMA user_version=1;
      COMMIT;
    `);

    // Populate live pre-upgrade rows in every table.
    seed.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run(sessionTokenHash, member.address, now + 3_600_000);
    seed.prepare("INSERT INTO siws_nonces VALUES (?, ?, ?)").run(member.address, legacyNonce, now + 300_000);
    seed.prepare("INSERT INTO rate_limits VALUES (?, ?, ?)").run("public:203.0.113.9", 3, now + 60_000);

    seed.prepare("INSERT INTO mcp_oauth VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "Grant", legacyGrantId, JSON.stringify({ accountId: member.address, clientId: "client-legacy", iat: Math.floor(now / 1000) }),
      now + 86_400_000, null, null, legacyGrantId,
    );
    seed.prepare("INSERT INTO mcp_oauth VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "AccessToken", legacyAccessTokenId, JSON.stringify({ accountId: member.address, clientId: "client-legacy", grantId: legacyGrantId }),
      now + 900_000, null, null, legacyGrantId,
    );
    seed.prepare("INSERT INTO mcp_grants VALUES (?, ?)").run(legacyGrantId, multisigAddr);
    seed.prepare("INSERT INTO mcp_activity VALUES (?, ?, ?)").run(legacyGrantId, now - 10_000, now - 1_000);
    seed.prepare("INSERT INTO mcp_confirm VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      legacyDraftId, digest(legacyConfirmCode), member.address, "oauth", multisigAddr,
      legacyRequestCanonical, digest(legacyRequestCanonical), now + 180_000,
    );
    seed.prepare("INSERT INTO mcp_auth_settings VALUES ('jwks', ?)").run(JSON.stringify(legacyJwks));

    seed.prepare("INSERT INTO agent_policies VALUES (?, ?, ?, ?, ?)").run(
      multisigAddr, 1, activePolicyV1.hash, JSON.stringify(activePolicyV1), now - 50_000,
    );
    seed.prepare("INSERT INTO agent_policy_promotions VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      multisigAddr, 1, activePolicyV1.hash, 1, 1, JSON.stringify([member.address]), now - 50_000, member.address,
    );
    seed.prepare("INSERT INTO agent_pending_policies VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      multisigAddr, 2, pendingPolicyV2.hash, member.address, JSON.stringify(pendingPolicyV2), now - 5_000, pendingExpiresAt,
    );
    seed.prepare("INSERT INTO agent_audit_events(multisig, kind, run_id, at, status, breach_key, resolution, payload) VALUES (?, 'attempt', ?, ?, NULL, ?, NULL, ?)").run(
      multisigAddr, "run-20261213T000000Z-abcdef01", now - 20_000, "singleAsset:SOL",
      JSON.stringify({
        kind: "attempt",
        runId: "run-20261213T000000Z-abcdef01",
        multisig: multisigAddr,
        breachKey: "singleAsset:SOL",
        optionId: "swap.singleasset.sol",
        transactionIndex: "1",
        policyHash: activePolicyV1.hash,
        inputsHash: "b".repeat(64),
        at: now - 20_000,
      }),
    );
    seed.prepare("INSERT INTO agent_profiles VALUES (?, ?, ?, ?)").run(
      multisigAddr, "Legacy Agent", JSON.stringify(["watch", "briefing"]), now - 30_000,
    );

    seed.prepare("INSERT INTO notify_devices VALUES (?, ?, ?, ?, ?, ?)").run(
      legacyDeviceId, member.address, multisigAddr, "telegram", "12345678", JSON.stringify(["proposal.new"]),
    );
    seed.prepare("INSERT INTO notify_consent VALUES (?, ?, ?)").run(legacyDeviceId, legacyScope, now - 40_000);
    seed.prepare("INSERT INTO notify_events VALUES (?, ?, ?)").run(
      legacyEventKey, JSON.stringify(legacyNotification), JSON.stringify(legacyPayload),
    );
    seed.prepare("INSERT INTO notify_event_time VALUES (?, ?)").run(legacyEventKey, now - 10_000);
    seed.prepare("INSERT INTO notify_deliveries(device_id, event_key, attempts, next_at, delivered) VALUES (?, ?, 0, ?, 0)").run(
      legacyDeviceId, legacyEventKey, now - 5_000,
    );
    seed.prepare("INSERT INTO watcher_proposals VALUES (?, ?, ?, ?, ?)").run(
      multisigAddr, "1", "active", now - 10_000, 123_456,
    );
  } finally {
    seed.close();
  }
  chmodSync(dbPath, 0o600);

  // 2. Boot all stores TWICE (idempotency check).
  for (let boot = 1; boot <= 2; boot++) {
    const coreStore = new Store(dbPath);
    try {
      const agentStore = new AgentHostStore(coreStore.db);
      const authStore = new AuthStore(coreStore.db, () => now);
      const notifyStore = new NotificationStore(coreStore.db);
      const watcher = new ProposalWatcher({
        store: notifyStore,
        source: async () => [],
        notifier: new Notifier(notifyStore, () => undefined, () => now),
        webOrigin: "https://treasury.example",
        now: () => now,
      });

      // Confirm integrity & FK checks pass on every boot.
      const integrity = (coreStore.db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[])
        .map((r) => r.integrity_check);
      assert.deepEqual(integrity, ["ok"], `Boot #${boot} integrity_check failed`);
      assert.deepEqual(coreStore.db.prepare("PRAGMA foreign_key_check").all(), [], `Boot #${boot} foreign_key_check failed`);
      assert.equal(coreStore.db.prepare("PRAGMA user_version").get()?.user_version, 1);

      // Confirm migrated columns exist.
      const confirmCols = new Set(
        (coreStore.db.prepare("PRAGMA table_info(mcp_confirm)").all() as { name: string }[]).map((c) => c.name),
      );
      assert.ok(confirmCols.has("submit_with"));
      const pendingCols = new Set(
        (coreStore.db.prepare("PRAGMA table_info(agent_pending_policies)").all() as { name: string }[]).map((c) => c.name),
      );
      assert.ok(pendingCols.has("lock_expires_at"));
      assert.ok(pendingCols.has("revision_count"));

      // Verify legacy rows across every store.
      assert.equal(coreStore.session(rawSessionToken, now)?.address, member.address);
      assert.equal(coreStore.hasNonce(member.address, legacyNonce), true);
      assert.equal(agentStore.getActivePolicy(multisigAddr)?.hash, activePolicyV1.hash);
      const pending = agentStore.getPendingPolicy(multisigAddr, now);
      assert.ok(pending);
      assert.equal(pending.policy.version, 2);
      assert.equal(pending.policy.hash, pendingPolicyV2.hash);
      assert.equal(pending.lockExpiresAt, pendingExpiresAt);
      assert.equal(pending.revisionCount, 0);
      assert.equal(agentStore.readEvents(multisigAddr).length, 1);

      assert.deepEqual(authStore.jwks(), legacyJwks);
      assert.ok(await authStore.adapter("AccessToken").find(legacyAccessTokenId));
      assert.equal(
        coreStore.db.prepare("SELECT submit_with FROM mcp_confirm WHERE id = ?").get(legacyDraftId)?.submit_with,
        "wallet",
      );

      assert.equal(notifyStore.device(legacyDeviceId)?.target, "12345678");
      assert.equal(notifyStore.pending(now, 10).length, 1);
      assert.equal(notifyStore.observation(multisigAddr, "1")?.slot, 123_456);
      assert.ok(watcher);

      // Append-only triggers on agent tables must reject UPDATE and DELETE.
      assert.throws(
        () => coreStore.db.prepare("UPDATE agent_audit_events SET breach_key = 'tampered' WHERE multisig = ?").run(multisigAddr),
        /append-only/,
      );
      assert.throws(
        () => coreStore.db.prepare("DELETE FROM agent_audit_events WHERE multisig = ?").run(multisigAddr),
        /append-only/,
      );
      assert.throws(
        () => coreStore.db.prepare("UPDATE agent_policies SET hash = 'tampered' WHERE multisig = ?").run(multisigAddr),
        /append-only/,
      );
      assert.throws(
        () => coreStore.db.prepare("DELETE FROM agent_policies WHERE multisig = ?").run(multisigAddr),
        /append-only/,
      );
    } finally {
      coreStore.close();
    }
  }

  // 3. Boot full `createApp` twice over the upgraded DB and confirm legacy draft consumes as wallet-only.
  const appConfig = loadConfig({
    PORT: "38099",
    DATABASE_PATH: dbPath,
    SIWS_ORIGIN: "https://treasury.example",
    RPC_URL: "http://127.0.0.1:9/",
  });
  for (let i = 0; i < 2; i++) {
    const runtime = await createApp(appConfig, { routesDirectory: join(root, "no-routes"), now: () => now });
    try {
      assert.equal(runtime.core.store.session(rawSessionToken, now)?.address, member.address);
      if (i === 1) {
        const confirmStore = new ConfirmCodeStore(new AuthStore(runtime.core.store.db, () => now));
        const principal: McpPrincipal = { key: member.address, scopes: ["read", "write"], mode: "oauth" };
        const consumed = confirmStore.consumeDetails(principal, {
          multisig: multisigAddr,
          draftId: legacyDraftId,
          confirmCode: legacyConfirmCode,
        });
        assert.equal(consumed.useAgent, false, "Legacy pre-submit_with draft must remain wallet-only");
        assert.deepEqual(consumed.request, legacyDraftRequest);
      }
    } finally {
      await runtime.close();
    }
  }

  // 4. Verify unsupported schema user_version is refused cleanly.
  const badDbPath = join(root, "bad-version.sqlite");
  const badSeed = new DatabaseSync(badDbPath);
  badSeed.exec("PRAGMA user_version=2;");
  badSeed.close();
  chmodSync(badDbPath, 0o600);
  assert.throws(() => new Store(badDbPath), /Unsupported database schema version/);

  // 5. Invoke real `python3 ops/backups/snapshot.py backup` AND `verify` against the upgraded DB.
  const { certPath, keyPath, certSha256 } = generateBackupRecipientCert(certDir);
  const archivePath = join(archiveDir, "upgraded-backup.cms");

  const backupOut = execFileSync(
    "python3",
    [
      SNAPSHOT_SCRIPT,
      "backup",
      "--database", dbPath,
      "--scratch", scratchDir,
      "--archive", archivePath,
      "--recipient", certPath,
      "--recipient-sha256", certSha256,
    ],
    { encoding: "utf8" },
  );
  const backupReport = JSON.parse(backupOut.trim()) as {
    ok: boolean;
    action: string;
    sqliteSchema: number;
    archiveSha256: string;
    databaseSha256: string;
    databaseBytes: number;
  };
  assert.equal(backupReport.ok, true, backupOut);
  assert.equal(backupReport.action, "backup");
  assert.equal(backupReport.sqliteSchema, 1);
  assert.ok(backupReport.databaseBytes > 0);

  const verifyOut = execFileSync(
    "python3",
    [
      SNAPSHOT_SCRIPT,
      "verify",
      "--archive", archivePath,
      "--recipient", certPath,
      "--recipient-sha256", certSha256,
      "--key", keyPath,
      "--archive-sha256", backupReport.archiveSha256,
      "--database-sha256", backupReport.databaseSha256,
      "--scratch", scratchDir,
    ],
    { encoding: "utf8" },
  );
  const verifyReport = JSON.parse(verifyOut.trim()) as {
    ok: boolean;
    action: string;
    databaseSha256: string;
  };
  assert.equal(verifyReport.ok, true, verifyOut);
  assert.equal(verifyReport.action, "verify");
  assert.equal(verifyReport.databaseSha256, backupReport.databaseSha256);
});
