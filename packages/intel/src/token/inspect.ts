/**
 * End-to-end token security and holder-concentration inspector.
 * Reads mint authority, freeze authority and Token-2022 extensions from chain through both RPC
 * endpoints (`rpc.readVerified`), then combines only provider endpoints proved by G-M1.
 */
import type { Address, DecodedAction, Finding, ReadOptions, Rpc, UnixMs } from "@opensquadron/contracts";
import { checkToken } from "./checks.ts";
import type { TokenCheckInputs, TokenCheckOptions } from "./checks.ts";
import type { CmcHoldersSummary, CmcTokenClient, CmcTokenSecurity, ProviderOutcome } from "./cmc.ts";
import { readOnchainMint } from "./mint.ts";
import type { OnchainMintRead } from "./mint.ts";

export interface InspectTokenOptions extends Omit<TokenCheckOptions, "now"> {
  mint: Address;
  /** Product RPC client supporting two-endpoint byte-compared `readVerified`. */
  rpc: Pick<Rpc, "readVerified">;
  readOptions?: ReadOptions;
  /** Gate-driven CoinMarketCap token client (`createCmcTokenClient`). */
  cmc?: CmcTokenClient;
  now?: () => UnixMs;
}

export interface TokenInspection {
  mint: Address;
  chain: OnchainMintRead;
  cmcSecurity: ProviderOutcome<CmcTokenSecurity>;
  cmcHolders: ProviderOutcome<CmcHoldersSummary>;
  cmcHoldersCount: ProviderOutcome<number>;
  findings: Finding[];
}

/**
 * Inspect one Solana token mint from chain (both RPC endpoints) and the gated
 * CoinMarketCap endpoints, returning both the raw outcomes and the `token.security` + `token.holders` findings.
 */
export async function inspectToken(options: InspectTokenOptions): Promise<TokenInspection> {
  const now = options.now ?? Date.now;

  const [chain, cmcSecurity, cmcHolders, cmcHoldersCount] = await Promise.all([
    readOnchainMint(options.rpc, options.mint, { readOptions: options.readOptions, now }),
    options.cmc
      ? options.cmc.securityDetail(options.mint)
      : Promise.resolve<ProviderOutcome<CmcTokenSecurity>>({ status: "disabled", reason: "providerNotConfigured" }),
    options.cmc
      ? options.cmc.holdersList(options.mint)
      : Promise.resolve<ProviderOutcome<CmcHoldersSummary>>({ status: "disabled", reason: "providerNotConfigured" }),
    options.cmc
      ? options.cmc.holdersCount(options.mint)
      : Promise.resolve<ProviderOutcome<number>>({ status: "disabled", reason: "providerNotConfigured" }),
  ]);

  const checkInputs: TokenCheckInputs = {
    mint: options.mint,
    chain,
    cmcSecurity,
    cmcHolders,
    cmcHoldersCount,
  };
  const checkOptions: TokenCheckOptions = {
    now: now(),
    maxAgeMs: options.maxAgeMs,
    ...(options.maxTop10HolderPct === undefined ? {} : { maxTop10HolderPct: options.maxTop10HolderPct }),
    ...(options.maxTop1HolderPct === undefined ? {} : { maxTop1HolderPct: options.maxTop1HolderPct }),
    ...(options.minHolderCount === undefined ? {} : { minHolderCount: options.minHolderCount }),
    ...(options.maxTaxPct === undefined ? {} : { maxTaxPct: options.maxTaxPct }),
  };
  const findings = checkToken(checkInputs, checkOptions);

  return {
    mint: options.mint,
    chain,
    cmcSecurity,
    cmcHolders,
    cmcHoldersCount,
    findings,
  };
}

/** Extract unique SPL/Token-2022 mint addresses referenced by decoded proposal actions (skipping native SOL). */
export function extractTokenMints(actions: readonly DecodedAction[]): Address[] {
  const mints = new Set<Address>();
  const add = (mint: Address | "SOL") => {
    if (mint !== "SOL") mints.add(mint);
  };
  for (const action of actions) {
    if (action.kind === "transfer") add(action.asset.mint);
    else if (action.kind === "swap") {
      add(action.sell.mint);
      add(action.buy.mint);
    } else if (action.kind === "perp.open" || action.kind === "perp.close") {
      if (action.collateral) add(action.collateral.asset.mint);
    } else if (action.kind === "perp.collateral") {
      add(action.asset.mint);
    }
  }
  return [...mints];
}

/** Inspect every unique SPL/Token-2022 mint in a proposal's decoded actions, returning all findings in order. */
export async function inspectProposalTokens(
  actions: readonly DecodedAction[],
  options: Omit<InspectTokenOptions, "mint">,
): Promise<Finding[]> {
  const mints = extractTokenMints(actions);
  const findings: Finding[] = [];
  for (const mint of mints) {
    const result = await inspectToken({ ...options, mint });
    findings.push(...result.findings);
  }
  return findings;
}
