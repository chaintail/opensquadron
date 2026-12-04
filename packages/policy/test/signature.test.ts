import { test } from "node:test";
import assert from "node:assert/strict";
import { assertPolicy, checkPolicy, policyHash, PolicyRefusedError, preparePolicy, verifyMessageSignature } from "../src/index.ts";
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
