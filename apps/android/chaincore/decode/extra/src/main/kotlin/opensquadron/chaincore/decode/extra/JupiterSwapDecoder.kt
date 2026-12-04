package opensquadron.chaincore.decode.extra

import java.math.BigInteger
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.DecodeResult
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.decode.core.InstructionDecoder
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.createDecoderRegistry
import opensquadron.chaincore.decode.core.rawAmount
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

/**
 * Jupiter Aggregator v6 exact-in swap decoder (`JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4`).
 *
 * Recognizes `route`, `shared_accounts_route`, `route_v2`, and `shared_accounts_route_v2`
 * when output returns directly to the signer's associated token account and no platform or
 * positive-slippage fee is diverted. Token-ledger, exact-out, attested, fee-bearing, redirected,
 * metadata-incomplete, and tampered instructions return null so `DecoderRegistry` keeps their
 * full raw `unknown` representation and `UNKNOWN_PROGRAM` danger flag.
 */
object JupiterSwap {
    const val PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"

    val EVENT_AUTHORITY: String by lazy {
        Pda.findProgramAddress(listOf("__event_authority".toByteArray(Charsets.US_ASCII)), PROGRAM).first
    }

    private const val BPS_DENOMINATOR = 10_000
    private val bpsDenominator = BigInteger.valueOf(BPS_DENOMINATOR.toLong())

    private val routeDiscriminator = byteArrayOf(
        0xe5.toByte(), 0x17, 0xcb.toByte(), 0x97.toByte(), 0x7a, 0xe3.toByte(), 0xad.toByte(), 0x2a,
    )
    private val sharedAccountsRouteDiscriminator = byteArrayOf(
        0xc1.toByte(), 0x20, 0x9b.toByte(), 0x33, 0x41, 0xd6.toByte(), 0x9c.toByte(), 0x81.toByte(),
    )
    private val routeV2Discriminator = byteArrayOf(
        0xbb.toByte(), 0x64, 0xfa.toByte(), 0xcc.toByte(), 0x31, 0xc4.toByte(), 0xaf.toByte(), 0x14,
    )
    private val sharedAccountsRouteV2Discriminator = byteArrayOf(
        0xd1.toByte(), 0x98.toByte(), 0x53, 0x93.toByte(), 0x7c, 0xfe.toByte(), 0xd8.toByte(), 0xe9.toByte(),
    )

    private val tokenPrograms = setOf(Programs.TOKEN, Programs.TOKEN_2022)

    private data class RouteStep(
        val venues: List<String>,
        val share: Int,
        val inputIndex: Int,
        val outputIndex: Int,
    )

    fun programAuthority(id: Int): String {
        require(id in 0..255) { "Invalid Jupiter authority id $id" }
        return Pda.findProgramAddress(
            listOf("authority".toByteArray(Charsets.US_ASCII), byteArrayOf(id.toByte())),
            PROGRAM,
        ).first
    }

    /**
     * Exact-in minimum received in raw atomic units using explicit floor rounding (`roundDown`):
     * `floor(quotedOutAmount * (10_000 - slippageBps) / 10_000)`.
     * Rounding down never overstates the guaranteed minimum received to the signer.
     */
    fun minimumOutRaw(quotedOutAmount: BigInteger, slippageBps: Int): BigInteger {
        require(quotedOutAmount.signum() >= 0) { "Negative quoted output amount" }
        require(slippageBps in 0..BPS_DENOMINATOR) { "Invalid slippageBps $slippageBps" }
        val keptBps = BigInteger.valueOf((BPS_DENOMINATOR - slippageBps).toLong())
        return quotedOutAmount.multiply(keptBps).divide(bpsDenominator)
    }

    fun decode(ix: Ix, context: DecodeContext = DecodeContext()): DecodeResult? {
        if (ix.programId.value != PROGRAM) return null
        val bytes = decodeCanonicalBase64(ix.dataB64)
        if (bytes.size < 8) return null
        val cursor = ByteCursor(bytes)
        val discriminator = cursor.take(8)
        return when {
            discriminator.contentEquals(routeDiscriminator) -> decodeRouteV1(ix, cursor, context)
            discriminator.contentEquals(sharedAccountsRouteDiscriminator) -> decodeSharedAccountsRouteV1(ix, cursor, context)
            discriminator.contentEquals(routeV2Discriminator) -> decodeRouteV2(ix, cursor, context)
            discriminator.contentEquals(sharedAccountsRouteV2Discriminator) -> decodeSharedAccountsRouteV2(ix, cursor, context)
            else -> null
        }
    }

    private fun decodeRouteV1(ix: Ix, cursor: ByteCursor, context: DecodeContext): DecodeResult? {
        if (ix.keys.size <= 9) return null
        val venues = readRoutePlanV1(cursor) ?: return null
        val inAmount = cursor.u64()
        val quotedOutAmount = cursor.u64()
        val slippageBps = cursor.u16()
        val platformFeeBps = cursor.byte()
        cursor.end()
        if (!validExactInParams(inAmount, slippageBps, platformFeeBps, positiveSlippageBps = 0)) return null

        val tokenProgram = ix.keys[0]
        val user = ix.keys[1]
        val sourceAccount = ix.keys[2]
        val destAccount = ix.keys[3]
        val redirectDest = ix.keys[4]
        val destMint = ix.keys[5]
        val feeAccount = ix.keys[6]
        val eventAuthority = ix.keys[7]
        val program = ix.keys[8]

        if (tokenProgram.pubkey.value !in tokenPrograms || !isReadonlyNonSigner(tokenProgram)) return null
        if (!user.isSigner) return null
        if (!isWritableNonSigner(sourceAccount) || !isWritableNonSigner(destAccount)) return null
        if (!isAbsentSentinel(redirectDest) || !isAbsentSentinel(feeAccount)) return null
        if (!isReadonlyNonSigner(destMint)) return null
        if (!isFixedReadonly(eventAuthority, EVENT_AUTHORITY) || !isFixedReadonly(program, PROGRAM)) return null
        if (!validRemainingSigners(ix.keys, startIndex = 9, userKey = user.pubkey.value)) return null
        if (sourceAccount.pubkey == destAccount.pubkey) return null

        val expectedDestAta = associatedTokenAddress(user.pubkey.value, destMint.pubkey.value, tokenProgram.pubkey.value)
        if (destAccount.pubkey.value != expectedDestAta) return null

        val sell = resolveAccountOnlyAsset(sourceAccount.pubkey.value, context) ?: return null
        val buy = resolveMintAsset(destMint.pubkey.value, destAccount.pubkey.value, context) ?: return null
        return buildSwapResult(sell, buy, inAmount, quotedOutAmount, slippageBps, venues)
    }

    private fun decodeSharedAccountsRouteV1(ix: Ix, cursor: ByteCursor, context: DecodeContext): DecodeResult? {
        if (ix.keys.size <= 13) return null
        val authorityId = cursor.byte()
        val venues = readRoutePlanV1(cursor) ?: return null
        val inAmount = cursor.u64()
        val quotedOutAmount = cursor.u64()
        val slippageBps = cursor.u16()
        val platformFeeBps = cursor.byte()
        cursor.end()
        if (!validExactInParams(inAmount, slippageBps, platformFeeBps, positiveSlippageBps = 0)) return null

        val tokenProgram = ix.keys[0]
        val programAuth = ix.keys[1]
        val user = ix.keys[2]
        val sourceAccount = ix.keys[3]
        val programSourceAccount = ix.keys[4]
        val programDestAccount = ix.keys[5]
        val destAccount = ix.keys[6]
        val sourceMint = ix.keys[7]
        val destMint = ix.keys[8]
        val feeAccount = ix.keys[9]
        val token2022Program = ix.keys[10]
        val eventAuthority = ix.keys[11]
        val program = ix.keys[12]

        if (tokenProgram.pubkey.value !in tokenPrograms || !isReadonlyNonSigner(tokenProgram)) return null
        if (!isFixedReadonly(programAuth, programAuthority(authorityId))) return null
        if (!user.isSigner) return null
        if (!isWritableNonSigner(sourceAccount) || !isWritableNonSigner(programSourceAccount) ||
            !isWritableNonSigner(programDestAccount) || !isWritableNonSigner(destAccount)) return null
        if (!isReadonlyNonSigner(sourceMint) || !isReadonlyNonSigner(destMint)) return null
        if (!isAbsentSentinel(feeAccount)) return null
        if (!isReadonlyNonSigner(token2022Program)) return null
        if (token2022Program.pubkey.value != PROGRAM && token2022Program.pubkey.value != Programs.TOKEN_2022) return null
        if (!isFixedReadonly(eventAuthority, EVENT_AUTHORITY) || !isFixedReadonly(program, PROGRAM)) return null
        if (!validRemainingSigners(ix.keys, startIndex = 13, userKey = user.pubkey.value)) return null
        if (sourceAccount.pubkey == destAccount.pubkey) return null

        val allowedTokenPrograms = if (token2022Program.pubkey.value == Programs.TOKEN_2022) {
            listOf(tokenProgram.pubkey.value, Programs.TOKEN_2022).distinct()
        } else {
            listOf(tokenProgram.pubkey.value)
        }
        val sourceTokenProgram = allowedTokenPrograms.firstOrNull { prog ->
            associatedTokenAddress(programAuth.pubkey.value, sourceMint.pubkey.value, prog) == programSourceAccount.pubkey.value
        } ?: return null
        val destTokenProgram = allowedTokenPrograms.firstOrNull { prog ->
            associatedTokenAddress(programAuth.pubkey.value, destMint.pubkey.value, prog) == programDestAccount.pubkey.value
        } ?: return null
        if (sourceTokenProgram !in tokenPrograms || destTokenProgram !in tokenPrograms) return null

        val expectedDestAta = associatedTokenAddress(user.pubkey.value, destMint.pubkey.value, destTokenProgram)
        if (destAccount.pubkey.value != expectedDestAta) return null

        val sell = resolveMintAsset(sourceMint.pubkey.value, sourceAccount.pubkey.value, context) ?: return null
        val buy = resolveMintAsset(destMint.pubkey.value, destAccount.pubkey.value, context) ?: return null
        return buildSwapResult(sell, buy, inAmount, quotedOutAmount, slippageBps, venues)
    }

    private fun decodeRouteV2(ix: Ix, cursor: ByteCursor, context: DecodeContext): DecodeResult? {
        if (ix.keys.size <= 10) return null
        val inAmount = cursor.u64()
        val quotedOutAmount = cursor.u64()
        val slippageBps = cursor.u16()
        val platformFeeBps = cursor.u16()
        val positiveSlippageBps = cursor.u16()
        val venues = readRoutePlanV2(cursor) ?: return null
        cursor.end()
        if (!validExactInParams(inAmount, slippageBps, platformFeeBps, positiveSlippageBps)) return null

        val user = ix.keys[0]
        val sourceAccount = ix.keys[1]
        val destAccount = ix.keys[2]
        val sourceMint = ix.keys[3]
        val destMint = ix.keys[4]
        val sourceTokenProgram = ix.keys[5]
        val destTokenProgram = ix.keys[6]
        val redirectDest = ix.keys[7]
        val eventAuthority = ix.keys[8]
        val program = ix.keys[9]

        if (!user.isSigner) return null
        if (!isWritableNonSigner(sourceAccount) || !isWritableNonSigner(destAccount)) return null
        if (!isReadonlyNonSigner(sourceMint) || !isReadonlyNonSigner(destMint)) return null
        if (sourceTokenProgram.pubkey.value !in tokenPrograms || !isReadonlyNonSigner(sourceTokenProgram)) return null
        if (destTokenProgram.pubkey.value !in tokenPrograms || !isReadonlyNonSigner(destTokenProgram)) return null
        if (!isAbsentSentinel(redirectDest)) return null
        if (!isFixedReadonly(eventAuthority, EVENT_AUTHORITY) || !isFixedReadonly(program, PROGRAM)) return null
        if (!validRemainingSigners(ix.keys, startIndex = 10, userKey = user.pubkey.value)) return null
        if (sourceAccount.pubkey == destAccount.pubkey) return null

        val expectedDestAta = associatedTokenAddress(user.pubkey.value, destMint.pubkey.value, destTokenProgram.pubkey.value)
        if (destAccount.pubkey.value != expectedDestAta) return null

        val sell = resolveMintAsset(sourceMint.pubkey.value, sourceAccount.pubkey.value, context) ?: return null
        val buy = resolveMintAsset(destMint.pubkey.value, destAccount.pubkey.value, context) ?: return null
        return buildSwapResult(sell, buy, inAmount, quotedOutAmount, slippageBps, venues)
    }

    private fun decodeSharedAccountsRouteV2(ix: Ix, cursor: ByteCursor, context: DecodeContext): DecodeResult? {
        if (ix.keys.size <= 12) return null
        val authorityId = cursor.byte()
        val inAmount = cursor.u64()
        val quotedOutAmount = cursor.u64()
        val slippageBps = cursor.u16()
        val platformFeeBps = cursor.u16()
        val positiveSlippageBps = cursor.u16()
        val venues = readRoutePlanV2(cursor) ?: return null
        cursor.end()
        if (!validExactInParams(inAmount, slippageBps, platformFeeBps, positiveSlippageBps)) return null

        val programAuth = ix.keys[0]
        val user = ix.keys[1]
        val sourceAccount = ix.keys[2]
        val programSourceAccount = ix.keys[3]
        val programDestAccount = ix.keys[4]
        val destAccount = ix.keys[5]
        val sourceMint = ix.keys[6]
        val destMint = ix.keys[7]
        val sourceTokenProgram = ix.keys[8]
        val destTokenProgram = ix.keys[9]
        val eventAuthority = ix.keys[10]
        val program = ix.keys[11]

        if (!isFixedReadonly(programAuth, programAuthority(authorityId))) return null
        if (!user.isSigner) return null
        if (!isWritableNonSigner(sourceAccount) || !isWritableNonSigner(programSourceAccount) ||
            !isWritableNonSigner(programDestAccount) || !isWritableNonSigner(destAccount)) return null
        if (!isReadonlyNonSigner(sourceMint) || !isReadonlyNonSigner(destMint)) return null
        if (sourceTokenProgram.pubkey.value !in tokenPrograms || !isReadonlyNonSigner(sourceTokenProgram)) return null
        if (destTokenProgram.pubkey.value !in tokenPrograms || !isReadonlyNonSigner(destTokenProgram)) return null
        if (!isFixedReadonly(eventAuthority, EVENT_AUTHORITY) || !isFixedReadonly(program, PROGRAM)) return null
        if (!validRemainingSigners(ix.keys, startIndex = 12, userKey = user.pubkey.value)) return null
        if (sourceAccount.pubkey == destAccount.pubkey) return null

        val expectedProgSrc = associatedTokenAddress(programAuth.pubkey.value, sourceMint.pubkey.value, sourceTokenProgram.pubkey.value)
        val expectedProgDst = associatedTokenAddress(programAuth.pubkey.value, destMint.pubkey.value, destTokenProgram.pubkey.value)
        val expectedUserDst = associatedTokenAddress(user.pubkey.value, destMint.pubkey.value, destTokenProgram.pubkey.value)
        if (programSourceAccount.pubkey.value != expectedProgSrc ||
            programDestAccount.pubkey.value != expectedProgDst ||
            destAccount.pubkey.value != expectedUserDst) return null

        val sell = resolveMintAsset(sourceMint.pubkey.value, sourceAccount.pubkey.value, context) ?: return null
        val buy = resolveMintAsset(destMint.pubkey.value, destAccount.pubkey.value, context) ?: return null
        return buildSwapResult(sell, buy, inAmount, quotedOutAmount, slippageBps, venues)
    }

    private fun readRoutePlanV1(cursor: ByteCursor): List<String>? {
        val count = cursor.count(minBytesPerItem = 4)
        if (count == 0) return null
        val steps = List(count) {
            val venues = JupiterSwapVariants.readSwap(cursor)
            val percent = cursor.byte()
            val inputIndex = cursor.byte()
            val outputIndex = cursor.byte()
            RouteStep(venues, percent, inputIndex, outputIndex)
        }
        return validateRouteSteps(steps, fullShare = 100)
    }

    private fun readRoutePlanV2(cursor: ByteCursor): List<String>? {
        val count = cursor.count(minBytesPerItem = 5)
        if (count == 0) return null
        val steps = List(count) {
            val venues = JupiterSwapVariants.readSwap(cursor)
            val bps = cursor.u16()
            val inputIndex = cursor.byte()
            val outputIndex = cursor.byte()
            RouteStep(venues, bps, inputIndex, outputIndex)
        }
        return validateRouteSteps(steps, fullShare = BPS_DENOMINATOR)
    }

    private fun validateRouteSteps(steps: List<RouteStep>, fullShare: Int): List<String>? {
        if (steps.isEmpty()) return null
        val shareByInput = mutableMapOf<Int, Int>()
        val seenOutputs = mutableSetOf<Int>()
        for (step in steps) {
            if (step.share !in 1..fullShare) return null
            if (step.inputIndex == step.outputIndex) return null
            if (step.inputIndex != 0 && step.inputIndex !in seenOutputs) return null
            val total = (shareByInput[step.inputIndex] ?: 0) + step.share
            if (total > fullShare) return null
            shareByInput[step.inputIndex] = total
            seenOutputs.add(step.outputIndex)
        }
        if (shareByInput[0] != fullShare) return null
        if (shareByInput.values.any { it != fullShare }) return null
        return steps.flatMap { it.venues }.distinct()
    }

    private fun validExactInParams(
        inAmount: BigInteger,
        slippageBps: Int,
        platformFeeBps: Int,
        positiveSlippageBps: Int,
    ): Boolean = inAmount.signum() > 0 &&
        slippageBps in 0..BPS_DENOMINATOR &&
        platformFeeBps == 0 &&
        positiveSlippageBps == 0

    private fun isReadonlyNonSigner(meta: IxKey): Boolean = !meta.isSigner && !meta.isWritable
    private fun isWritableNonSigner(meta: IxKey): Boolean = !meta.isSigner && meta.isWritable
    private fun isFixedReadonly(meta: IxKey, expected: String): Boolean =
        meta.pubkey.value == expected && isReadonlyNonSigner(meta)
    private fun isAbsentSentinel(meta: IxKey): Boolean = isFixedReadonly(meta, PROGRAM)

    /**
     * When a Solana/Squads message is decompiled, every occurrence of `user_transfer_authority`
     * inherits `isSigner = true`. Any other signer in remaining accounts is rejected.
     */
    private fun validRemainingSigners(keys: List<IxKey>, startIndex: Int, userKey: String): Boolean {
        for (index in startIndex until keys.size) {
            val meta = keys[index]
            if (meta.isSigner && meta.pubkey.value != userKey) return false
        }
        return true
    }

    private fun associatedTokenAddress(owner: String, mint: String, tokenProgram: String): String =
        Pda.findProgramAddress(
            listOf(Base58.address(owner), Base58.address(tokenProgram), Base58.address(mint)),
            Programs.ATA,
        ).first

    private fun resolveAccountOnlyAsset(tokenAccount: String, context: DecodeContext): AssetRef? {
        val fromAccount = context.tokenAccounts[tokenAccount] ?: return null
        if (!validTokenAsset(fromAccount)) return null
        val fromAssets = context.assets[fromAccount.mint.value]
        if (fromAssets != null && (!validTokenAsset(fromAssets) ||
                fromAssets.mint != fromAccount.mint || fromAssets.decimals != fromAccount.decimals)) {
            return null
        }
        return fromAssets ?: fromAccount
    }

    private fun resolveMintAsset(mint: String, tokenAccount: String, context: DecodeContext): AssetRef? {
        val fromAssets = context.assets[mint]
        val fromAccount = context.tokenAccounts[tokenAccount]
        if (fromAssets != null && (!validTokenAsset(fromAssets) || fromAssets.mint.value != mint)) return null
        if (fromAccount != null && (!validTokenAsset(fromAccount) || fromAccount.mint.value != mint)) return null
        if (fromAssets != null && fromAccount != null && fromAssets.decimals != fromAccount.decimals) return null
        return fromAssets ?: fromAccount
    }

    private fun validTokenAsset(asset: AssetRef): Boolean {
        if (asset.mint.value == "SOL" || asset.decimals !in 0L..255L) return false
        return try {
            Base58.address(asset.mint.value)
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun shortAddress(address: String): String =
        if (address.length > 12) address.take(4) + "..." + address.takeLast(4) else address

    private fun assetLabel(asset: AssetRef): String =
        asset.symbol?.takeIf { it.isNotBlank() } ?: shortAddress(asset.mint.value)

    private fun buildSwapResult(
        sell: AssetRef,
        buy: AssetRef,
        inAmount: BigInteger,
        quotedOutAmount: BigInteger,
        slippageBps: Int,
        venues: List<String>,
    ): DecodeResult? {
        if (sell.mint == buy.mint) return null
        val minBuyRaw = minimumOutRaw(quotedOutAmount, slippageBps)
        val route = "Jupiter: ${assetLabel(sell)} > ${assetLabel(buy)} via ${venues.joinToString(", ")}"
        return DecodeResult(
            actions = listOf(
                DecodedActionSwap(
                    sell = sell,
                    buy = buy,
                    sellAmount = Exact(rawAmount(inAmount, sell.decimals)),
                    minBuyAmount = Exact(rawAmount(minBuyRaw, buy.decimals)),
                    route = route,
                )
            )
        )
    }
}

/** Registers the extra program decoders owned by this area (Jupiter swap). */
fun DecoderRegistry.registerExtraDecoders(): DecoderRegistry =
    register(JupiterSwap.PROGRAM, InstructionDecoder(JupiterSwap::decode))

/** Returns a registry with all core decoders plus the extra decoders (Jupiter swap). */
fun createExtraDecoderRegistry(): DecoderRegistry =
    createDecoderRegistry().registerExtraDecoders()
