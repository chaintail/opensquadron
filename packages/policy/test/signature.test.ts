import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PENDING_POLICY_TTL_MS,
  MAX_PENDING_POLICY_AUTHOR_REVISIONS,
  MAX_POLICY_VERSION,
  assertPolicy,
  canReplacePendingPolicy,
  checkPolicy,
  checkPolicyThreshold,
  policyHash,
  policyShapeProblems,
  PolicyRefusedError,
  preparePolicy,
  verifyMessageSignature,
} from "../src/index.ts";
import type { PolicyRefusalCode } from "../src/index.ts";
import { body, fixturePolicy, fixtureSnapshot, MULTISIG, newKey, signedPolicy, signText, snapshotWith } from "./helpers.ts";

test("the contracts fixture policy hash is recomputed exactly", async () => {
  assert.equal(await policyHash(fixturePolicy), fixturePolicy.hash);
});

test("the contracts fixture policy is refused: its signature does not verify", async () => {
  const r = await checkPolicy(fixturePolicy, { multisig: MULTISIG, snapshot: fixtureSnapshot });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.code === "BAD_SIGNATURE" && r.status === 403);
});

test("a policy signed by a human member is accepted", async () => {
  const key = newKey();
  const p = await signedPolicy(key);
  const r = await checkPolicy(p, { multisig: MULTISIG, snapshot: snapshotWith(key), previous: { version: 2 } });
  assert.deepEqual(r, { ok: true, policy: p });
  assert.equal(await assertPolicy(p, { multisig: MULTISIG, snapshot: snapshotWith(key) }), p);
});

test("preparePolicy gives the hash and the exact text the wallet signs", async () => {
  const { hash, message } = await preparePolicy(MULTISIG, body());
  assert.equal(hash, fixturePolicy.hash);
  assert.equal(message, `OpenSquadron policy\nmultisig: ${MULTISIG}\nversion: 3\nhash: ${fixturePolicy.hash}`);
});

const OTHER_MULTISIG = "DYZrDF9yTNMUnRhJvv9nWxqvaYXbYMV2RJUZLgKNdzir";

const refusals: { name: string; code: PolicyRefusalCode; status: number; build: () => Promise<{ policy: unknown; multisig?: string; snapshotFor?: "signer" | "fixture" | "agent"; previous?: number }> }[] = [
  {
    name: "a signature by another key",
    code: "BAD_SIGNATURE", status: 403,
    build: async () => {
      const signer = newKey();
      const p = await signedPolicy(signer);
      return { policy: { ...p, sig: signText(newKey(), "OpenSquadron policy") }, snapshotFor: "signer" };
    },
  },
  {
    name: "a signature over a different version",
    code: "BAD_SIGNATURE", status: 403,
    build: async () => {
      const signer = newKey();
      const p = await signedPolicy(signer, body({ version: 4 }));
      const old = await signedPolicy(signer, body({ version: 3 }));
      return { policy: { ...p, sig: old.sig }, snapshotFor: "signer" };
    },
  },
  {
    name: "a policy signed for another squadron (replay)",
    code: "BAD_SIGNATURE", status: 403,
    build: async () => ({ policy: await signedPolicy(signerKey, body(), OTHER_MULTISIG), snapshotFor: "signer" }),
  },
  {
    name: "a body changed after signing, hash left as signed",
    code: "HASH_MISMATCH", status: 400,
    build: async () => {
      const p = await signedPolicy(signerKey);
      return { policy: { ...p, maxSingleAssetPct: 90 }, snapshotFor: "signer" };
    },
  },
  {
    name: "a body changed after signing, hash recomputed",
    code: "BAD_SIGNATURE", status: 403,
    build: async () => {
      const p = await signedPolicy(signerKey);
      const changed = { ...p, maxLeverage: "10" };
      return { policy: { ...changed, hash: await policyHash(changed) }, snapshotFor: "signer" };
    },
  },
  {
    name: "a signer who is not a member",
    code: "NOT_A_MEMBER", status: 403,
    build: async () => ({ policy: await signedPolicy(newKey()), snapshotFor: "fixture" }),
  },
  {
    name: "a signer who is the agent key",
    code: "SIGNER_IS_AGENT", status: 403,
    build: async () => ({ policy: await signedPolicy(signerKey), snapshotFor: "agent" }),
  },
  {
    name: "a version that does not rise",
    code: "VERSION_NOT_RISING", status: 409,
    build: async () => ({ policy: await signedPolicy(signerKey), snapshotFor: "signer", previous: 3 }),
  },
  {
    name: "a snapshot of another squadron",
    code: "WRONG_SQUADRON", status: 400,
    build: async () => ({ policy: await signedPolicy(signerKey), snapshotFor: "signer", multisig: OTHER_MULTISIG }),
  },
  {
    name: "a signature that is not base58 of 64 bytes",
    code: "MALFORMED", status: 400,
    build: async () => ({ policy: { ...(await signedPolicy(signerKey)), sig: "0OIl" }, snapshotFor: "signer" }),
  },
  {
    name: "a fractional percentage",
    code: "MALFORMED", status: 400,
    build: async () => ({ policy: { ...(await signedPolicy(signerKey)), maxSingleAssetPct: 40.5 }, snapshotFor: "signer" }),
  },
  {
    name: "money as a number",
    code: "MALFORMED", status: 400,
    build: async () => ({ policy: { ...(await signedPolicy(signerKey)), monthlySpendUsd: 1200 }, snapshotFor: "signer" }),
  },
  {
    name: "an extra field",
    code: "MALFORMED", status: 400,
    build: async () => ({ policy: { ...(await signedPolicy(signerKey)), override: true }, snapshotFor: "signer" }),
  },
];

const signerKey = newKey();

for (const r of refusals) {
  test(`refused: ${r.name} (${r.code})`, async () => {
    const c = await r.build();
    const signedBy = (c.policy as { signedBy: string }).signedBy;
    let snapshot = c.snapshotFor === "fixture" ? fixtureSnapshot : snapshotWith({ address: signedBy, privateKey: signerKey.privateKey });
    if (c.snapshotFor === "agent") {
      snapshot = { ...fixtureSnapshot, members: fixtureSnapshot.members.map((m) => (m.kind === "agent" ? { ...m, key: signedBy } : m)) };
    }
    const result = await checkPolicy(c.policy, {
      multisig: c.multisig ?? MULTISIG,
      snapshot,
      ...(c.previous === undefined ? {} : { previous: { version: c.previous } }),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, r.code, result.detail);
      assert.equal(result.status, r.status);
    }
    await assert.rejects(assertPolicy(c.policy, { multisig: c.multisig ?? MULTISIG, snapshot, ...(c.previous === undefined ? {} : { previous: { version: c.previous } }) }), (e: unknown) => e instanceof PolicyRefusedError && e.code === r.code);
  });
}

test("verifyMessageSignature refuses keys and signatures of the wrong length", async () => {
  const key = newKey();
  const sig = signText(key, "m");
  assert.equal(await verifyMessageSignature(key.address, "m", sig), true);
  assert.equal(await verifyMessageSignature(key.address, "n", sig), false);
  assert.equal(await verifyMessageSignature("1111", "m", sig), false);
  assert.equal(await verifyMessageSignature(key.address, "m", "111"), false);
  assert.equal(await verifyMessageSignature(key.address, "m", "not base58 0"), false);
});

test("AG-2: an Initiate-only member without Vote permission cannot sign the policy", async () => {
  const voter = newKey();
  const proposerBot = newKey(); // Initiate-only on chain, not this server's own agent key
  const ourAgent = newKey();
  const snapshot = {
    ...fixtureSnapshot,
    members: [
      { key: voter.address, initiate: true, vote: true, execute: true, kind: "human" as const },
      { key: proposerBot.address, initiate: true, vote: false, execute: false, kind: "human" as const },
      { key: ourAgent.address, initiate: true, vote: false, execute: false, kind: "agent" as const },
    ],
  };
  const widest = body({
    version: 2,
    maxPoolImpactBps: 10000,
    maxExecutionDiscountBps: 10000,
    agent: { mayPropose: true, maxProposalsPerDay: 100, actions: ["swap", "hedge", "alert"] },
  });
  const p = await signedPolicy(proposerBot, widest);
  const r = await checkPolicy(p, { multisig: MULTISIG, snapshot });
  assert.equal(r.ok, false, "a policy signed by an Initiate-only member must be refused");
  if (!r.ok) {
    assert.equal(r.code, "SIGNER_CANNOT_VOTE");
    assert.equal(r.status, 403);
  }
});

test("AG-2: threshold policy check counts only distinct valid voting human members", async () => {
  const voter1 = newKey();
  const voter2 = newKey();
  const proposerBot = newKey();
  const agent = newKey();
  const snapshot = {
    ...fixtureSnapshot,
    threshold: 2,
    members: [
      { key: voter1.address, initiate: true, vote: true, execute: true, kind: "human" as const },
      { key: voter2.address, initiate: true, vote: true, execute: true, kind: "human" as const },
      { key: proposerBot.address, initiate: true, vote: false, execute: false, kind: "human" as const },
      { key: agent.address, initiate: true, vote: false, execute: false, kind: "agent" as const },
    ],
  };
  const b = body({ version: 1 });
  const p1 = await signedPolicy(voter1, b);
  const p2 = await signedPolicy(voter2, b);
  const pBot = await signedPolicy(proposerBot, b);
  const pAgent = await signedPolicy(agent, b);

  const alone = await checkPolicy(p1, { multisig: MULTISIG, snapshot, requireThreshold: true });
  assert.equal(alone.ok, false);
  assert.ok(!alone.ok && alone.code === "THRESHOLD_NOT_MET" && alone.status === 403);

  // Duplicate signature from the same voter does not reach threshold 2.
  const dup = await checkPolicy(p1, {
    multisig: MULTISIG,
    snapshot,
    coSignatures: [{ signedBy: p1.signedBy, sig: p1.sig }],
    requireThreshold: true,
  });
  assert.equal(dup.ok, false);
  assert.ok(!dup.ok && dup.code === "THRESHOLD_NOT_MET");

  // Co-signature from an Initiate-only member or agent key is refused.
  const withBot = await checkPolicy(p1, {
    multisig: MULTISIG,
    snapshot,
    coSignatures: [{ signedBy: pBot.signedBy, sig: pBot.sig }],
    requireThreshold: true,
  });
  assert.equal(withBot.ok, false);
  assert.ok(!withBot.ok && withBot.code === "SIGNER_CANNOT_VOTE");

  const withAgent = await checkPolicy(p1, {
    multisig: MULTISIG,
    snapshot,
    coSignatures: [{ signedBy: pAgent.signedBy, sig: pAgent.sig }],
    requireThreshold: true,
  });
  assert.equal(withAgent.ok, false);
  assert.ok(!withAgent.ok && withAgent.code === "SIGNER_IS_AGENT");

  // Two distinct voting human members reach threshold 2.
  const quorum = await checkPolicy(p1, {
    multisig: MULTISIG,
    snapshot,
    coSignatures: [{ signedBy: p2.signedBy, sig: p2.sig }],
    requireThreshold: true,
  });
  assert.deepEqual(quorum, { ok: true, policy: p1 });
});

test("AG-7: policy version is bounded and must advance consecutively on writes", async () => {
  const voter = newKey();
  const snapshot = snapshotWith(voter);
  const top = await signedPolicy(voter, body({ version: Number.MAX_SAFE_INTEGER }));
  assert.ok(policyShapeProblems(top).some((line) => line.startsWith("version:")));
  const topCheck = await checkPolicy(top, { multisig: MULTISIG, snapshot, previous: null });
  assert.equal(topCheck.ok, false);
  assert.ok(!topCheck.ok && topCheck.code === "MALFORMED" && topCheck.status === 400);

  const overCap = await signedPolicy(voter, body({ version: MAX_POLICY_VERSION + 1 }));
  assert.ok(policyShapeProblems(overCap).some((line) => line.startsWith("version:")));

  const firstJump = await signedPolicy(voter, body({ version: 2 }));
  const firstJumpCheck = await checkPolicy(firstJump, { multisig: MULTISIG, snapshot, previous: null });
  assert.equal(firstJumpCheck.ok, false);
  assert.ok(!firstJumpCheck.ok && firstJumpCheck.code === "VERSION_NOT_CONSECUTIVE" && firstJumpCheck.status === 409);

  const v1 = await signedPolicy(voter, body({ version: 1 }));
  assert.equal((await checkPolicy(v1, { multisig: MULTISIG, snapshot, previous: null })).ok, true);

  const skip = await signedPolicy(voter, body({ version: 3 }));
  const skipCheck = await checkPolicy(skip, { multisig: MULTISIG, snapshot, previous: { version: 1 } });
  assert.equal(skipCheck.ok, false);
  assert.ok(!skipCheck.ok && skipCheck.code === "VERSION_NOT_CONSECUTIVE" && skipCheck.status === 409);

  const v2 = await signedPolicy(voter, body({ version: 2 }));
  assert.equal((await checkPolicy(v2, { multisig: MULTISIG, snapshot, previous: { version: 1 } })).ok, true);
});

test("AG-2: checkPolicyThreshold reports waitingForSignatures and ignores agent, non-voter, removed and duplicate signatures", async () => {
  const voter1 = newKey();
  const voter2 = newKey();
  const voter3 = newKey();
  const bot = newKey();
  const agent = newKey();
  const outsider = newKey();
  const snapshot3 = {
    ...fixtureSnapshot,
    threshold: 3,
    members: [
      { key: voter1.address, initiate: true, vote: true, execute: true, kind: "human" as const },
      { key: voter2.address, initiate: true, vote: true, execute: true, kind: "human" as const },
      { key: voter3.address, initiate: true, vote: true, execute: true, kind: "human" as const },
      { key: bot.address, initiate: true, vote: false, execute: false, kind: "human" as const },
      { key: agent.address, initiate: true, vote: false, execute: false, kind: "agent" as const },
    ],
  };
  const b = body({ version: 1 });
  const p1 = await signedPolicy(voter1, b);
  const p2 = await signedPolicy(voter2, b);
  const p3 = await signedPolicy(voter3, b);
  const pBot = await signedPolicy(bot, b);
  const pAgent = await signedPolicy(agent, b);
  const pOut = await signedPolicy(outsider, b);

  // Only 1 voter signed on threshold 3 -> waiting for 2 more signatures.
  // Agent, Initiate-only bot, non-member, bad sig and duplicate voter1 never count toward threshold.
  const waiting2 = await checkPolicyThreshold(p1, {
    multisig: MULTISIG,
    snapshot: snapshot3,
    coSignatures: [
      { signedBy: p1.signedBy, sig: p1.sig },
      { signedBy: pAgent.signedBy, sig: pAgent.sig },
      { signedBy: pBot.signedBy, sig: pBot.sig },
      { signedBy: pOut.signedBy, sig: pOut.sig },
      { signedBy: voter2.address, sig: signText(voter2, "wrong message") },
    ],
  });
  assert.equal(waiting2.ok, false);
  assert.equal(waiting2.state, "waitingForSignatures");
  if (waiting2.state === "waitingForSignatures") {
    assert.equal(waiting2.code, "THRESHOLD_NOT_MET");
    assert.equal(waiting2.threshold, 3);
    assert.equal(waiting2.validSignatures, 1);
    assert.equal(waiting2.remainingSignatures, 2);
    assert.deepEqual(waiting2.signers, [voter1.address]);
    assert.equal(waiting2.message, "waiting for 2 more signatures");
  }

  // Second distinct voter -> waiting for 1 more signature.
  const waiting1 = await checkPolicyThreshold(p1, {
    multisig: MULTISIG,
    snapshot: snapshot3,
    coSignatures: [{ signedBy: p2.signedBy, sig: p2.sig }],
  });
  assert.equal(waiting1.ok, false);
  assert.equal(waiting1.state, "waitingForSignatures");
  if (waiting1.state === "waitingForSignatures") {
    assert.equal(waiting1.validSignatures, 2);
    assert.equal(waiting1.remainingSignatures, 1);
    assert.equal(waiting1.message, "waiting for 1 more signature");
  }

  // Third distinct voter -> approved.
  const approved = await checkPolicyThreshold(p1, {
    multisig: MULTISIG,
    snapshot: snapshot3,
    coSignatures: [
      { signedBy: p2.signedBy, sig: p2.sig },
      { signedBy: p3.signedBy, sig: p3.sig },
    ],
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.state, "approved");
  if (approved.state === "approved") {
    assert.equal(approved.validSignatures, 3);
    assert.equal(approved.remainingSignatures, 0);
    assert.deepEqual(approved.signers, [voter1.address, voter2.address, voter3.address]);
  }
});

test("AG-10: MAX_POLICY_VERSION is MAX_SAFE_INTEGER - 1 so version 1_000_001 is accepted while MAX_SAFE_INTEGER stays refused", async () => {
  assert.equal(MAX_POLICY_VERSION, Number.MAX_SAFE_INTEGER - 1);
  const voter = newKey();
  const snapshot = snapshotWith(voter);

  // Previously frozen at the 1_000_000 cap: version 1_000_001 must pass shape and consecutive check.
  const afterMillion = await signedPolicy(voter, body({ version: 1_000_001, agent: { mayPropose: false, maxProposalsPerDay: 0, actions: ["alert"] } }));
  assert.deepEqual(policyShapeProblems(afterMillion), []);
  const ok = await checkPolicy(afterMillion, { multisig: MULTISIG, snapshot, previous: { version: 1_000_000 } });
  assert.equal(ok.ok, true);

  // Number.MAX_SAFE_INTEGER itself remains refused by shape (AG-7).
  const maxSafe = await signedPolicy(voter, body({ version: Number.MAX_SAFE_INTEGER }));
  assert.ok(policyShapeProblems(maxSafe).some((line) => line.startsWith("version:")));
});

test("AG-16: canReplacePendingPolicy stops another member from aborting co-signing while allowing author revision, expiry, or higher signature count", () => {
  const alice = newKey().address;
  const mallory = newKey().address;
  const now = 1_765_000_000_000;
  const existing = {
    version: 2,
    hash: "a".repeat(64),
    signedBy: alice,
    validSignatures: 1,
    storedAt: now,
    expiresAt: now + DEFAULT_PENDING_POLICY_TTL_MS,
  };

  // Another member with 1 signature cannot replace an unexpired pending policy.
  const locked = canReplacePendingPolicy({
    existing,
    incoming: { version: 2, hash: "b".repeat(64), signedBy: mallory, validSignatures: 1 },
    now: now + 1_000,
  });
  assert.equal(locked.allowed, false);
  assert.ok(!locked.allowed && locked.code === "PENDING_POLICY_LOCKED");

  // Duplicate hash with same signature count is refused.
  const dup = canReplacePendingPolicy({
    existing,
    incoming: { version: 2, hash: existing.hash, signedBy: alice, validSignatures: 1 },
    now: now + 1_000,
  });
  assert.equal(dup.allowed, false);
  assert.ok(!dup.allowed && dup.code === "PENDING_POLICY_DUPLICATE");

  // Author may revise their own un-cosigned draft (validSignatures === 1).
  assert.deepEqual(
    canReplacePendingPolicy({
      existing,
      incoming: { version: 2, hash: "c".repeat(64), signedBy: alice, validSignatures: 1 },
      now: now + 1_000,
    }),
    { allowed: true, reason: "author-revision" },
  );

  // Once another voter co-signs (validSignatures === 2), even the author cannot wipe it with 1 signature.
  const cosignedLocked = canReplacePendingPolicy({
    existing: { ...existing, validSignatures: 2 },
    incoming: { version: 2, hash: "d".repeat(64), signedBy: alice, validSignatures: 1 },
    now: now + 1_000,
  });
  assert.equal(cosignedLocked.allowed, false);
  assert.ok(!cosignedLocked.allowed && cosignedLocked.code === "PENDING_POLICY_LOCKED");

  // Strictly more valid voting signatures replaces a lower-support pending policy (defeats squatting).
  assert.deepEqual(
    canReplacePendingPolicy({
      existing,
      incoming: { version: 2, hash: "e".repeat(64), signedBy: mallory, validSignatures: 2 },
      now: now + 1_000,
    }),
    { allowed: true, reason: "more-signatures" },
  );

  // Expired pending policy can be replaced by any voting member.
  assert.deepEqual(
    canReplacePendingPolicy({
      existing,
      incoming: { version: 2, hash: "f".repeat(64), signedBy: mallory, validSignatures: 1 },
      now: existing.expiresAt,
    }),
    { allowed: true, reason: "expired" },
  );

  // Removed/non-voting author (0 remaining valid signatures) cannot block replacement.
  assert.deepEqual(
    canReplacePendingPolicy({
      existing: { ...existing, validSignatures: 0 },
      incoming: { version: 2, hash: "1".repeat(64), signedBy: mallory, validSignatures: 1 },
      now: now + 1_000,
    }),
    { allowed: true, reason: "invalid-existing" },
  );
});

test("AG-19: canReplacePendingPolicy caps author revisions and author slot lifetime so another member can replace", () => {
  const mallory = newKey().address;
  const alice = newKey().address;
  const now = 1_765_000_000_000;
  const ttl = 3_600_000;
  const base = {
    version: 2,
    hash: "a".repeat(64),
    signedBy: mallory,
    validSignatures: 1,
    storedAt: now,
    expiresAt: now + ttl,
    lockExpiresAt: now + ttl,
    revisionCount: 0,
  };

  // Author may revise while below MAX_PENDING_POLICY_AUTHOR_REVISIONS (3).
  assert.deepEqual(
    canReplacePendingPolicy({
      existing: { ...base, revisionCount: MAX_PENDING_POLICY_AUTHOR_REVISIONS - 1 },
      incoming: { version: 2, hash: "b".repeat(64), signedBy: mallory, validSignatures: 1 },
      now: now + 1_000,
    }),
    { allowed: true, reason: "author-revision" },
  );

  // At MAX_PENDING_POLICY_AUTHOR_REVISIONS, author is refused and another member can immediately replace.
  const revLimit = canReplacePendingPolicy({
    existing: { ...base, revisionCount: MAX_PENDING_POLICY_AUTHOR_REVISIONS },
    incoming: { version: 2, hash: "c".repeat(64), signedBy: mallory, validSignatures: 1 },
    now: now + 1_000,
  });
  assert.equal(revLimit.allowed, false);
  assert.ok(!revLimit.allowed && revLimit.code === "PENDING_POLICY_REVISION_LIMIT");

  assert.deepEqual(
    canReplacePendingPolicy({
      existing: { ...base, revisionCount: MAX_PENDING_POLICY_AUTHOR_REVISIONS },
      incoming: { version: 2, hash: "d".repeat(64), signedBy: alice, validSignatures: 1 },
      now: now + 1_000,
    }),
    { allowed: true, reason: "over-revised" },
  );

  // Once the author's cumulative lockExpiresAt has elapsed (even if expiresAt is in the future after re-submission),
  // another voting member can immediately replace the un-cosigned draft.
  assert.deepEqual(
    canReplacePendingPolicy({
      existing: { ...base, expiresAt: now + ttl * 2, lockExpiresAt: now + ttl },
      incoming: { version: 2, hash: "e".repeat(64), signedBy: alice, validSignatures: 1 },
      now: now + ttl,
    }),
    { allowed: true, reason: "author-slot-expired" },
  );

  // Co-signed drafts (validSignatures >= 2) stay protected until expiresAt despite revisionCount or lockExpiresAt.
  const cosigned = canReplacePendingPolicy({
    existing: {
      ...base,
      validSignatures: 2,
      expiresAt: now + ttl * 2,
      lockExpiresAt: now + ttl,
      revisionCount: MAX_PENDING_POLICY_AUTHOR_REVISIONS,
    },
    incoming: { version: 2, hash: "f".repeat(64), signedBy: alice, validSignatures: 1 },
    now: now + ttl + 1_000,
  });
  assert.equal(cosigned.allowed, false);
  assert.ok(!cosigned.allowed && cosigned.code === "PENDING_POLICY_LOCKED");
});
