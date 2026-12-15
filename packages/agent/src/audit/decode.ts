/**
 * Proposal decoding and optional unsigned pre-approval simulation for the auditor duty.
 *
 * Requires the same verified proposal, transaction and multisig for configuration or lookup reads.
 * A changed context blocks this audit. Unchecked token endpoint disagreement raises a Stop.
 * Never signs or sends any transaction.
 */
import { PublicKey, type AddressLookupTableAccount } from "@solana/web3.js";
import type {
  Address, DecodedAction, Finding, Ix, PerpsVenue, ProposalView, RiskFlag, Rpc,
  SimulationCheck, SquadronSnapshot, UnixMs,
} from "@opensquadron/contracts";
import {
  EndpointMismatchError, decodeConfigTransaction, decodeInstructions, decompileStoredMessage,
  parseStoredMessage, simulateInnerAsVault,
} from "@opensquadron/decode";
import type { DecodeContext } from "@opensquadron/decode";
import { decodeMintAccount, hasDistinctHosts } from "@opensquadron/intel";
import { loadProposalContext, vaultPda } from "@opensquadron/squads";
import { publicRead } from "./checks.ts";
import type { AuditReadOnlyRpc } from "./types.ts";

const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const SPL_TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

export interface DecodeAuditProposalOptions {
  venues?: readonly Pick<PerpsVenue, "decode">[];
  now: UnixMs;
}

export interface DecodedAuditProposal {
  proposal: ProposalView;
  encoding?: "borsh" | "compact";
  lookupTables: AddressLookupTableAccount[];
  extraFindings: Finding[];
}

function parseInnerMessage(bytes: Uint8Array): {
  stored: ReturnType<typeof parseStoredMessage>;
  encoding: "compact" | "borsh";
} {
  // `@opensquadron/squads` `loadProposals` serializes `innerMessageB64` with `transactionMessageBeet`
  // (compact SmallVec), while raw VaultTransaction account slices use Borsh u32 vectors.
  try {
    return { stored: parseStoredMessage(bytes, "compact"), encoding: "compact" };
  } catch (compactError) {
    try {
      return { stored: parseStoredMessage(bytes, "borsh"), encoding: "borsh" };
    } catch {
      throw compactError;
    }
  }
}

function verifiedOk(read: ProposalView["read"]): boolean {
  return read.match && hasDistinctHosts(read.endpoints);
}

function mismatchedRead(read: ProposalView["read"]): ProposalView["read"] {
  return { ...publicRead(read), match: false };
}

function decodeFinding(kind: string, detail: string, snapshot: SquadronSnapshot, now: UnixMs, endpoint: string): Finding {
  return {
    check: "proposal.decode",
    verdict: "review",
    title: kind === "batch"
      ? "Batch proposal could not be decoded for automatic review"
      : "Proposal instructions could not be decoded",
    inputs: { kind, reason: detail },
    sources: [{
      value: `proposal kind ${kind}`,
      source: "chain",
      observedAt: now,
      slot: snapshot.slot,
      stale: false,
      endpoint,
    }],
  };
}

/**
 * Resolves mint and decimals for source token accounts referenced by unchecked SPL Token / Token-2022
 * transfer instructions (tag 3, 9 bytes) so they decode as transfers instead of `unknown`.
 */
async function resolveUncheckedTokenAccounts(
  rpc: AuditReadOnlyRpc,
  instructions: readonly Ix[],
  slot: number,
): Promise<{ context: DecodeContext; mismatch?: ProposalView["read"] }> {
  const sources = new Set<Address>();
  for (const ix of instructions) {
    if (ix.programId !== SPL_TOKEN_PROGRAM && ix.programId !== SPL_TOKEN_2022_PROGRAM) continue;
    const raw = Buffer.from(ix.dataB64, "base64");
    if (raw.length === 9 && raw[0] === 3 && ix.keys.length >= 3) {
      const from = ix.keys[0]?.pubkey;
      if (from) sources.add(from);
    }
  }
  if (sources.size === 0) return { context: {} };

  const sourceList = [...sources];
  const tokenRes = await rpc.readVerified(sourceList, { minContextSlot: slot });
  if (!verifiedOk(tokenRes.read)) return { context: {}, mismatch: mismatchedRead(tokenRes.read) };

  const mintByAccount = new Map<Address, Address>();
  const mints = new Set<Address>();
  for (let i = 0; i < sourceList.length; i++) {
    const addr = sourceList[i]!;
    const info = tokenRes.accounts[i];
    if (!info || info.address !== addr) continue;
    if (info.owner !== SPL_TOKEN_PROGRAM && info.owner !== SPL_TOKEN_2022_PROGRAM) continue;
    const bytes = Buffer.from(info.dataB64, "base64");
    if (bytes.length < 165) continue;
    const mint = new PublicKey(bytes.subarray(0, 32)).toBase58();
    mintByAccount.set(addr, mint);
    mints.add(mint);
  }
  if (mints.size === 0) return { context: {} };

  const mintList = [...mints];
  const mintRes = await rpc.readVerified(mintList, { minContextSlot: slot });
  if (!verifiedOk(mintRes.read)) return { context: {}, mismatch: mismatchedRead(mintRes.read) };

  const decimalsByMint = new Map<Address, number>();
  for (let i = 0; i < mintList.length; i++) {
    const mintAddr = mintList[i]!;
    const info = mintRes.accounts[i];
    if (!info || info.address !== mintAddr) continue;
    try {
      decimalsByMint.set(mintAddr, decodeMintAccount(info).decimals);
    } catch {
      // Leave undecodable mint absent; instruction falls back to `unknown`.
    }
  }

  const tokenAccounts = new Map<Address, { mint: Address; decimals: number }>();
  for (const [account, mint] of mintByAccount) {
    const decimals = decimalsByMint.get(mint);
    if (decimals !== undefined) tokenAccounts.set(account, { mint, decimals });
  }
  return { context: tokenAccounts.size > 0 ? { tokenAccounts } : {} };
}

/**
 * Decodes a `ProposalView` loaded from chain. Vault messages are decoded through their verified
 * lookup tables, venue decoders and core decoders; config proposals through `decodeConfigTransaction`;
 * batch proposals produce an explicit `proposal.decode` review finding rather than a silent pass.
 */
export async function decodeAuditProposal(
  rpc: AuditReadOnlyRpc,
  snapshot: SquadronSnapshot,
  view: ProposalView,
  options: DecodeAuditProposalOptions,
): Promise<DecodedAuditProposal> {
  return decodeAuditProposalInWindow(rpc, snapshot, view, options, AbortSignal.timeout(60_000));
}

/** Share one deadline across a history scan. Only the regular entry point is public. */
export async function decodeAuditProposalInWindow(
  rpc: AuditReadOnlyRpc, snapshot: SquadronSnapshot, view: ProposalView,
  options: DecodeAuditProposalOptions, signal: AbortSignal,
): Promise<DecodedAuditProposal> {
  signal.throwIfAborted();
  if (view.multisig !== snapshot.multisig) throw new Error("Proposal belongs to a different squadron");
  const endpoint = publicRead(view.read).endpoints[0];

  // Fixture sources may supply actions without a stored vault message. Always recheck config bodies.
  if (view.actions.length > 0 && view.kind !== "config" && !view.innerMessageB64) {
    return { proposal: view, lookupTables: [], extraFindings: [] };
  }

  const context = () => loadProposalContext(rpc, view, {
    minContextSlot: snapshot.slot, expectedTransactionIndex: snapshot.transactionIndex, signal,
  });
  if (view.kind === "config") {
    const { transaction, read } = await context();
    // Non-actionable rows are still decoded for history. A later roster or
    // removed spending limit must not rewrite their terms or creator role.
    const decoded = decodeConfigTransaction(transaction, snapshot, { proposal: view });
    if (decoded.index !== view.index || decoded.creator !== view.creator) throw new Error("Config transaction changed");
    return {
      proposal: { ...view, read, actions: decoded.actions, flags: decoded.flags },
      lookupTables: [],
      extraFindings: [],
    };
  }

  if (view.kind === "batch") {
    return {
      proposal: view,
      lookupTables: [],
      extraFindings: [decodeFinding("batch", "unsupportedBatchKind", snapshot, options.now, endpoint)],
    };
  }

  if (!view.innerMessageB64) {
    return {
      proposal: view,
      lookupTables: [],
      extraFindings: [decodeFinding("vault", "missingInnerMessage", snapshot, options.now, endpoint)],
    };
  }

  const bytes = new Uint8Array(Buffer.from(view.innerMessageB64, "base64"));
  const { stored, encoding } = parseInnerMessage(bytes);
  const { lookupTables, read } = stored.addressTableLookups.length ? await context() : { lookupTables: [], read: view.read };
  const instructions = decompileStoredMessage(stored, { encoding, lookupTables });
  const floor = Math.max(snapshot.slot, ...read.accounts.map(row => row.slot));
  const resolved = await resolveUncheckedTokenAccounts(rpc, instructions, floor);
  if (resolved.mismatch) {
    return {
      proposal: { ...view, read: resolved.mismatch },
      encoding,
      lookupTables,
      extraFindings: [],
    };
  }

  const actions: DecodedAction[] = [];
  const flags: RiskFlag[] = [];
  const venues = options.venues ?? [];
  const coreAuthoritative = new Set<string>([
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
    "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    "11111111111111111111111111111111",
    "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB",
  ]);
  const vaultAddress = view.vaultIndex !== undefined
    ? snapshot.vaults.find(v => v.index === view.vaultIndex)?.address
    : undefined;
  const decodeContext = {
    ...resolved.context,
    ...(vaultAddress ? { vault: vaultAddress } : {}),
    squadronKeys: new Set<string>([
      snapshot.multisig,
      ...(vaultAddress ? [vaultAddress] : []),
      ...snapshot.vaults.map(v => v.address),
    ]),
  };
  for (const ix of instructions) {
    if (!coreAuthoritative.has(ix.programId)) {
      let venueAction: DecodedAction | null = null;
      for (const venue of venues) {
        const decoded = venue.decode(ix);
        if (decoded !== null) {
          venueAction = decoded;
          break;
        }
      }
      if (venueAction) {
        actions.push(venueAction);
        continue;
      }
    }
    const core = decodeInstructions([ix], decodeContext);
    actions.push(...core.actions);
    flags.push(...core.flags);
  }

  return {
    proposal: { ...view, read, actions, flags },
    encoding,
    lookupTables,
    extraFindings: [],
  };
}

/**
 * Optionally runs unsigned `simulateInnerAsVault` pre-approval simulation when opted in and the
 * proposal does not already carry a simulation check. Never signs or sends any transaction.
 */
export async function maybeSimulateProposal(
  rpc: AuditReadOnlyRpc,
  snapshot: SquadronSnapshot,
  decoded: DecodedAuditProposal,
  options: {
    simulate?: boolean | ((proposal: ProposalView, snapshot: SquadronSnapshot) => Promise<SimulationCheck | undefined>);
    simulateFeePayer?: Address;
  },
): Promise<{ proposal: ProposalView }> {
  const { proposal, lookupTables } = decoded;
  if (proposal.simulation || !options.simulate) return { proposal };

  if (typeof options.simulate === "function") {
    const sim = await options.simulate(proposal, snapshot);
    return { proposal: sim ? { ...proposal, simulation: sim } : proposal };
  }

  if (
    proposal.kind !== "vault"
    || !proposal.innerMessageB64
    || !proposal.read.match
    || !rpc.simulate
    || !rpc.getLatestBlockhash
  ) {
    return { proposal };
  }

  const vaultIndex = proposal.vaultIndex ?? 0;
  const vault = snapshot.vaults.find((v) => v.index === vaultIndex)?.address ?? vaultPda(snapshot.multisig, vaultIndex);
  const feePayer = options.simulateFeePayer ?? proposal.creator;
  if (feePayer === vault) return { proposal };

  try {
    const sim = await simulateInnerAsVault(rpc as Rpc, {
      vault,
      feePayer,
      message: new Uint8Array(Buffer.from(proposal.innerMessageB64, "base64")),
      encoding: decoded.encoding ?? "compact",
      lookupTables,
      read: proposal.read,
      actions: proposal.actions,
    });
    return { proposal: { ...proposal, simulation: sim } };
  } catch (error) {
    if (error instanceof EndpointMismatchError) {
      return { proposal: { ...proposal, read: mismatchedRead(proposal.read) } };
    }
    return { proposal };
  }
}
