/**
 * Jupiter Aggregator v6 Borsh `Swap` and `CandidateSwap` enum layouts from the on-chain
 * Anchor IDL (`C88XWfp26heEmDkmfSzeXP7Fd7GQJ2j9dDTUsyiZbUTa`, pinned at slot 477,509,961).
 *
 * Matches Android's `opensquadron.chaincore.decode.extra.JupiterSwapVariants` entry for entry
 * so TypeScript and Kotlin decode the same venue labels for every supported route.
 */
import type { ByteCursor } from "./bytes.ts";

type SwapLayout =
  | "EMPTY"
  | "BOOL"
  | "ENUM2"
  | "ENUM3"
  | "ENUM8"
  | "U8"
  | "U32"
  | "U64"
  | "U128"
  | "U64_BOOL"
  | "BOOL_BOOL"
  | "BOOL_U8"
  | "U8_U8"
  | "U8_U32"
  | "U64_U64"
  | "U8_BOOL_BOOL"
  | "U8_U8_U32_U32"
  | "ENUM2_BOOL"
  | "ENUM2_U32"
  | "ENUM2_U64_U64"
  | "ENUM2_OPT_U8"
  | "ENUM2_BYTES"
  | "U64X6"
  | "REMAINING_INFO"
  | "BOOL_OPT_REMAINING_INFO"
  | "U64_48_BOOL"
  | "U64X2_48_BOOL"
  | "U64X4_48_BOOL"
  | "DYNAMIC_V1"
  | "DYNAMIC_V2";

type SwapVariantSpec = readonly [label: string, layout: SwapLayout];

const SWAP_SPECS: readonly SwapVariantSpec[] = [
  ["Saber", "EMPTY"], // 0
  ["SaberAddDecimalsDeposit", "EMPTY"], // 1
  ["SaberAddDecimalsWithdraw", "EMPTY"], // 2
  ["TokenSwap", "EMPTY"], // 3
  ["Sencha", "EMPTY"], // 4
  ["Step", "EMPTY"], // 5
  ["Cropper", "EMPTY"], // 6
  ["Raydium", "EMPTY"], // 7
  ["Crema", "BOOL"], // 8
  ["Lifinity", "EMPTY"], // 9
  ["Mercurial", "EMPTY"], // 10
  ["Cykura", "EMPTY"], // 11
  ["Serum", "ENUM2"], // 12
  ["MarinadeDeposit", "EMPTY"], // 13
  ["MarinadeUnstake", "EMPTY"], // 14
  ["Aldrin", "ENUM2"], // 15
  ["AldrinV2", "ENUM2"], // 16
  ["Whirlpool", "BOOL"], // 17
  ["Invariant", "BOOL"], // 18
  ["Meteora", "EMPTY"], // 19
  ["GooseFX", "EMPTY"], // 20
  ["DeltaFi", "BOOL"], // 21
  ["Balansol", "EMPTY"], // 22
  ["MarcoPolo", "BOOL"], // 23
  ["Dradex", "ENUM2"], // 24
  ["LifinityV2", "EMPTY"], // 25
  ["Raydium CLMM", "EMPTY"], // 26
  ["OpenBook", "ENUM2"], // 27
  ["Phoenix", "ENUM2"], // 28
  ["Symmetry", "U64_U64"], // 29
  ["TokenSwapV2", "EMPTY"], // 30
  ["HeliumTreasuryManagementRedeemV0", "EMPTY"], // 31
  ["StakeDexStakeWrappedSol", "EMPTY"], // 32
  ["StakeDexSwapViaStake", "U32"], // 33
  ["GooseFXV2", "EMPTY"], // 34
  ["Perps", "EMPTY"], // 35
  ["PerpsAddLiquidity", "EMPTY"], // 36
  ["PerpsRemoveLiquidity", "EMPTY"], // 37
  ["Meteora DLMM", "EMPTY"], // 38
  ["OpenBook V2", "ENUM2"], // 39
  ["Raydium CLMM", "EMPTY"], // 40
  ["StakeDexPrefundWithdrawStakeAndDepositStake", "U32"], // 41
  ["Clone", "U8_BOOL_BOOL"], // 42
  ["SanctumS", "U8_U8_U32_U32"], // 43
  ["SanctumSAddLiquidity", "U8_U32"], // 44
  ["SanctumSRemoveLiquidity", "U8_U32"], // 45
  ["Raydium CP", "EMPTY"], // 46
  ["Whirlpool", "BOOL_OPT_REMAINING_INFO"], // 47
  ["OneIntro", "EMPTY"], // 48
  ["PumpWrappedBuy", "EMPTY"], // 49
  ["PumpWrappedSell", "EMPTY"], // 50
  ["PerpsV2", "EMPTY"], // 51
  ["PerpsV2AddLiquidity", "EMPTY"], // 52
  ["PerpsV2RemoveLiquidity", "EMPTY"], // 53
  ["MoonshotWrappedBuy", "EMPTY"], // 54
  ["MoonshotWrappedSell", "EMPTY"], // 55
  ["Stabble Stable Swap", "EMPTY"], // 56
  ["Stabble Weighted Swap", "EMPTY"], // 57
  ["Obric", "BOOL"], // 58
  ["FoxBuyFromEstimatedCost", "EMPTY"], // 59
  ["FoxClaimPartial", "BOOL"], // 60
  ["SolFi", "BOOL"], // 61
  ["SolayerDelegateNoInit", "EMPTY"], // 62
  ["SolayerUndelegateNoInit", "EMPTY"], // 63
  ["TokenMill", "ENUM2"], // 64
  ["DaosFunBuy", "EMPTY"], // 65
  ["DaosFunSell", "EMPTY"], // 66
  ["ZeroFi", "EMPTY"], // 67
  ["StakeDexWithdrawWrappedSol", "EMPTY"], // 68
  ["VirtualsBuy", "EMPTY"], // 69
  ["VirtualsSell", "EMPTY"], // 70
  ["Perena", "U8_U8"], // 71
  ["PumpSwapBuy", "EMPTY"], // 72
  ["PumpSwapSell", "EMPTY"], // 73
  ["Gamma", "EMPTY"], // 74
  ["Meteora DLMM", "REMAINING_INFO"], // 75
  ["Woofi", "EMPTY"], // 76
  ["Meteora DAMM v2", "EMPTY"], // 77
  ["MeteoraDynamicBondingCurveSwap", "EMPTY"], // 78
  ["Stabble Stable Swap", "EMPTY"], // 79
  ["Stabble Weighted Swap", "EMPTY"], // 80
  ["RaydiumLaunchlabBuy", "U64"], // 81
  ["RaydiumLaunchlabSell", "U64"], // 82
  ["BoopdotfunWrappedBuy", "EMPTY"], // 83
  ["BoopdotfunWrappedSell", "EMPTY"], // 84
  ["Plasma", "ENUM2"], // 85
  ["GoonFi", "BOOL_U8"], // 86
  ["HumidiFi", "U64_BOOL"], // 87
  ["MeteoraDynamicBondingCurveSwapWithRemainingAccounts", "EMPTY"], // 88
  ["TesseraV", "ENUM2"], // 89
  ["PumpWrappedBuyV2", "EMPTY"], // 90
  ["PumpWrappedSellV2", "EMPTY"], // 91
  ["PumpSwapBuyV2", "EMPTY"], // 92
  ["PumpSwapSellV2", "EMPTY"], // 93
  ["Heaven", "BOOL"], // 94
  ["SolFi", "BOOL"], // 95
  ["Aquifer", "EMPTY"], // 96
  ["PumpWrappedBuyV3", "EMPTY"], // 97
  ["PumpWrappedSellV3", "EMPTY"], // 98
  ["PumpSwapBuyV3", "EMPTY"], // 99
  ["PumpSwapSellV3", "EMPTY"], // 100
  ["JupiterLendDeposit", "EMPTY"], // 101
  ["JupiterLendRedeem", "EMPTY"], // 102
  ["DefiTuna", "BOOL_OPT_REMAINING_INFO"], // 103
  ["AlphaQ", "BOOL"], // 104
  ["Raydium", "EMPTY"], // 105
  ["SarosDlmm", "BOOL"], // 106
  ["Futarchy", "ENUM2"], // 107
  ["Meteora DAMM v2", "EMPTY"], // 108
  ["Obsidian", "EMPTY"], // 109
  ["WhaleStreet", "ENUM2"], // 110
  ["DynamicV1", "DYNAMIC_V1"], // 111
  ["PumpWrappedBuyV4", "EMPTY"], // 112
  ["PumpWrappedSellV4", "EMPTY"], // 113
  ["CarrotIssue", "EMPTY"], // 114
  ["CarrotRedeem", "EMPTY"], // 115
  ["Manifest", "ENUM2"], // 116
  ["BisonFi", "BOOL"], // 117
  ["HumidiFi", "U64_BOOL"], // 118
  ["PerenaStar", "BOOL"], // 119
  ["JupiterRfqV2", "ENUM2_BYTES"], // 120
  ["GoonFi", "BOOL"], // 121
  ["Scorch", "U128"], // 122
  ["VaultLiquidUnstake", "U64X6"], // 123
  ["XOrca", "EMPTY"], // 124
  ["Quantum", "ENUM2"], // 125
  ["WhaleStreetV2", "ENUM2_U64_U64"], // 126
  ["Riptide", "BOOL"], // 127
  ["RunnerRodeo", "EMPTY"], // 128
  ["TaurusFi", "BOOL"], // 129
  ["Omnipair", "EMPTY"], // 130
  ["MSwap", "EMPTY"], // 131
  ["Hylo", "ENUM8"], // 132
  ["VoltrDeposit", "EMPTY"], // 133
  ["VoltrWithdraw", "EMPTY"], // 134
  ["SanctumSV2", "U8_U8_U32_U32"], // 135
  ["LemmingsFi", "BOOL"], // 136
  ["ScaleVmmBuy", "EMPTY"], // 137
  ["ScaleVmmSell", "EMPTY"], // 138
  ["ScaleAmmBuy", "EMPTY"], // 139
  ["ScaleAmmSell", "EMPTY"], // 140
  ["BisonFi", "BOOL"], // 141
  ["Trends", "EMPTY"], // 142
  ["HumaDeposit", "EMPTY"], // 143
  ["HumaInstantWithdraw", "EMPTY"], // 144
  ["Kipseli", "BOOL"], // 145
  ["DynamicV2", "DYNAMIC_V2"], // 146
  ["PumpSwapBuyV3WithCashbackClaim", "EMPTY"], // 147
  ["PumpSwapSellV3WithCashbackClaim", "EMPTY"], // 148
  ["PumpWrappedBuyV4WithCashbackClaim", "EMPTY"], // 149
  ["PumpWrappedSellV4WithCashbackClaim", "EMPTY"], // 150
  ["GoonFi", "BOOL"], // 151
  ["PumpWrappedBuyV5", "BOOL"], // 152
  ["PumpWrappedSellV5", "BOOL"], // 153
  ["ZeroFi", "EMPTY"], // 154
  ["BisonFiPredict", "ENUM2_BOOL"], // 155
  ["Byreal", "EMPTY"], // 156
  ["Flux", "U64_BOOL"], // 157
  ["VaultLiquidSellLst", "EMPTY"], // 158
  ["VaultLiquidBuyLst", "U64"], // 159
  ["KipseliV2", "BOOL"], // 160
  ["Deriverse", "ENUM2_U32"], // 161
  ["Hadron", "BOOL"], // 162
  ["BinaryFi", "EMPTY"], // 163
  ["Metric", "BOOL"], // 164
  ["JupiterLendDexSwap", "BOOL"], // 165
  ["Gatorswap", "BOOL"], // 166
  ["Flint", "BOOL_BOOL"], // 167
  ["Denali", "BOOL"], // 168
  ["PerenaStarV2Deposit", "EMPTY"], // 169
  ["PerenaStarV2WithdrawFromExternal", "U8"], // 170
  ["SanctumSols", "ENUM3"], // 171
  ["HyloV2", "ENUM8"], // 172
  ["SanctumPamm", "EMPTY"], // 173
  ["Archer", "ENUM2"], // 174
  ["TrenchWrappedBuy", "EMPTY"], // 175
  ["TrenchWrappedSell", "EMPTY"], // 176
  ["BisonFi", "BOOL"], // 177
  ["TesseraV", "ENUM2"], // 178
  ["Stableswap", "EMPTY"], // 179
  ["BinaryFiV2", "EMPTY"], // 180
  ["KipseliV3", "BOOL"], // 181
  ["PerenaStarV2TrancheDeposit", "ENUM2"], // 182
  ["PerenaStarV2TrancheWithdrawFromExternal", "ENUM2_OPT_U8"], // 183
  ["Quay", "BOOL"], // 184
  ["HumidiFi", "U64_48_BOOL"], // 185
  ["HumidiFi", "U64X2_48_BOOL"], // 186
  ["PumpWrappedBuyV6", "BOOL_BOOL"], // 187
  ["HyloRouter", "EMPTY"], // 188
  ["Memefun", "BOOL"], // 189
  ["HumidiFi", "U64X4_48_BOOL"], // 190
  ["PumpWrappedBuyV7", "BOOL_BOOL"], // 191
  ["PumpWrappedSellV6", "BOOL"], // 192
  ["PumpSwapBuyV4", "BOOL"], // 193
  ["PumpSwapSellV4", "BOOL"], // 194
  ["ZeroFi", "EMPTY"], // 195
  ["DenaliV2", "BOOL"], // 196
  ["QuantumV2", "ENUM2"], // 197
  ["DrFraudsworthSolBuy", "EMPTY"], // 198
  ["DrFraudsworthSolSell", "BOOL"], // 199
  ["DrFraudsworthSplBuy", "EMPTY"], // 200
  ["DrFraudsworthSplSell", "EMPTY"], // 201
  ["DrFraudsworthVaultConvert", "EMPTY"], // 202
  ["BisonFi", "BOOL"], // 203
  ["GoonFi", "BOOL"], // 204
  ["BisonFi", "BOOL"], // 205
  ["KipseliV4", "BOOL"], // 206
  ["ScorchV2", "U128"], // 207
  ["TesseraV", "ENUM2"], // 208
  ["QuantumV3", "ENUM2"], // 209
  ["Meteora DLMM", "REMAINING_INFO"], // 210
  ["HyloRouterV2", "EMPTY"], // 211
  ["BinaryFiV3", "EMPTY"], // 212
  ["HadronV2", "BOOL"], // 213
  ["ObsidianV2", "EMPTY"], // 214
  ["RiptideV2", "BOOL"], // 215
  ["BinaryFiV4", "EMPTY"], // 216
  ["LendReferralDepositUnderlying", "EMPTY"], // 217
  ["LendReferralRedeemToUnderlying", "EMPTY"], // 218
  ["LendReferralDepositFToken", "EMPTY"], // 219
  ["LendReferralRedeemToFToken", "EMPTY"], // 220
];

const CANDIDATE_SPECS: readonly SwapVariantSpec[] = [
  ["HumidiFi", "U64_BOOL"], // 0
  ["TesseraV", "ENUM2"], // 1
  ["HumidiFi", "U64_BOOL"], // 2
  ["Raydium", "EMPTY"], // 3
  ["Raydium CLMM", "EMPTY"], // 4
  ["Whirlpool", "BOOL"], // 5
  ["ZeroFi", "EMPTY"], // 6
  ["BisonFi", "BOOL"], // 7
  ["GoonFi", "BOOL"], // 8
  ["GoonFi", "BOOL"], // 9
  ["Whirlpool", "BOOL_OPT_REMAINING_INFO"], // 10
  ["ZeroFi", "EMPTY"], // 11
  ["BisonFi", "BOOL"], // 12
  ["Raydium CLMM", "EMPTY"], // 13
  ["TesseraV", "ENUM2"], // 14
  ["HumidiFi", "U64_48_BOOL"], // 15
  ["HumidiFi", "U64X2_48_BOOL"], // 16
  ["HumidiFi", "U64X4_48_BOOL"], // 17
  ["ZeroFi", "EMPTY"], // 18
  ["BisonFi", "BOOL"], // 19
  ["GoonFi", "BOOL"], // 20
  ["BisonFi", "BOOL"], // 21
  ["TesseraV", "ENUM2"], // 22
];

function readRemainingAccountsInfo(cursor: ByteCursor): void {
  const sliceCount = cursor.count(2);
  for (let i = 0; i < sliceCount; i++) {
    cursor.u8(); // accounts_type
    cursor.u8(); // length
  }
}

function readCandidateSwap(cursor: ByteCursor): string {
  const tag = cursor.u8();
  const spec = CANDIDATE_SPECS[tag];
  if (!spec) throw new Error(`Unsupported CandidateSwap variant ${tag}`);
  readPayload(cursor, spec[1]);
  return spec[0];
}

function readPayload(cursor: ByteCursor, layout: SwapLayout): string[] | null {
  switch (layout) {
    case "EMPTY":
      return null;
    case "BOOL":
      cursor.bool();
      return null;
    case "ENUM2":
      cursor.enumTag(2);
      return null;
    case "ENUM3":
      cursor.enumTag(3);
      return null;
    case "ENUM8":
      cursor.enumTag(8);
      return null;
    case "U8":
      cursor.skip(1);
      return null;
    case "U32":
      cursor.skip(4);
      return null;
    case "U64":
      cursor.skip(8);
      return null;
    case "U128":
      cursor.skip(16);
      return null;
    case "U64_BOOL":
      cursor.skip(8);
      cursor.bool();
      return null;
    case "BOOL_BOOL":
      cursor.bool();
      cursor.bool();
      return null;
    case "BOOL_U8":
      cursor.bool();
      cursor.skip(1);
      return null;
    case "U8_U8":
      cursor.skip(2);
      return null;
    case "U8_U32":
      cursor.skip(5);
      return null;
    case "U64_U64":
      cursor.skip(16);
      return null;
    case "U8_BOOL_BOOL":
      cursor.skip(1);
      cursor.bool();
      cursor.bool();
      return null;
    case "U8_U8_U32_U32":
      cursor.skip(10);
      return null;
    case "ENUM2_BOOL":
      cursor.enumTag(2);
      cursor.bool();
      return null;
    case "ENUM2_U32":
      cursor.enumTag(2);
      cursor.skip(4);
      return null;
    case "ENUM2_U64_U64":
      cursor.enumTag(2);
      cursor.skip(16);
      return null;
    case "ENUM2_OPT_U8":
      cursor.enumTag(2);
      cursor.option(() => cursor.u8());
      return null;
    case "ENUM2_BYTES":
      cursor.enumTag(2);
      cursor.skip(cursor.count(1));
      return null;
    case "U64X6":
      cursor.skip(48);
      return null;
    case "REMAINING_INFO":
      readRemainingAccountsInfo(cursor);
      return null;
    case "BOOL_OPT_REMAINING_INFO":
      cursor.bool();
      cursor.option(() => readRemainingAccountsInfo(cursor));
      return null;
    case "U64_48_BOOL":
      cursor.skip(56);
      cursor.bool();
      return null;
    case "U64X2_48_BOOL":
      cursor.skip(64);
      cursor.bool();
      return null;
    case "U64X4_48_BOOL":
      cursor.skip(80);
      cursor.bool();
      return null;
    case "DYNAMIC_V1": {
      const count = cursor.count(1);
      if (count === 0) throw new Error("Empty DynamicV1 candidate swaps");
      const labels: string[] = [];
      for (let i = 0; i < count; i++) labels.push(readCandidateSwap(cursor));
      cursor.option(() => cursor.u8());
      return labels;
    }
    case "DYNAMIC_V2": {
      const count = cursor.count(5);
      if (count === 0) throw new Error("Empty DynamicV2 candidate swaps");
      const labels: string[] = [];
      for (let i = 0; i < count; i++) {
        labels.push(readCandidateSwap(cursor));
        cursor.u32(); // bps
      }
      cursor.u8(); // max_split_quote_calls
      cursor.u8(); // max_split_candidates
      return labels;
    }
  }
}

/** Reads one Borsh `Swap` enum value and returns its venue label(s). */
export function readJupiterSwapVariant(cursor: ByteCursor): string[] {
  const tag = cursor.u8();
  const spec = SWAP_SPECS[tag];
  if (!spec) throw new Error(`Unsupported Jupiter Swap variant ${tag}`);
  return readPayload(cursor, spec[1]) ?? [spec[0]];
}
