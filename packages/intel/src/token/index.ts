/**
 * @opensquadron/intel / token: on-chain mint verification, token security and holder-concentration checks.
 */
export {
  DEFAULT_HOLDERS_MAX_AGE_MS,
  DEFAULT_MAX_DEVELOPER_HOLDING_PCT,
  DEFAULT_MAX_TAX_PCT,
  DEFAULT_MAX_TOP10_HOLDER_PCT,
  DEFAULT_MAX_TOP1_HOLDER_PCT,
  DEFAULT_MIN_HOLDER_COUNT,
  checkToken,
  checkTokenHolders,
  checkTokenSecurity,
} from "./checks.ts";
export type { TokenCheckInputs, TokenCheckOptions } from "./checks.ts";

export {
  TOKEN_2022_EXTENSION,
  decodeMintAccount,
  encodeBase58,
  hasDistinctHosts,
  publicOrigin,
  readOnchainMint,
  sanitizeVerifiedRead,
} from "./mint.ts";
export type {
  DefaultAccountStateKind,
  OnchainMint,
  OnchainMintRead,
  PausableConfigState,
  Token2022Extensions,
  TokenProgramKind,
  TransferFeeConfigState,
  TransferFeeEpochConfig,
  TransferHookState,
} from "./mint.ts";

export {
  CMC_HOLDERS_COUNT_PATH,
  CMC_HOLDERS_LIST_PATH,
  CMC_SECURITY_DETAIL_PATH,
  COINGECKO_ONCHAIN_POOLS_PATH,
  COINGECKO_ONCHAIN_POOL_DETAIL_PATH,
  COINGECKO_ONCHAIN_TOKEN_INFO_PATH,
  parseCmcTokenGate,
  parseCoinGeckoTokenGate,
} from "./gates.ts";
export type { CmcTokenGate, CoinGeckoTokenGate } from "./gates.ts";

export {
  createCmcTokenClient,
  parseCmcHoldersCount,
  parseCmcHoldersList,
  parseCmcSecurityDetail,
  parseWireJson,
} from "./cmc.ts";
export type {
  CmcHolder,
  CmcHoldersSummary,
  CmcSecurityItem,
  CmcSolanaDisplay,
  CmcTokenClient,
  CmcTokenClientOptions,
  CmcTokenSecurity,
  ProviderOutcome,
  TriState,
} from "./cmc.ts";

export {
  extractTokenMints,
  inspectProposalTokens,
  inspectToken,
} from "./inspect.ts";
export type {
  CoinGeckoTokenSource,
  InspectTokenOptions,
  TokenInspection,
} from "./inspect.ts";
