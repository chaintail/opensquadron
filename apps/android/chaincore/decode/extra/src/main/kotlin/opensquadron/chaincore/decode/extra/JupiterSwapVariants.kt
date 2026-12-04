package opensquadron.chaincore.decode.extra

import java.math.BigInteger
import java.util.Base64

internal fun decodeCanonicalBase64(text: String): ByteArray =
    Base64.getDecoder().decode(text).also {
        require(Base64.getEncoder().encodeToString(it) == text) { "Expected canonical base64" }
    }

/** Bounds-checked Borsh cursor. Unsigned 64-bit values stay in BigInteger; never signed Long or floating point. */
internal class ByteCursor(private val bytes: ByteArray) {
    private var offset = 0
    val remaining: Int get() = bytes.size - offset

    fun take(length: Int): ByteArray {
        require(length in 0..remaining) { "Truncated instruction data" }
        return bytes.copyOfRange(offset, offset + length).also { offset += length }
    }

    fun skip(length: Int) {
        require(length in 0..remaining) { "Truncated instruction data" }
        offset += length
    }

    fun byte(): Int {
        require(remaining >= 1) { "Truncated instruction data" }
        return bytes[offset++].toInt() and 0xFF
    }

    fun bool(): Boolean = byte().also { require(it <= 1) { "Invalid bool tag" } } == 1

    fun enumTag(variantCount: Int): Int =
        byte().also { require(it < variantCount) { "Invalid enum tag $it" } }

    fun u16(): Int = byte() or (byte() shl 8)

    fun u32(): Long = byte().toLong() or
        (byte().toLong() shl 8) or
        (byte().toLong() shl 16) or
        (byte().toLong() shl 24)

    fun u64(): BigInteger = BigInteger(1, take(8).reversedArray())

    fun count(minBytesPerItem: Int = 1): Int {
        val size = u32()
        require(minBytesPerItem > 0 && size <= (remaining / minBytesPerItem).toLong()) {
            "Vector length exceeds instruction data"
        }
        return size.toInt()
    }

    fun <T> option(read: () -> T): T? = when (byte()) {
        0 -> null
        1 -> read()
        else -> throw IllegalArgumentException("Invalid option tag")
    }

    fun end() {
        require(remaining == 0) { "Trailing instruction bytes" }
    }
}

internal enum class SwapLayout {
    EMPTY,
    BOOL,
    ENUM2,
    ENUM3,
    ENUM8,
    U8,
    U32,
    U64,
    U128,
    U64_BOOL,
    BOOL_BOOL,
    BOOL_U8,
    U8_U8,
    U8_U32,
    U64_U64,
    U8_BOOL_BOOL,
    U8_U8_U32_U32,
    ENUM2_BOOL,
    ENUM2_U32,
    ENUM2_U64_U64,
    ENUM2_OPT_U8,
    ENUM2_BYTES,
    U64X6,
    REMAINING_INFO,
    BOOL_OPT_REMAINING_INFO,
    U64_48_BOOL,
    U64X2_48_BOOL,
    U64X4_48_BOOL,
    DYNAMIC_V1,
    DYNAMIC_V2,
}

internal data class SwapVariantSpec(val label: String, val layout: SwapLayout)

/**
 * Swap and CandidateSwap enum layouts from the on-chain Jupiter v6 Anchor IDL
 * (`C88XWfp26heEmDkmfSzeXP7Fd7GQJ2j9dDTUsyiZbUTa`, pinned at slot 477,509,961).
 */
internal object JupiterSwapVariants {
    private val swapSpecs: List<SwapVariantSpec> = listOf(
        SwapVariantSpec("Saber", SwapLayout.EMPTY), // 0: Saber
        SwapVariantSpec("SaberAddDecimalsDeposit", SwapLayout.EMPTY), // 1: SaberAddDecimalsDeposit
        SwapVariantSpec("SaberAddDecimalsWithdraw", SwapLayout.EMPTY), // 2: SaberAddDecimalsWithdraw
        SwapVariantSpec("TokenSwap", SwapLayout.EMPTY), // 3: TokenSwap
        SwapVariantSpec("Sencha", SwapLayout.EMPTY), // 4: Sencha
        SwapVariantSpec("Step", SwapLayout.EMPTY), // 5: Step
        SwapVariantSpec("Cropper", SwapLayout.EMPTY), // 6: Cropper
        SwapVariantSpec("Raydium", SwapLayout.EMPTY), // 7: Raydium
        SwapVariantSpec("Crema", SwapLayout.BOOL), // 8: Crema
        SwapVariantSpec("Lifinity", SwapLayout.EMPTY), // 9: Lifinity
        SwapVariantSpec("Mercurial", SwapLayout.EMPTY), // 10: Mercurial
        SwapVariantSpec("Cykura", SwapLayout.EMPTY), // 11: Cykura
        SwapVariantSpec("Serum", SwapLayout.ENUM2), // 12: Serum
        SwapVariantSpec("MarinadeDeposit", SwapLayout.EMPTY), // 13: MarinadeDeposit
        SwapVariantSpec("MarinadeUnstake", SwapLayout.EMPTY), // 14: MarinadeUnstake
        SwapVariantSpec("Aldrin", SwapLayout.ENUM2), // 15: Aldrin
        SwapVariantSpec("AldrinV2", SwapLayout.ENUM2), // 16: AldrinV2
        SwapVariantSpec("Whirlpool", SwapLayout.BOOL), // 17: Whirlpool
        SwapVariantSpec("Invariant", SwapLayout.BOOL), // 18: Invariant
        SwapVariantSpec("Meteora", SwapLayout.EMPTY), // 19: Meteora
        SwapVariantSpec("GooseFX", SwapLayout.EMPTY), // 20: GooseFX
        SwapVariantSpec("DeltaFi", SwapLayout.BOOL), // 21: DeltaFi
        SwapVariantSpec("Balansol", SwapLayout.EMPTY), // 22: Balansol
        SwapVariantSpec("MarcoPolo", SwapLayout.BOOL), // 23: MarcoPolo
        SwapVariantSpec("Dradex", SwapLayout.ENUM2), // 24: Dradex
        SwapVariantSpec("LifinityV2", SwapLayout.EMPTY), // 25: LifinityV2
        SwapVariantSpec("Raydium CLMM", SwapLayout.EMPTY), // 26: RaydiumClmm
        SwapVariantSpec("OpenBook", SwapLayout.ENUM2), // 27: Openbook
        SwapVariantSpec("Phoenix", SwapLayout.ENUM2), // 28: Phoenix
        SwapVariantSpec("Symmetry", SwapLayout.U64_U64), // 29: Symmetry
        SwapVariantSpec("TokenSwapV2", SwapLayout.EMPTY), // 30: TokenSwapV2
        SwapVariantSpec("HeliumTreasuryManagementRedeemV0", SwapLayout.EMPTY), // 31: HeliumTreasuryManagementRedeemV0
        SwapVariantSpec("StakeDexStakeWrappedSol", SwapLayout.EMPTY), // 32: StakeDexStakeWrappedSol
        SwapVariantSpec("StakeDexSwapViaStake", SwapLayout.U32), // 33: StakeDexSwapViaStake
        SwapVariantSpec("GooseFXV2", SwapLayout.EMPTY), // 34: GooseFXV2
        SwapVariantSpec("Perps", SwapLayout.EMPTY), // 35: Perps
        SwapVariantSpec("PerpsAddLiquidity", SwapLayout.EMPTY), // 36: PerpsAddLiquidity
        SwapVariantSpec("PerpsRemoveLiquidity", SwapLayout.EMPTY), // 37: PerpsRemoveLiquidity
        SwapVariantSpec("Meteora DLMM", SwapLayout.EMPTY), // 38: MeteoraDlmm
        SwapVariantSpec("OpenBook V2", SwapLayout.ENUM2), // 39: OpenBookV2
        SwapVariantSpec("Raydium CLMM", SwapLayout.EMPTY), // 40: RaydiumClmmV2
        SwapVariantSpec("StakeDexPrefundWithdrawStakeAndDepositStake", SwapLayout.U32), // 41: StakeDexPrefundWithdrawStakeAndDepositStake
        SwapVariantSpec("Clone", SwapLayout.U8_BOOL_BOOL), // 42: Clone
        SwapVariantSpec("SanctumS", SwapLayout.U8_U8_U32_U32), // 43: SanctumS
        SwapVariantSpec("SanctumSAddLiquidity", SwapLayout.U8_U32), // 44: SanctumSAddLiquidity
        SwapVariantSpec("SanctumSRemoveLiquidity", SwapLayout.U8_U32), // 45: SanctumSRemoveLiquidity
        SwapVariantSpec("Raydium CP", SwapLayout.EMPTY), // 46: RaydiumCP
        SwapVariantSpec("Whirlpool", SwapLayout.BOOL_OPT_REMAINING_INFO), // 47: WhirlpoolSwapV2
        SwapVariantSpec("OneIntro", SwapLayout.EMPTY), // 48: OneIntro
        SwapVariantSpec("PumpWrappedBuy", SwapLayout.EMPTY), // 49: PumpWrappedBuy
        SwapVariantSpec("PumpWrappedSell", SwapLayout.EMPTY), // 50: PumpWrappedSell
        SwapVariantSpec("PerpsV2", SwapLayout.EMPTY), // 51: PerpsV2
        SwapVariantSpec("PerpsV2AddLiquidity", SwapLayout.EMPTY), // 52: PerpsV2AddLiquidity
        SwapVariantSpec("PerpsV2RemoveLiquidity", SwapLayout.EMPTY), // 53: PerpsV2RemoveLiquidity
        SwapVariantSpec("MoonshotWrappedBuy", SwapLayout.EMPTY), // 54: MoonshotWrappedBuy
        SwapVariantSpec("MoonshotWrappedSell", SwapLayout.EMPTY), // 55: MoonshotWrappedSell
        SwapVariantSpec("Stabble Stable Swap", SwapLayout.EMPTY), // 56: StabbleStableSwap
        SwapVariantSpec("Stabble Weighted Swap", SwapLayout.EMPTY), // 57: StabbleWeightedSwap
        SwapVariantSpec("Obric", SwapLayout.BOOL), // 58: Obric
        SwapVariantSpec("FoxBuyFromEstimatedCost", SwapLayout.EMPTY), // 59: FoxBuyFromEstimatedCost
        SwapVariantSpec("FoxClaimPartial", SwapLayout.BOOL), // 60: FoxClaimPartial
        SwapVariantSpec("SolFi", SwapLayout.BOOL), // 61: SolFi
        SwapVariantSpec("SolayerDelegateNoInit", SwapLayout.EMPTY), // 62: SolayerDelegateNoInit
        SwapVariantSpec("SolayerUndelegateNoInit", SwapLayout.EMPTY), // 63: SolayerUndelegateNoInit
        SwapVariantSpec("TokenMill", SwapLayout.ENUM2), // 64: TokenMill
        SwapVariantSpec("DaosFunBuy", SwapLayout.EMPTY), // 65: DaosFunBuy
        SwapVariantSpec("DaosFunSell", SwapLayout.EMPTY), // 66: DaosFunSell
        SwapVariantSpec("ZeroFi", SwapLayout.EMPTY), // 67: ZeroFi
        SwapVariantSpec("StakeDexWithdrawWrappedSol", SwapLayout.EMPTY), // 68: StakeDexWithdrawWrappedSol
        SwapVariantSpec("VirtualsBuy", SwapLayout.EMPTY), // 69: VirtualsBuy
        SwapVariantSpec("VirtualsSell", SwapLayout.EMPTY), // 70: VirtualsSell
        SwapVariantSpec("Perena", SwapLayout.U8_U8), // 71: Perena
        SwapVariantSpec("PumpSwapBuy", SwapLayout.EMPTY), // 72: PumpSwapBuy
        SwapVariantSpec("PumpSwapSell", SwapLayout.EMPTY), // 73: PumpSwapSell
        SwapVariantSpec("Gamma", SwapLayout.EMPTY), // 74: Gamma
        SwapVariantSpec("Meteora DLMM", SwapLayout.REMAINING_INFO), // 75: MeteoraDlmmSwapV2
        SwapVariantSpec("Woofi", SwapLayout.EMPTY), // 76: Woofi
        SwapVariantSpec("Meteora DAMM v2", SwapLayout.EMPTY), // 77: MeteoraDammV2
        SwapVariantSpec("MeteoraDynamicBondingCurveSwap", SwapLayout.EMPTY), // 78: MeteoraDynamicBondingCurveSwap
        SwapVariantSpec("Stabble Stable Swap", SwapLayout.EMPTY), // 79: StabbleStableSwapV2
        SwapVariantSpec("Stabble Weighted Swap", SwapLayout.EMPTY), // 80: StabbleWeightedSwapV2
        SwapVariantSpec("RaydiumLaunchlabBuy", SwapLayout.U64), // 81: RaydiumLaunchlabBuy
        SwapVariantSpec("RaydiumLaunchlabSell", SwapLayout.U64), // 82: RaydiumLaunchlabSell
        SwapVariantSpec("BoopdotfunWrappedBuy", SwapLayout.EMPTY), // 83: BoopdotfunWrappedBuy
        SwapVariantSpec("BoopdotfunWrappedSell", SwapLayout.EMPTY), // 84: BoopdotfunWrappedSell
        SwapVariantSpec("Plasma", SwapLayout.ENUM2), // 85: Plasma
        SwapVariantSpec("GoonFi", SwapLayout.BOOL_U8), // 86: GoonFi
        SwapVariantSpec("HumidiFi", SwapLayout.U64_BOOL), // 87: HumidiFi
        SwapVariantSpec("MeteoraDynamicBondingCurveSwapWithRemainingAccounts", SwapLayout.EMPTY), // 88: MeteoraDynamicBondingCurveSwapWithRemainingAccounts
        SwapVariantSpec("TesseraV", SwapLayout.ENUM2), // 89: TesseraV
        SwapVariantSpec("PumpWrappedBuyV2", SwapLayout.EMPTY), // 90: PumpWrappedBuyV2
        SwapVariantSpec("PumpWrappedSellV2", SwapLayout.EMPTY), // 91: PumpWrappedSellV2
        SwapVariantSpec("PumpSwapBuyV2", SwapLayout.EMPTY), // 92: PumpSwapBuyV2
        SwapVariantSpec("PumpSwapSellV2", SwapLayout.EMPTY), // 93: PumpSwapSellV2
        SwapVariantSpec("Heaven", SwapLayout.BOOL), // 94: Heaven
        SwapVariantSpec("SolFi", SwapLayout.BOOL), // 95: SolFiV2
        SwapVariantSpec("Aquifer", SwapLayout.EMPTY), // 96: Aquifer
        SwapVariantSpec("PumpWrappedBuyV3", SwapLayout.EMPTY), // 97: PumpWrappedBuyV3
        SwapVariantSpec("PumpWrappedSellV3", SwapLayout.EMPTY), // 98: PumpWrappedSellV3
        SwapVariantSpec("PumpSwapBuyV3", SwapLayout.EMPTY), // 99: PumpSwapBuyV3
        SwapVariantSpec("PumpSwapSellV3", SwapLayout.EMPTY), // 100: PumpSwapSellV3
        SwapVariantSpec("JupiterLendDeposit", SwapLayout.EMPTY), // 101: JupiterLendDeposit
        SwapVariantSpec("JupiterLendRedeem", SwapLayout.EMPTY), // 102: JupiterLendRedeem
        SwapVariantSpec("DefiTuna", SwapLayout.BOOL_OPT_REMAINING_INFO), // 103: DefiTuna
        SwapVariantSpec("AlphaQ", SwapLayout.BOOL), // 104: AlphaQ
        SwapVariantSpec("Raydium", SwapLayout.EMPTY), // 105: RaydiumV2
        SwapVariantSpec("SarosDlmm", SwapLayout.BOOL), // 106: SarosDlmm
        SwapVariantSpec("Futarchy", SwapLayout.ENUM2), // 107: Futarchy
        SwapVariantSpec("Meteora DAMM v2", SwapLayout.EMPTY), // 108: MeteoraDammV2WithRemainingAccounts
        SwapVariantSpec("Obsidian", SwapLayout.EMPTY), // 109: Obsidian
        SwapVariantSpec("WhaleStreet", SwapLayout.ENUM2), // 110: WhaleStreet
        SwapVariantSpec("DynamicV1", SwapLayout.DYNAMIC_V1), // 111: DynamicV1
        SwapVariantSpec("PumpWrappedBuyV4", SwapLayout.EMPTY), // 112: PumpWrappedBuyV4
        SwapVariantSpec("PumpWrappedSellV4", SwapLayout.EMPTY), // 113: PumpWrappedSellV4
        SwapVariantSpec("CarrotIssue", SwapLayout.EMPTY), // 114: CarrotIssue
        SwapVariantSpec("CarrotRedeem", SwapLayout.EMPTY), // 115: CarrotRedeem
        SwapVariantSpec("Manifest", SwapLayout.ENUM2), // 116: Manifest
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 117: BisonFi
        SwapVariantSpec("HumidiFi", SwapLayout.U64_BOOL), // 118: HumidiFiV2
        SwapVariantSpec("PerenaStar", SwapLayout.BOOL), // 119: PerenaStar
        SwapVariantSpec("JupiterRfqV2", SwapLayout.ENUM2_BYTES), // 120: JupiterRfqV2
        SwapVariantSpec("GoonFi", SwapLayout.BOOL), // 121: GoonFiV2
        SwapVariantSpec("Scorch", SwapLayout.U128), // 122: Scorch
        SwapVariantSpec("VaultLiquidUnstake", SwapLayout.U64X6), // 123: VaultLiquidUnstake
        SwapVariantSpec("XOrca", SwapLayout.EMPTY), // 124: XOrca
        SwapVariantSpec("Quantum", SwapLayout.ENUM2), // 125: Quantum
        SwapVariantSpec("WhaleStreetV2", SwapLayout.ENUM2_U64_U64), // 126: WhaleStreetV2
        SwapVariantSpec("Riptide", SwapLayout.BOOL), // 127: Riptide
        SwapVariantSpec("RunnerRodeo", SwapLayout.EMPTY), // 128: RunnerRodeo
        SwapVariantSpec("TaurusFi", SwapLayout.BOOL), // 129: TaurusFi
        SwapVariantSpec("Omnipair", SwapLayout.EMPTY), // 130: Omnipair
        SwapVariantSpec("MSwap", SwapLayout.EMPTY), // 131: MSwap
        SwapVariantSpec("Hylo", SwapLayout.ENUM8), // 132: Hylo
        SwapVariantSpec("VoltrDeposit", SwapLayout.EMPTY), // 133: VoltrDeposit
        SwapVariantSpec("VoltrWithdraw", SwapLayout.EMPTY), // 134: VoltrWithdraw
        SwapVariantSpec("SanctumSV2", SwapLayout.U8_U8_U32_U32), // 135: SanctumSV2
        SwapVariantSpec("LemmingsFi", SwapLayout.BOOL), // 136: LemmingsFi
        SwapVariantSpec("ScaleVmmBuy", SwapLayout.EMPTY), // 137: ScaleVmmBuy
        SwapVariantSpec("ScaleVmmSell", SwapLayout.EMPTY), // 138: ScaleVmmSell
        SwapVariantSpec("ScaleAmmBuy", SwapLayout.EMPTY), // 139: ScaleAmmBuy
        SwapVariantSpec("ScaleAmmSell", SwapLayout.EMPTY), // 140: ScaleAmmSell
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 141: BisonFiV2
        SwapVariantSpec("Trends", SwapLayout.EMPTY), // 142: Trends
        SwapVariantSpec("HumaDeposit", SwapLayout.EMPTY), // 143: HumaDeposit
        SwapVariantSpec("HumaInstantWithdraw", SwapLayout.EMPTY), // 144: HumaInstantWithdraw
        SwapVariantSpec("Kipseli", SwapLayout.BOOL), // 145: Kipseli
        SwapVariantSpec("DynamicV2", SwapLayout.DYNAMIC_V2), // 146: DynamicV2
        SwapVariantSpec("PumpSwapBuyV3WithCashbackClaim", SwapLayout.EMPTY), // 147: PumpSwapBuyV3WithCashbackClaim
        SwapVariantSpec("PumpSwapSellV3WithCashbackClaim", SwapLayout.EMPTY), // 148: PumpSwapSellV3WithCashbackClaim
        SwapVariantSpec("PumpWrappedBuyV4WithCashbackClaim", SwapLayout.EMPTY), // 149: PumpWrappedBuyV4WithCashbackClaim
        SwapVariantSpec("PumpWrappedSellV4WithCashbackClaim", SwapLayout.EMPTY), // 150: PumpWrappedSellV4WithCashbackClaim
        SwapVariantSpec("GoonFi", SwapLayout.BOOL), // 151: GoonFiV3
        SwapVariantSpec("PumpWrappedBuyV5", SwapLayout.BOOL), // 152: PumpWrappedBuyV5
        SwapVariantSpec("PumpWrappedSellV5", SwapLayout.BOOL), // 153: PumpWrappedSellV5
        SwapVariantSpec("ZeroFi", SwapLayout.EMPTY), // 154: ZeroFiSwapV2
        SwapVariantSpec("BisonFiPredict", SwapLayout.ENUM2_BOOL), // 155: BisonFiPredict
        SwapVariantSpec("Byreal", SwapLayout.EMPTY), // 156: ByrealDynamicV3
        SwapVariantSpec("Flux", SwapLayout.U64_BOOL), // 157: Flux
        SwapVariantSpec("VaultLiquidSellLst", SwapLayout.EMPTY), // 158: VaultLiquidSellLst
        SwapVariantSpec("VaultLiquidBuyLst", SwapLayout.U64), // 159: VaultLiquidBuyLst
        SwapVariantSpec("KipseliV2", SwapLayout.BOOL), // 160: KipseliV2
        SwapVariantSpec("Deriverse", SwapLayout.ENUM2_U32), // 161: Deriverse
        SwapVariantSpec("Hadron", SwapLayout.BOOL), // 162: Hadron
        SwapVariantSpec("BinaryFi", SwapLayout.EMPTY), // 163: BinaryFi
        SwapVariantSpec("Metric", SwapLayout.BOOL), // 164: Metric
        SwapVariantSpec("JupiterLendDexSwap", SwapLayout.BOOL), // 165: JupiterLendDexSwap
        SwapVariantSpec("Gatorswap", SwapLayout.BOOL), // 166: Gatorswap
        SwapVariantSpec("Flint", SwapLayout.BOOL_BOOL), // 167: Flint
        SwapVariantSpec("Denali", SwapLayout.BOOL), // 168: Denali
        SwapVariantSpec("PerenaStarV2Deposit", SwapLayout.EMPTY), // 169: PerenaStarV2Deposit
        SwapVariantSpec("PerenaStarV2WithdrawFromExternal", SwapLayout.U8), // 170: PerenaStarV2WithdrawFromExternal
        SwapVariantSpec("SanctumSols", SwapLayout.ENUM3), // 171: SanctumSols
        SwapVariantSpec("HyloV2", SwapLayout.ENUM8), // 172: HyloV2
        SwapVariantSpec("SanctumPamm", SwapLayout.EMPTY), // 173: SanctumPamm
        SwapVariantSpec("Archer", SwapLayout.ENUM2), // 174: Archer
        SwapVariantSpec("TrenchWrappedBuy", SwapLayout.EMPTY), // 175: TrenchWrappedBuy
        SwapVariantSpec("TrenchWrappedSell", SwapLayout.EMPTY), // 176: TrenchWrappedSell
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 177: BisonFiMarketBacked
        SwapVariantSpec("TesseraV", SwapLayout.ENUM2), // 178: TesseraVV2
        SwapVariantSpec("Stableswap", SwapLayout.EMPTY), // 179: Stableswap
        SwapVariantSpec("BinaryFiV2", SwapLayout.EMPTY), // 180: BinaryFiV2
        SwapVariantSpec("KipseliV3", SwapLayout.BOOL), // 181: KipseliV3
        SwapVariantSpec("PerenaStarV2TrancheDeposit", SwapLayout.ENUM2), // 182: PerenaStarV2TrancheDeposit
        SwapVariantSpec("PerenaStarV2TrancheWithdrawFromExternal", SwapLayout.ENUM2_OPT_U8), // 183: PerenaStarV2TrancheWithdrawFromExternal
        SwapVariantSpec("Quay", SwapLayout.BOOL), // 184: Quay
        SwapVariantSpec("HumidiFi", SwapLayout.U64_48_BOOL), // 185: HumidiFiRouter
        SwapVariantSpec("HumidiFi", SwapLayout.U64X2_48_BOOL), // 186: HumidiFiRouterV2
        SwapVariantSpec("PumpWrappedBuyV6", SwapLayout.BOOL_BOOL), // 187: PumpWrappedBuyV6
        SwapVariantSpec("HyloRouter", SwapLayout.EMPTY), // 188: HyloRouter
        SwapVariantSpec("Memefun", SwapLayout.BOOL), // 189: Memefun
        SwapVariantSpec("HumidiFi", SwapLayout.U64X4_48_BOOL), // 190: HumidiFiRouterV3
        SwapVariantSpec("PumpWrappedBuyV7", SwapLayout.BOOL_BOOL), // 191: PumpWrappedBuyV7
        SwapVariantSpec("PumpWrappedSellV6", SwapLayout.BOOL), // 192: PumpWrappedSellV6
        SwapVariantSpec("PumpSwapBuyV4", SwapLayout.BOOL), // 193: PumpSwapBuyV4
        SwapVariantSpec("PumpSwapSellV4", SwapLayout.BOOL), // 194: PumpSwapSellV4
        SwapVariantSpec("ZeroFi", SwapLayout.EMPTY), // 195: ZeroFiSwapV3
        SwapVariantSpec("DenaliV2", SwapLayout.BOOL), // 196: DenaliV2
        SwapVariantSpec("QuantumV2", SwapLayout.ENUM2), // 197: QuantumV2
        SwapVariantSpec("DrFraudsworthSolBuy", SwapLayout.EMPTY), // 198: DrFraudsworthSolBuy
        SwapVariantSpec("DrFraudsworthSolSell", SwapLayout.BOOL), // 199: DrFraudsworthSolSell
        SwapVariantSpec("DrFraudsworthSplBuy", SwapLayout.EMPTY), // 200: DrFraudsworthSplBuy
        SwapVariantSpec("DrFraudsworthSplSell", SwapLayout.EMPTY), // 201: DrFraudsworthSplSell
        SwapVariantSpec("DrFraudsworthVaultConvert", SwapLayout.EMPTY), // 202: DrFraudsworthVaultConvert
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 203: BisonFiMarketBackedV2
        SwapVariantSpec("GoonFi", SwapLayout.BOOL), // 204: GoonFiV4
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 205: BisonFiMarketBackedV3
        SwapVariantSpec("KipseliV4", SwapLayout.BOOL), // 206: KipseliV4
        SwapVariantSpec("ScorchV2", SwapLayout.U128), // 207: ScorchV2
        SwapVariantSpec("TesseraV", SwapLayout.ENUM2), // 208: TesseraVV3
        SwapVariantSpec("QuantumV3", SwapLayout.ENUM2), // 209: QuantumV3
        SwapVariantSpec("Meteora DLMM", SwapLayout.REMAINING_INFO), // 210: MeteoraDlmmPro
        SwapVariantSpec("HyloRouterV2", SwapLayout.EMPTY), // 211: HyloRouterV2
        SwapVariantSpec("BinaryFiV3", SwapLayout.EMPTY), // 212: BinaryFiV3
        SwapVariantSpec("HadronV2", SwapLayout.BOOL), // 213: HadronV2
        SwapVariantSpec("ObsidianV2", SwapLayout.EMPTY), // 214: ObsidianV2
        SwapVariantSpec("RiptideV2", SwapLayout.BOOL), // 215: RiptideV2
        SwapVariantSpec("BinaryFiV4", SwapLayout.EMPTY), // 216: BinaryFiV4
        SwapVariantSpec("LendReferralDepositUnderlying", SwapLayout.EMPTY), // 217: LendReferralDepositUnderlying
        SwapVariantSpec("LendReferralRedeemToUnderlying", SwapLayout.EMPTY), // 218: LendReferralRedeemToUnderlying
        SwapVariantSpec("LendReferralDepositFToken", SwapLayout.EMPTY), // 219: LendReferralDepositFToken
        SwapVariantSpec("LendReferralRedeemToFToken", SwapLayout.EMPTY), // 220: LendReferralRedeemToFToken
    )

    private val candidateSpecs: List<SwapVariantSpec> = listOf(
        SwapVariantSpec("HumidiFi", SwapLayout.U64_BOOL), // 0: HumidiFi
        SwapVariantSpec("TesseraV", SwapLayout.ENUM2), // 1: TesseraV
        SwapVariantSpec("HumidiFi", SwapLayout.U64_BOOL), // 2: HumidiFiV2
        SwapVariantSpec("Raydium", SwapLayout.EMPTY), // 3: RaydiumV2
        SwapVariantSpec("Raydium CLMM", SwapLayout.EMPTY), // 4: RaydiumClmm
        SwapVariantSpec("Whirlpool", SwapLayout.BOOL), // 5: Whirlpool
        SwapVariantSpec("ZeroFi", SwapLayout.EMPTY), // 6: ZeroFi
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 7: BisonFiV2
        SwapVariantSpec("GoonFi", SwapLayout.BOOL), // 8: GoonFiV2
        SwapVariantSpec("GoonFi", SwapLayout.BOOL), // 9: GoonFiV3
        SwapVariantSpec("Whirlpool", SwapLayout.BOOL_OPT_REMAINING_INFO), // 10: WhirlpoolV2
        SwapVariantSpec("ZeroFi", SwapLayout.EMPTY), // 11: ZeroFiSwapV2
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 12: BisonFiMarketBacked
        SwapVariantSpec("Raydium CLMM", SwapLayout.EMPTY), // 13: RaydiumClmmV2
        SwapVariantSpec("TesseraV", SwapLayout.ENUM2), // 14: TesseraVV2
        SwapVariantSpec("HumidiFi", SwapLayout.U64_48_BOOL), // 15: HumidiFiRouter
        SwapVariantSpec("HumidiFi", SwapLayout.U64X2_48_BOOL), // 16: HumidiFiRouterV2
        SwapVariantSpec("HumidiFi", SwapLayout.U64X4_48_BOOL), // 17: HumidiFiRouterV3
        SwapVariantSpec("ZeroFi", SwapLayout.EMPTY), // 18: ZeroFiSwapV3
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 19: BisonFiMarketBackedV2
        SwapVariantSpec("GoonFi", SwapLayout.BOOL), // 20: GoonFiV4
        SwapVariantSpec("BisonFi", SwapLayout.BOOL), // 21: BisonFiMarketBackedV3
        SwapVariantSpec("TesseraV", SwapLayout.ENUM2), // 22: TesseraVV3
    )

    private fun readRemainingAccountsInfo(cursor: ByteCursor) {
        val sliceCount = cursor.count(minBytesPerItem = 2)
        repeat(sliceCount) {
            cursor.byte() // accounts_type
            cursor.byte() // length
        }
    }

    private fun readCandidateSwap(cursor: ByteCursor): String {
        val tag = cursor.byte()
        val spec = candidateSpecs.getOrNull(tag)
            ?: throw IllegalArgumentException("Unsupported CandidateSwap variant $tag")
        readPayload(cursor, spec.layout)
        return spec.label
    }

    private fun readPayload(cursor: ByteCursor, layout: SwapLayout): List<String>? = when (layout) {
        SwapLayout.EMPTY -> null
        SwapLayout.BOOL -> { cursor.bool(); null }
        SwapLayout.ENUM2 -> { cursor.enumTag(2); null }
        SwapLayout.ENUM3 -> { cursor.enumTag(3); null }
        SwapLayout.ENUM8 -> { cursor.enumTag(8); null }
        SwapLayout.U8 -> { cursor.skip(1); null }
        SwapLayout.U32 -> { cursor.skip(4); null }
        SwapLayout.U64 -> { cursor.skip(8); null }
        SwapLayout.U128 -> { cursor.skip(16); null }
        SwapLayout.U64_BOOL -> { cursor.skip(8); cursor.bool(); null }
        SwapLayout.BOOL_BOOL -> { cursor.bool(); cursor.bool(); null }
        SwapLayout.BOOL_U8 -> { cursor.bool(); cursor.skip(1); null }
        SwapLayout.U8_U8 -> { cursor.skip(2); null }
        SwapLayout.U8_U32 -> { cursor.skip(5); null }
        SwapLayout.U64_U64 -> { cursor.skip(16); null }
        SwapLayout.U8_BOOL_BOOL -> { cursor.skip(1); cursor.bool(); cursor.bool(); null }
        SwapLayout.U8_U8_U32_U32 -> { cursor.skip(10); null }
        SwapLayout.ENUM2_BOOL -> { cursor.enumTag(2); cursor.bool(); null }
        SwapLayout.ENUM2_U32 -> { cursor.enumTag(2); cursor.skip(4); null }
        SwapLayout.ENUM2_U64_U64 -> { cursor.enumTag(2); cursor.skip(16); null }
        SwapLayout.ENUM2_OPT_U8 -> { cursor.enumTag(2); cursor.option { cursor.byte() }; null }
        SwapLayout.ENUM2_BYTES -> { cursor.enumTag(2); cursor.skip(cursor.count(minBytesPerItem = 1)); null }
        SwapLayout.U64X6 -> { cursor.skip(48); null }
        SwapLayout.REMAINING_INFO -> { readRemainingAccountsInfo(cursor); null }
        SwapLayout.BOOL_OPT_REMAINING_INFO -> { cursor.bool(); cursor.option { readRemainingAccountsInfo(cursor) }; null }
        SwapLayout.U64_48_BOOL -> { cursor.skip(56); cursor.bool(); null }
        SwapLayout.U64X2_48_BOOL -> { cursor.skip(64); cursor.bool(); null }
        SwapLayout.U64X4_48_BOOL -> { cursor.skip(80); cursor.bool(); null }
        SwapLayout.DYNAMIC_V1 -> {
            val count = cursor.count(minBytesPerItem = 1)
            require(count > 0) { "Empty DynamicV1 candidate swaps" }
            val labels = List(count) { readCandidateSwap(cursor) }
            cursor.option { cursor.byte() }
            labels
        }
        SwapLayout.DYNAMIC_V2 -> {
            val count = cursor.count(minBytesPerItem = 5)
            require(count > 0) { "Empty DynamicV2 candidate swaps" }
            val labels = List(count) {
                val label = readCandidateSwap(cursor)
                cursor.u32() // bps
                label
            }
            cursor.byte() // max_split_quote_calls
            cursor.byte() // max_split_candidates
            labels
        }
    }

    /** Reads one Borsh `Swap` enum value and returns its venue label(s). */
    fun readSwap(cursor: ByteCursor): List<String> {
        val tag = cursor.byte()
        val spec = swapSpecs.getOrNull(tag)
            ?: throw IllegalArgumentException("Unsupported Jupiter Swap variant $tag")
        return readPayload(cursor, spec.layout) ?: listOf(spec.label)
    }
}
