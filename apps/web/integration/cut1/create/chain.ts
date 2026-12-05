/**
 * Two-endpoint chain helpers for `--mode create-dry` and `--mode create-live`.
 *
 * Every signing-path ground truth (ProgramConfig treasury & creation fee, Multisig account rent,
 * recent blockhash validity, creator balance, and newly landed Multisig state) is read from BOTH
 * independent RPC endpoints and compared. Cloudflare Access headers are attached strictly to
 * requests matching `baseOrigin` (never to third-party RPC hosts).
 */
import type { Address, Exact, SquadronSnapshot, U64 } from "@opensquadron/contracts";
import { fromRaw } from "@opensquadron/risk";
import type { SolanaRpc } from "@opensquadron/solana";
import { decodeMultisig, decodeSquadsAccount, programConfigPda, squadronSnapshot, vaultPda } from "@opensquadron/squads";
import { shouldAttachAccessHeaders } from "../config.ts";
import type { AccessHeaders } from "../config.ts";

/** Exact Squads v4 Multisig account byte size: fixed header + padded Option<Pubkey> + 33 B per member. */
export function squadsMultisigAccountSize(memberCount: number): number {
  if (!Number.isInteger(memberCount) || memberCount < 1) {
    throw new Error(`Invalid member count: ${memberCount}`);
  }
  return 132 + 33 * memberCount;
}

export interface VerifiedProgramConfig {
  readonly pda: Address;
  readonly authority: Address;
  readonly treasury: Address;
  readonly creationFeeLamports: U64;
  readonly creationFeeSol: Exact;
  readonly slot: number;
  readonly endpoints: readonly [string, string];
}

export interface VerifiedRentInfo {
  readonly accountBytes: number;
  readonly rentLamports: U64;
  readonly rentSol: Exact;
  readonly endpoints: readonly [string, string];
}

export interface BlockhashValidityCheck {
  readonly blockhash: string;
  readonly valid: boolean;
  readonly primaryValid: boolean;
  readonly secondaryValid: boolean;
  readonly endpoints: readonly [string, string];
}

export interface VerifiedCreatedMultisig {
  readonly snapshot: SquadronSnapshot;
  readonly lamports: U64;
  readonly endpoints: readonly [string, string];
}

async function rawJsonRpcCall(
  endpoint: string,
  method: string,
  params: unknown[],
  accessHeaders: AccessHeaders | null,
  baseOrigin: string,
  timeoutMs = 20_000,
): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (accessHeaders && shouldAttachAccessHeaders(endpoint, baseOrigin)) {
    headers["CF-Access-Client-Id"] = accessHeaders.clientId;
    headers["CF-Access-Client-Secret"] = accessHeaders.clientSecret;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`RPC ${method} failed with HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    if (body.error) {
      throw new Error(`RPC ${method} error ${body.error.code ?? "?"}: ${body.error.message ?? "unknown"}`);
    }
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Reads Squads v4 ProgramConfig from BOTH endpoints via `readVerified` and decodes with `@opensquadron/squads`. */
export async function readVerifiedProgramConfig(rpc: SolanaRpc): Promise<VerifiedProgramConfig> {
  const pda = programConfigPda();
  const res = await rpc.readVerified([pda], { commitment: "confirmed" });
  const [epA, epB] = res.read.endpoints;
  if (!res.read.match || !epA || !epB || epA === epB) {
    throw new Error("Two-endpoint readVerified mismatch while reading Squads ProgramConfig");
  }
  const info = res.accounts[0];
  if (!info) {
    throw new Error(`Squads ProgramConfig account ${pda} not found on chain`);
  }
  const decoded = decodeSquadsAccount(info, "ProgramConfig");
  const creationFeeLamports = decoded.multisigCreationFee.toString();
  return {
    pda,
    authority: decoded.authority.toBase58(),
    treasury: decoded.treasury.toBase58(),
    creationFeeLamports,
    creationFeeSol: fromRaw(creationFeeLamports, 9),
    slot: info.slot,
    endpoints: [epA, epB],
  };
}

/** Reads rent-exempt minimum for a Squads v4 Multisig account of `memberCount` members from BOTH endpoints. */
export async function readVerifiedMultisigRent(params: {
  readonly rpcPrimary: string;
  readonly rpcSecondary: string;
  readonly accessHeaders: AccessHeaders | null;
  readonly baseOrigin: string;
  readonly memberCount: number;
}): Promise<VerifiedRentInfo> {
  const accountBytes = squadsMultisigAccountSize(params.memberCount);
  const [a, b] = await Promise.all([
    rawJsonRpcCall(
      params.rpcPrimary,
      "getMinimumBalanceForRentExemption",
      [accountBytes, { commitment: "confirmed" }],
      params.accessHeaders,
      params.baseOrigin,
    ),
    rawJsonRpcCall(
      params.rpcSecondary,
      "getMinimumBalanceForRentExemption",
      [accountBytes, { commitment: "confirmed" }],
      params.accessHeaders,
      params.baseOrigin,
    ),
  ]);
  if (typeof a !== "number" || typeof b !== "number" || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a <= 0) {
    throw new Error(`Invalid rent exemption reply from endpoints: primary=${String(a)} secondary=${String(b)}`);
  }
  if (a !== b) {
    throw new Error(`Two-endpoint rent exemption mismatch for ${accountBytes} bytes: primary=${a} secondary=${b}`);
  }
  const rentLamports = BigInt(a).toString();
  return {
    accountBytes,
    rentLamports,
    rentSol: fromRaw(rentLamports, 9),
    endpoints: [params.rpcPrimary, params.rpcSecondary],
  };
}

/** Confirms that `blockhash` is currently valid at `confirmed` commitment on BOTH independent endpoints. */
export async function checkBlockhashValidOnBoth(params: {
  readonly rpcPrimary: string;
  readonly rpcSecondary: string;
  readonly accessHeaders: AccessHeaders | null;
  readonly baseOrigin: string;
  readonly blockhash: string;
}): Promise<BlockhashValidityCheck> {
  const [a, b] = await Promise.all([
    rawJsonRpcCall(
      params.rpcPrimary,
      "isBlockhashValid",
      [params.blockhash, { commitment: "confirmed" }],
      params.accessHeaders,
      params.baseOrigin,
    ),
    rawJsonRpcCall(
      params.rpcSecondary,
      "isBlockhashValid",
      [params.blockhash, { commitment: "confirmed" }],
      params.accessHeaders,
      params.baseOrigin,
    ),
  ]);
  const primaryValid = Boolean((a as { value?: unknown } | null)?.value === true);
  const secondaryValid = Boolean((b as { value?: unknown } | null)?.value === true);
  return {
    blockhash: params.blockhash,
    valid: primaryValid && secondaryValid,
    primaryValid,
    secondaryValid,
    endpoints: [params.rpcPrimary, params.rpcSecondary],
  };
}

/** Reads creator SOL balance byte-for-byte from BOTH endpoints. */
export async function readVerifiedCreatorBalance(
  rpc: SolanaRpc,
  creator: Address,
): Promise<{ readonly exists: boolean; readonly lamports: U64; readonly endpoints: readonly [string, string] }> {
  const res = await rpc.readVerified([creator], { commitment: "confirmed" });
  const [epA, epB] = res.read.endpoints;
  if (!res.read.match || !epA || !epB || epA === epB) {
    throw new Error("Two-endpoint readVerified mismatch while reading creator balance");
  }
  const info = res.accounts[0];
  return {
    exists: info !== null,
    lamports: info?.lamports ?? "0",
    endpoints: [epA, epB],
  };
}

/**
 * Reads a newly created Multisig account from BOTH endpoints via `readVerified` and decodes it
 * with `@opensquadron/squads`, asserting its fields match what the operator entered.
 */
export async function readAndVerifyCreatedMultisig(
  rpc: SolanaRpc,
  expected: {
    readonly multisig: Address;
    readonly createKey: Address;
    readonly members: readonly { key: Address; initiate: boolean; vote: boolean; execute: boolean }[];
    readonly threshold: number;
    readonly timeLockSec: number;
    readonly rentCollector: "vault0" | Address | null;
  },
): Promise<VerifiedCreatedMultisig> {
  const res = await rpc.readVerified([expected.multisig], { commitment: "confirmed" });
  const [epA, epB] = res.read.endpoints;
  if (!res.read.match || !epA || !epB || epA === epB) {
    throw new Error(`Two-endpoint readVerified mismatch while reading new multisig ${expected.multisig}`);
  }
  const info = res.accounts[0];
  if (!info) {
    throw new Error(`New multisig account ${expected.multisig} not found on both endpoints`);
  }
  decodeMultisig(info);
  const snapshot = squadronSnapshot(info, []);

  if (snapshot.multisig !== expected.multisig) {
    throw new Error(`Decoded multisig ${snapshot.multisig} !== expected ${expected.multisig}`);
  }
  if (snapshot.createKey !== expected.createKey) {
    throw new Error(`On-chain createKey ${snapshot.createKey} !== expected ${expected.createKey}`);
  }
  if (snapshot.configAuthority !== null) {
    throw new Error(`Expected autonomous multisig (configAuthority null), got ${snapshot.configAuthority}`);
  }
  if (snapshot.threshold !== expected.threshold) {
    throw new Error(`On-chain threshold ${snapshot.threshold} !== expected ${expected.threshold}`);
  }
  if (snapshot.timeLockSec !== expected.timeLockSec) {
    throw new Error(`On-chain timeLockSec ${snapshot.timeLockSec} !== expected ${expected.timeLockSec}`);
  }
  const wantCollector =
    expected.rentCollector === "vault0" ? vaultPda(expected.multisig, 0) : expected.rentCollector;
  if (snapshot.rentCollector !== wantCollector) {
    throw new Error(`On-chain rentCollector ${String(snapshot.rentCollector)} !== expected ${String(wantCollector)}`);
  }
  if (snapshot.members.length !== expected.members.length) {
    throw new Error(`On-chain member count ${snapshot.members.length} !== expected ${expected.members.length}`);
  }
  for (const want of expected.members) {
    const got = snapshot.members.find((m) => m.key === want.key);
    if (!got) {
      throw new Error(`Expected member ${want.key} missing from on-chain multisig ${expected.multisig}`);
    }
    if (got.initiate !== want.initiate || got.vote !== want.vote || got.execute !== want.execute) {
      throw new Error(
        `Member ${want.key} permissions on chain (${got.initiate},${got.vote},${got.execute}) !== expected (${want.initiate},${want.vote},${want.execute})`,
      );
    }
  }
  return {
    snapshot,
    lamports: info.lamports,
    endpoints: [epA, epB],
  };
}
