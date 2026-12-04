/**
 * Rehearsal squadron configuration from `proof/rig.json`, secret-key parsing from CI environment,
 * and rehearsal approval receipt formatting.
 *
 * No private key is ever committed or defaulted here. In mainnet mode the voter key comes strictly
 * from `OSQ_REHEARSAL_VOTER_KEY` (bound to a GitHub Actions secret); in testkit mode ephemeral
 * keys are generated in memory for the local LiteSVM chain copy.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Address, Sig, U64 } from "@opensquadron/contracts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const RIG_PROOF_PATH = resolve(REPO_ROOT, "proof/rig.json");

export interface RehearsalRigConfig {
  readonly multisig: Address;
  readonly vault: Address;
  readonly usdcTokenAccount: Address;
  readonly endpoints: readonly [string, string];
  readonly threshold: number;
  readonly timeLockSec: number;
  readonly voters: readonly Address[];
  readonly agent: Address | null;
}

interface RigProofShape {
  endpoints: string[];
  squadrons: {
    name: string;
    multisig: string;
    vault: string;
    usdcTokenAccount: string;
    settings: {
      members: [string, number][];
      threshold: number;
      timeLock: number;
    };
  }[];
}

/** Loads the mainnet rehearsal squadron record committed by F-06b in `proof/rig.json`. */
export function loadRehearsalRig(rigPath = RIG_PROOF_PATH): RehearsalRigConfig {
  const doc = JSON.parse(readFileSync(rigPath, "utf8")) as RigProofShape;
  const rehearsal = doc.squadrons.find((s) => s.name === "rehearsal");
  if (!rehearsal) throw new Error(`Rehearsal squadron not found in ${rigPath}`);
  if (!Array.isArray(doc.endpoints) || doc.endpoints.length < 2) {
    throw new Error(`Expected two independent RPC endpoints in ${rigPath}`);
  }
  const voters = rehearsal.settings.members.filter(([, mask]) => (mask & 2) !== 0).map(([key]) => key);
  const agent = rehearsal.settings.members.find(([, mask]) => mask === 1)?.[0] ?? null;
  if (voters.length < rehearsal.settings.threshold) {
    throw new Error(`Rehearsal squadron has ${voters.length} voters for threshold ${rehearsal.settings.threshold}`);
  }
  return {
    multisig: rehearsal.multisig,
    vault: rehearsal.vault,
    usdcTokenAccount: rehearsal.usdcTokenAccount,
    endpoints: [doc.endpoints[0]!, doc.endpoints[1]!],
    threshold: rehearsal.settings.threshold,
    timeLockSec: rehearsal.settings.timeLock,
    voters,
    agent,
  };
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function decodeBase58(input: string): Uint8Array {
  let n = 0n;
  for (const ch of input) {
    const idx = BASE58_ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base58 character in voter key");
    n = n * 58n + BigInt(idx);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.push(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const ch of input) {
    if (ch === "1") bytes.push(0);
    else break;
  }
  return Uint8Array.from(bytes.reverse());
}

/**
 * Parses a Solana Ed25519 keypair from a CI secret string without ever echoing the secret in errors.
 * Accepts a JSON 64-byte array, a 64-byte base64 string, or a 64-byte base58 string.
 */
export function parseVoterKey(raw: string | undefined): Keypair {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") throw new Error("Missing voter key secret (OSQ_REHEARSAL_VOTER_KEY)");

  let bytes: Uint8Array;
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Voter key secret is not valid JSON");
    }
    if (
      !Array.isArray(parsed) ||
      (parsed.length !== 64 && parsed.length !== 32) ||
      !parsed.every((v) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255)
    ) {
      throw new Error("Voter key JSON array must contain 32 or 64 byte integers");
    }
    bytes = Uint8Array.from(parsed);
  } else if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(trimmed)) {
    bytes = decodeBase58(trimmed);
  } else {
    const decoded = Buffer.from(trimmed, "base64");
    if (decoded.toString("base64").replace(/=+$/, "") !== trimmed.replace(/=+$/, "")) {
      throw new Error("Voter key secret format is unrecognized");
    }
    bytes = new Uint8Array(decoded);
  }

  if (bytes.length === 64) {
    try {
      return Keypair.fromSecretKey(bytes);
    } catch {
      throw new Error("Voter key bytes do not form a valid Ed25519 keypair");
    }
  }
  if (bytes.length === 32) {
    return Keypair.fromSeed(bytes);
  }
  throw new Error(`Voter key must decode to 32 or 64 bytes (got ${bytes.length})`);
}

/** Verifies the loaded keypair is an authorised voter on the target squadron. */
export function assertVoterOnSquadron(signer: Keypair, voters: readonly Address[]): Address {
  const pubkey = signer.publicKey.toBase58();
  if (!voters.includes(pubkey)) {
    throw new Error(`Signer ${pubkey} is not a voter on the target squadron`);
  }
  return pubkey;
}

export interface RehearsalReceipt {
  readonly format: "opensquadron-rehearsal-approve-v1";
  readonly mode: "testkit" | "mainnet";
  readonly status: "PASS" | "FAIL";
  readonly multisig: Address;
  readonly proposalIndex: U64;
  readonly action: "approve";
  readonly programId: Address;
  readonly signer: Address;
  readonly signature: Sig;
  readonly slot: number;
  readonly endpoints: readonly [string, string];
  readonly approvedAfter: readonly Address[];
  readonly proposalStatusAfter: string;
  readonly observedAt: string;
}

export function validateAddress(value: string, label: string): Address {
  try {
    return new PublicKey(value).toBase58();
  } catch {
    throw new Error(`Invalid ${label} address`);
  }
}

export function writeRehearsalReceipt(path: string, receipt: RehearsalReceipt): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
}
