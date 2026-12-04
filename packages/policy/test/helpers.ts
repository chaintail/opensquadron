import { generateKeyPairSync, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import type { Member, RiskReport, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import snapshotFixture from "@opensquadron/contracts/fixtures/core/snapshot.json" with { type: "json" };
import policyFixture from "@opensquadron/contracts/fixtures/agentic/policy.json" with { type: "json" };
import { policyHash, policySigningMessage } from "../src/index.ts";
import type { PolicyInputs } from "../src/index.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function base58Encode(bytes: Uint8Array): string {
  let value = 0n;
  for (const b of bytes) value = (value << 8n) | BigInt(b);
  let out = "";
  while (value > 0n) {
    out = ALPHABET[Number(value % 58n)] + out;
    value /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export interface TestKey {
  address: string;
  privateKey: KeyObject;
}

export function newKey(): TestKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const x = publicKey.export({ format: "jwk" }).x;
  if (!x) throw new Error("no public key");
  return { address: base58Encode(Buffer.from(x, "base64url")), privateKey };
}

export function signText(key: TestKey, text: string): string {
  return base58Encode(sign(null, Buffer.from(text, "utf8"), key.privateKey));
}

export const fixtureSnapshot = snapshotFixture as SquadronSnapshot;
export const fixturePolicy = policyFixture as Policy;
export const MULTISIG = fixtureSnapshot.multisig;

export function body(overrides: Partial<PolicyBody> = {}): PolicyBody {
  const { hash: _h, signedBy: _s, sig: _g, ...rest } = fixturePolicy;
  return structuredClone({ ...rest, ...overrides });
}

/** A snapshot whose first human member is `key`. */
export function snapshotWith(key: TestKey, extra: Partial<SquadronSnapshot> = {}): SquadronSnapshot {
  const s = structuredClone(fixtureSnapshot);
  const members: Member[] = s.members.map((m, i) => (i === 0 ? { ...m, key: key.address } : m));
  return { ...s, members, ...extra };
}

export async function signedPolicy(key: TestKey, b: PolicyBody = body(), multisig = MULTISIG): Promise<Policy> {
  const hash = await policyHash(b);
  return { ...b, hash, signedBy: key.address, sig: signText(key, policySigningMessage(multisig, { version: b.version, hash })) };
}

/** A policy with a valid hash and an unchecked signature, for evaluator tables. */
export function policy(overrides: Partial<PolicyBody> = {}): Policy {
  return { ...body(overrides), hash: fixturePolicy.hash, signedBy: fixturePolicy.signedBy, sig: fixturePolicy.sig };
}

type Risk = PolicyInputs["risk"];
export function risk(overrides: Partial<Risk> = {}): Risk {
  const base: Pick<RiskReport, "liquidReservesUsd" | "exposure" | "concentration" | "leverage"> = {
    liquidReservesUsd: "4200",
    exposure: [
      { asset: "SOL", spotUsd: "691", perpUsd: "-493.374", netUsd: "197.626", grossUsd: "1184.374", navSharePct: "3.2" },
      { asset: "JUP", spotUsd: "902.4", perpUsd: "0", netUsd: "902.4", grossUsd: "902.4", navSharePct: "14.59" },
    ],
    concentration: [
      { asset: "USDC", sharePct: "67.9" },
      { asset: "JUP", sharePct: "14.59" },
    ],
    leverage: "2.01",
  };
  return { ...base, ...overrides };
}

export function inputs(overrides: Partial<PolicyInputs> = {}): PolicyInputs {
  return { snapshot: structuredClone(fixtureSnapshot), risk: risk(), ...overrides };
}
