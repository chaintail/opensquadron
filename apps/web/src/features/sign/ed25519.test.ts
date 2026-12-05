/**
 * RFC 8032 Ed25519 verification and signed-transaction binding tests (AND-02).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { encodeBase58, verifyEd25519, verifySignedTransaction } from "./intent.ts";

function hex(s: string): Uint8Array {
  return Uint8Array.from(s.match(/../g) ?? [], (b) => parseInt(b, 16));
}

test("verifyEd25519 passes RFC 8032 section 7.1 test vectors 1, 2 and 3", () => {
  // RFC 8032 §7.1 TEST 1 (empty message)
  const pk1 = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  const sig1 = hex(
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  );
  assert.equal(verifyEd25519(sig1, new Uint8Array(0), pk1), true);

  // RFC 8032 §7.1 TEST 2 (1-byte message 0x72)
  const pk2 = hex("3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c");
  const sig2 = hex(
    "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da" +
    "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00",
  );
  assert.equal(verifyEd25519(sig2, hex("72"), pk2), true);

  // RFC 8032 §7.1 TEST 3 (2-byte message 0xaf82)
  const pk3 = hex("fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025");
  const sig3 = hex(
    "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac" +
    "18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a",
  );
  assert.equal(verifyEd25519(sig3, hex("af82"), pk3), true);

  // Flipping one bit in the message, signature, or public key fails.
  assert.equal(verifyEd25519(sig3, hex("af83"), pk3), false);
  const badSig = sig3.slice();
  badSig[0]! ^= 1;
  assert.equal(verifyEd25519(badSig, hex("af82"), pk3), false);
  assert.equal(verifyEd25519(sig3, hex("af82"), pk2), false);
});

test("verifyEd25519 rejects malleated S >= L, non-canonical y >= p, and identity/low-order public keys", () => {
  const pk1 = hex("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a");
  const sig1 = hex(
    "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155" +
    "5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b",
  );
  // Add L to S -> non-canonical malleable signature must be rejected.
  const L = (1n << 252n) + 27742317777372353535851937790883648493n;
  let s = 0n;
  for (let i = 63; i >= 32; i--) s = (s << 8n) | BigInt(sig1[i]!);
  let malleatedS = s + L;
  const malleated = sig1.slice();
  for (let i = 32; i < 64; i++) {
    malleated[i] = Number(malleatedS & 0xffn);
    malleatedS >>= 8n;
  }
  assert.equal(verifyEd25519(malleated, new Uint8Array(0), pk1), false);

  // Non-canonical S = L must also be rejected.
  const sEqualsL = sig1.slice();
  sEqualsL.set(bigIntToLe32(L), 32);
  assert.equal(verifyEd25519(sEqualsL, new Uint8Array(0), pk1), false);

  // Identity public key (01 00..00) and non-canonical y = p (ed ff..7f) must be rejected for A and R.
  const identityPk = new Uint8Array(32);
  identityPk[0] = 1;
  const identitySig = new Uint8Array(64);
  identitySig[0] = 1;
  assert.equal(verifyEd25519(identitySig, new Uint8Array(0), identityPk), false);

  const nonCanonicalY = new Uint8Array(32).fill(0xff);
  nonCanonicalY[0] = 0xed;
  nonCanonicalY[31] = 0x7f;
  assert.equal(verifyEd25519(sig1, new Uint8Array(0), nonCanonicalY), false);
  const nonCanonicalR = sig1.slice();
  nonCanonicalR.set(nonCanonicalY, 0);
  assert.equal(verifyEd25519(nonCanonicalR, new Uint8Array(0), pk1), false);
});

const L_ORDER = (1n << 252n) + 27742317777372353535851937790883648493n;

const TORSION_POINTS_HEX = [
  "0100000000000000000000000000000000000000000000000000000000000000", // identity (order 1)
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // order 2
  "0000000000000000000000000000000000000000000000000000000000000000", // order 4
  "0000000000000000000000000000000000000000000000000000000000000080", // order 4
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", // order 8
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa", // order 8
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", // order 8
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85", // order 8
] as const;

function leBytesToBigInt(bytes: Uint8Array): bigint {
  let out = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) out = (out << 8n) | BigInt(bytes[i]!);
  return out;
}

function bigIntToLe32(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let cur = v;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

/** Builds a forged Ed25519 signature (R, S = H(R||A||M)*a mod L) with a chosen low-order R. */
function forgeTorsionRSig(seed: Uint8Array, publicKey: Uint8Array, message: Uint8Array, rBytes: Uint8Array): Uint8Array {
  const expanded = Uint8Array.from(createHash("sha512").update(seed).digest());
  const aBytes = expanded.slice(0, 32);
  aBytes[0] = aBytes[0]! & 248;
  aBytes[31] = (aBytes[31]! & 127) | 64;
  const a = leBytesToBigInt(aBytes);
  const hInput = new Uint8Array(64 + message.length);
  hInput.set(rBytes, 0);
  hInput.set(publicKey, 32);
  hInput.set(message, 64);
  const k = leBytesToBigInt(Uint8Array.from(createHash("sha512").update(hInput).digest())) % L_ORDER;
  const s = (k * a) % L_ORDER;
  const sig = new Uint8Array(64);
  sig.set(rBytes, 0);
  sig.set(bigIntToLe32(s), 32);
  return sig;
}

test("verifyEd25519 and verifySignedTransaction reject identity R, small-order R, small-order public keys, wrong lengths, and wrong messages (FIX-WEBSIGN2)", () => {
  const seed = new Uint8Array(32).fill(9);
  const kp = Keypair.fromSeed(seed);
  const pk = kp.publicKey.toBytes();
  const msg = new TextEncoder().encode("opensquadron-sign-intent");

  // Every torsion point (identity + all 7 non-identity small-order points) used as R must be rejected.
  for (const torsionHex of TORSION_POINTS_HEX) {
    const rBytes = hex(torsionHex);
    const forged = forgeTorsionRSig(seed, pk, msg, rBytes);
    assert.equal(verifyEd25519(forged, msg, pk), false, `expected rejection for torsion R ${torsionHex}`);
  }

  // Transaction-level check: wallet returning an identity-R signature over the exact cleared message must be refused.
  const recipient = Keypair.generate().publicKey;
  const clearedMsg = new TransactionMessage({
    payerKey: kp.publicKey,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: recipient, lamports: 500 })],
  }).compileToV0Message();
  const clearedBytes = new VersionedTransaction(clearedMsg).serialize();
  const identityRTx = new VersionedTransaction(clearedMsg);
  identityRTx.signatures[0] = forgeTorsionRSig(seed, pk, clearedMsg.serialize(), hex(TORSION_POINTS_HEX[0]));
  assert.equal(verifySignedTransaction(clearedBytes, identityRTx.serialize(), kp.publicKey.toBase58()).ok, false);

  // Small-order public key A with a valid prime-order R and matching S = r must be rejected.
  // Pick R = [a]B (= pk, prime-order point) and S = a mod L so [8][S]B == [8]R + [8][k]A for all torsion A.
  const expanded = Uint8Array.from(createHash("sha512").update(seed).digest());
  const aBytes = expanded.slice(0, 32);
  aBytes[0] = aBytes[0]! & 248;
  aBytes[31] = (aBytes[31]! & 127) | 64;
  const sValid = leBytesToBigInt(aBytes) % L_ORDER;
  const validRSig = new Uint8Array(64);
  validRSig.set(pk, 0);
  validRSig.set(bigIntToLe32(sValid), 32);
  for (const torsionHex of TORSION_POINTS_HEX) {
    assert.equal(verifyEd25519(validRSig, msg, hex(torsionHex)), false, `expected rejection for torsion A ${torsionHex}`);
  }

  // Exact length checks: wrong signature or public key lengths return false without throwing.
  const validTx = new VersionedTransaction(clearedMsg);
  validTx.sign([kp]);
  const realSig = validTx.signatures[0]!;
  assert.equal(verifyEd25519(realSig, clearedMsg.serialize(), pk), true);
  assert.equal(verifyEd25519(realSig.subarray(0, 63), clearedMsg.serialize(), pk), false);
  assert.equal(verifyEd25519(new Uint8Array(65), clearedMsg.serialize(), pk), false);
  assert.equal(verifyEd25519(new Uint8Array(0), clearedMsg.serialize(), pk), false);
  assert.equal(verifyEd25519(realSig, clearedMsg.serialize(), pk.subarray(0, 31)), false);
  assert.equal(verifyEd25519(realSig, clearedMsg.serialize(), new Uint8Array(33)), false);
  assert.equal(verifyEd25519(realSig, clearedMsg.serialize(), new Uint8Array(0)), false);

  // Valid signature for a different message is rejected.
  assert.equal(verifyEd25519(realSig, new TextEncoder().encode("different message"), pk), false);
});

test("verifySignedTransaction authenticates real Ed25519 signatures and rejects bogus, wrong-key, and altered-message bytes (AND-02)", () => {
  const member = Keypair.generate();
  const wrongMember = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const makeMsg = (lamports: number) =>
    new TransactionMessage({
      payerKey: member.publicKey,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [SystemProgram.transfer({ fromPubkey: member.publicKey, toPubkey: recipient, lamports })],
    }).compileToV0Message();

  const clearedMsg = makeMsg(1_000);
  const clearedBytes = new VersionedTransaction(clearedMsg).serialize();

  // Valid signature by connected member over cleared message passes and returns exact base58 signature.
  const validTx = new VersionedTransaction(clearedMsg);
  validTx.sign([member]);
  const validRes = verifySignedTransaction(clearedBytes, validTx.serialize(), member.publicKey.toBase58());
  assert.equal(validRes.ok, true);
  if (validRes.ok) assert.equal(validRes.signature, encodeBase58(validTx.signatures[0]!));

  // Bogus 64 bytes of 0x01 in signature slot is refused.
  const bogusTx = new VersionedTransaction(clearedMsg);
  bogusTx.signatures[0] = new Uint8Array(64).fill(1);
  assert.equal(verifySignedTransaction(clearedBytes, bogusTx.serialize(), member.publicKey.toBase58()).ok, false);

  // Valid Ed25519 signature by a different key over the same message is refused.
  const wrongKeyTx = new VersionedTransaction(clearedMsg);
  const wrongSigned = new VersionedTransaction(
    new TransactionMessage({
      payerKey: wrongMember.publicKey,
      recentBlockhash: PublicKey.default.toBase58(),
      instructions: [SystemProgram.transfer({ fromPubkey: wrongMember.publicKey, toPubkey: recipient, lamports: 1_000 })],
    }).compileToV0Message(),
  );
  wrongSigned.sign([wrongMember]);
  wrongKeyTx.signatures[0] = wrongSigned.signatures[0]!;
  assert.equal(verifySignedTransaction(clearedBytes, wrongKeyTx.serialize(), member.publicKey.toBase58()).ok, false);

  // Valid Ed25519 signature by the connected member over a different message is refused.
  const otherMsg = makeMsg(2_000);
  const otherTx = new VersionedTransaction(otherMsg);
  otherTx.sign([member]);
  assert.equal(verifySignedTransaction(clearedBytes, otherTx.serialize(), member.publicKey.toBase58()).ok, false);
  // Even if the other signature is transplanted onto the cleared message, Ed25519 rejects it.
  const transplanted = new VersionedTransaction(clearedMsg);
  transplanted.signatures[0] = otherTx.signatures[0]!;
  assert.equal(verifySignedTransaction(clearedBytes, transplanted.serialize(), member.publicKey.toBase58()).ok, false);

  // Valid signature checked against the wrong connected key is refused.
  assert.equal(verifySignedTransaction(clearedBytes, validTx.serialize(), wrongMember.publicKey.toBase58()).ok, false);
});
