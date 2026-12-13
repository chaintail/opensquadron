/**
 * @opensquadron/venue-phoenix / write
 */
export {
  KIT_ACCOUNT_ROLE,
  flagsToKitRole,
  ixToKitInstruction,
  ixToWeb3Instruction,
  kitRoleToFlags,
  kitToIx,
  kitToWeb3Instruction,
  web3ToIx,
} from './kit.ts';
export type { KitAccountMeta, KitAccountRole, KitInstruction } from './kit.ts';

export {
  ACCOUNT_DISCRIMINANTS,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  EMBER_DISCRIMINANTS,
  ETERNAL_DISCRIMINANTS,
  PHOENIX_ATB_HEADER,
  PHOENIX_CANONICAL_MINT,
  PHOENIX_EMBER_VAULT,
  PHOENIX_GLOBAL_VAULT,
  PHOENIX_GTI_HEADER,
  PHOENIX_MARKET_PINS,
  PHOENIX_ORDER_FLAGS,
  PHOENIX_ORDER_SIDE,
  PHOENIX_SELF_TRADE,
  PHOENIX_USDC_ASSET,
  PHOENIX_WITHDRAW_QUEUE,
  REQUIRED_TRADER_CAPABILITY_MASK,
  SYSTEM_PROGRAM_ID,
  TRADER_CAPABILITY,
  buildCreateAssociatedTokenAccountKitIx,
  buildDepositFundsKitIx,
  buildEmberDepositKitIx,
  buildEmberWithdrawKitIx,
  buildPlaceMarketOrderKitIx,
  buildRegisterTraderKitIx,
  buildSplTokenApproveKitIx,
  buildWithdrawFundsKitIx,
  marketPinByAddress,
  phoenixArenaAddress,
  phoenixEmberStateAddress,
  phoenixEmberVaultAddress,
  phoenixGlobalConfigAddress,
  phoenixGlobalVaultAddress,
  phoenixLogAuthorityAddress,
  phoenixSplineCollectionAddress,
  phoenixTraderAddress,
} from './wire.ts';
export type {
  PhoenixMarketOrderPacket,
  PhoenixMarketPin,
  PhoenixOrderFlag,
  PhoenixOrderSide,
  PhoenixSelfTradeBehavior,
} from './wire.ts';

export {
  buildPositionsFromChain,
  decodeArenaHeader,
  decodeGlobalConfiguration,
  decodeOrderbookHeader,
  decodePerpAssetMapFull,
  decodeSplTokenAccount,
  decodeTrader,
  getPhoenixLeverageConstant,
  positionInitialMarginQuoteLots,
  positionMaintenanceMarginQuoteLots,
  solvePhoenixLiquidationTicks,
} from './accounts.ts';
export type {
  ChainPerpAssetMapFull,
  ChainPerpMarketRisk,
  DecodedArenaHeader,
  DecodedGlobalConfiguration,
  DecodedOrderbookHeader,
  DecodedSplTokenAccount,
  DecodedTrader,
  DecodedTraderPosition,
  PhoenixLeverageTier,
} from './accounts.ts';

export {
  decode,
  decodePhoenixInstruction,
  decodePhoenixInstructions,
  explainError,
} from './decode.ts';
export type { PhoenixDecodeResult } from './decode.ts';

export {
  buildOnboardingSubmitRequest,
  createPhoenixOnboarding,
  submitOnboarding,
  verifyRegisterInstructions,
} from './onboarding.ts';
export type {
  BuildRegisterIxsResponse,
  OnboardingFetchFn,
  OnboardingFetchInit,
  OnboardingSubmitReceipt,
  OnboardingSubmitRequest,
  PhoenixOnboardingOptions,
  RawRegisterInstruction,
} from './onboarding.ts';

export {
  PHOENIX_CAPABILITIES,
  PhoenixWriteError,
  buildClose,
  buildCollateral,
  buildDeposit,
  buildExit,
  buildMarketOrder,
  buildOpen,
  buildOuterPrelude,
  buildPhoenixReturn,
  buildWithdraw,
  checkPhoenixReturnSimulation,
  createPhoenixVenue,
  marketsFromChain,
  phoenixIdleBalance,
  positions,
  positionsWithEvidence,
  quote,
  settlement,
  status,
} from './builders.ts';
export type { PhoenixIdleBalance, PhoenixReturn } from './builders.ts';
