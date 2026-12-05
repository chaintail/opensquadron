package opensquadron.chaincore.decode.percolator

import java.math.BigInteger
import java.util.Base64
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.DecodeResult
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.decode.core.InstructionDecoder
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.rawAmount
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.DecodedAction
import opensquadron.chaincore.model.DecodedActionPerpAccount
import opensquadron.chaincore.model.DecodedActionPerpAccountOp
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpCloseCounterparty
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionPerpOpenCounterparty
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.RiskFlag
import opensquadron.chaincore.model.RiskFlagEnforcement
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

data class PercolatorRefresh(
    val mode: String,
    val market: String,
    val account: String,
    val owner: String? = null,
)

/**
 * Percolator Round-4 instruction decoder, pinned by the decode-percolator vectors.
 * Pure local decoding: verified vault/portfolio context comes from the caller's two-endpoint reads.
 */
object PercolatorDecoder : InstructionDecoder {
    const val PROGRAM = "EUj4Jj8SY3MpkboazJWLeUMmZjCAwwaUhkAGXZQNfLnB"
    const val DEX = "6ogqEo6qbCY5dmjkBQNXntoESE4HDHwKQGnushbPysFn"
    const val MATCHER = "D9P5AejHuUh2ztuiGsey4qdBiUnMYwYN3SrGDr1ZAgo7"
    const val LP = "FZ2C2kHZAumbmW4fSTgPbFbYYsHEwGEoBNDzVSW5UUCQ"
    const val MATCHER_CONTEXT = "WhYr5qxzNofkjywttnqFUTD7cbFSHXWqaEDHC2SWCcD"
    const val USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

    val MARKETS: Map<String, String> = mapOf(
        "4EWHoCLweWAbb1DZ2sUfLRLnL9xvNJEwhnekaV7qthAp" to "BTC",
        "74R9JRiAPgt1J7Aq9UVS2uhzY8hNds6J5tEjGwqAbB16" to "ETH",
    )

    val USDC_ASSET: AssetRef = AssetRef(AssetMint(USDC_MINT), "USDC", 6L)

    val DEX_VAULT: String by lazy {
        Pda.findProgramAddress(
            listOf("dvlt".toByteArray(Charsets.US_ASCII), Base58.address(DEX)),
            PROGRAM,
        ).first
    }

    private const val OP_INIT_PORTFOLIO = 5
    private const val OP_DEPOSIT_COLLATERAL = 6
    private const val OP_WITHDRAW_COLLATERAL = 7
    private const val OP_REFRESH_LEG = 10
    private const val OP_TRADE = 11
    private const val OP_CLOSE_ACCOUNT = 19
    private const val OP_TRADE_WITH_MATCHER = 23

    const val PORTFOLIO_DATA_SIZE: Int = 976
    const val PORTFOLIO_MAGIC: Long = 0x4f4c4650L

    /**
     * Validates a raw Percolator portfolio account for the pinned program and DEX, returning its
     * owner address or null if the account does not match the pinned portfolio layout.
     */
    fun parsePortfolioOwner(programOwner: String, executable: Boolean, data: ByteArray): String? {
        if (executable || programOwner != PROGRAM || data.size != PORTFOLIO_DATA_SIZE) return null
        val magic = (data[0].toLong() and 0xff) or
            ((data[1].toLong() and 0xff) shl 8) or
            ((data[2].toLong() and 0xff) shl 16) or
            ((data[3].toLong() and 0xff) shl 24)
        if (magic != PORTFOLIO_MAGIC) return null
        val dex = Base58.encode(data.copyOfRange(24, 56))
        if (dex != DEX) return null
        return Base58.encode(data.copyOfRange(56, 88))
    }

    /** Decode Percolator RefreshLeg (op 10) into its validated fields, supporting compiled message privileges. */
    fun decodeRefreshLeg(instruction: Ix): PercolatorRefresh? {
        if (instruction.programId.value != PROGRAM) return null
        val bytes = try {
            decodeBase64(instruction.dataB64)
        } catch (_: Exception) {
            return null
        }
        if (bytes.size != 2 || (bytes[0].toInt() and 0xff) != OP_REFRESH_LEG) return null
        val flag = bytes[1].toInt() and 0xff
        if (flag > 2) return null
        if (!instruction.isFixedAccount(0, writable = true, expected = DEX) ||
            !instruction.isFixedAccount(1, writable = true)
        ) {
            return null
        }
        val market = MARKETS[instruction.keys[1].pubkey.value] ?: return null
        if (!instruction.hasPrivileges(2, requireSigner = false, requireWritable = true)) return null
        return if (flag == 1) {
            if (instruction.keys.size != 4 ||
                !instruction.hasPrivileges(3, requireSigner = true, requireWritable = false)
            ) {
                return null
            }
            PercolatorRefresh(
                mode = "forceHaircut",
                market = market,
                account = instruction.keys[2].pubkey.value,
                owner = instruction.keys[3].pubkey.value,
            )
        } else {
            if (instruction.keys.size != 3) return null
            PercolatorRefresh(
                mode = if (flag == 0) "refresh" else "probeBankrupt",
                market = market,
                account = instruction.keys[2].pubkey.value,
            )
        }
    }

    fun register(registry: DecoderRegistry): DecoderRegistry = registry.register(PROGRAM, this)

    /**
     * Decoder variant that projects bilateral op-11 trades onto the non-counterparty portfolio,
     * so a vault sitting on the short side displays its own side and portfolio address.
     */
    fun bilateral(counterpartyPortfolio: String): InstructionDecoder {
        Base58.address(counterpartyPortfolio)
        return InstructionDecoder { instruction, context -> decodeInstruction(instruction, context, counterpartyPortfolio) }
    }

    /** Convenience context-free decode returning null for non-semantic/unknown outcomes. */
    fun decode(instruction: Ix): DecodeResult? =
        decodeInstruction(instruction, DecodeContext(), null)
            ?.takeUnless { it.actions.singleOrNull() is DecodedActionUnknown }

    override fun decode(instruction: Ix, context: DecodeContext): DecodeResult? =
        decodeInstruction(instruction, context, null)

    private fun decodeInstruction(
        instruction: Ix,
        context: DecodeContext,
        bilateralCounterparty: String?,
    ): DecodeResult? {
        val bytes = decodeBase64(instruction.dataB64)
        Base58.address(instruction.programId.value)
        instruction.keys.forEach { Base58.address(it.pubkey.value) }
        context.vault?.let { Base58.address(it) }
        if (instruction.programId.value != PROGRAM || bytes.isEmpty()) return null

        val op = bytes[0].toInt() and 0xff

        if (op == OP_CLOSE_ACCOUNT &&
            bytes.size == 1 &&
            instruction.keys.size == 3 &&
            instruction.hasPrivileges(0, requireSigner = false, requireWritable = true) &&
            instruction.hasPrivileges(1, requireSigner = true, requireWritable = false) &&
            instruction.hasPrivileges(2, requireSigner = false, requireWritable = true) &&
            instruction.keys[0].pubkey != instruction.keys[1].pubkey &&
            instruction.keys[0].pubkey != instruction.keys[2].pubkey
        ) {
            val portfolio = instruction.keys[0].pubkey
            val authority = instruction.keys[1].pubkey
            val recipient = instruction.keys[2].pubkey
            // Until every client renders rentRecipient, accept closes only when rent returns to the vault.
            if (recipient != authority) {
                return unknownWithReason(instruction, bytes, "closeRentRecipientNotVault")
            }
            val expectedVault = context.vault
            if (expectedVault != null) {
                if (authority.value != expectedVault || recipient.value != expectedVault) {
                    return unknownWithReason(instruction, bytes, "closeRentRecipientNotVault")
                }
                if (!portfolioOwnerMatches(portfolio.value, expectedVault, context)) {
                    return unknownWithReason(instruction, bytes, "closeOwnerUnverified")
                }
            } else if (!portfolioOwnerMatches(portfolio.value, authority.value, context)) {
                return unknownWithReason(instruction, bytes, "closeOwnerUnverified")
            }
            return action(
                DecodedActionPerpAccount(
                    venue = VenueId.V_percolator,
                    op = DecodedActionPerpAccountOp.V_close,
                    account = portfolio,
                    rentRecipient = recipient,
                ),
            )
        }

        if (!instruction.isFixedAccount(0, writable = true, expected = DEX)) return null

        if (op == OP_INIT_PORTFOLIO &&
            bytes.size == 1 &&
            instruction.keys.size == 3 &&
            instruction.hasPrivileges(1, requireSigner = false, requireWritable = true) &&
            instruction.hasPrivileges(2, requireSigner = true, requireWritable = false)
        ) {
            return action(
                DecodedActionPerpAccount(
                    venue = VenueId.V_percolator,
                    op = DecodedActionPerpAccountOp.V_create,
                    account = instruction.keys[1].pubkey,
                ),
            )
        }

        if ((op == OP_DEPOSIT_COLLATERAL || op == OP_WITHDRAW_COLLATERAL) &&
            bytes.size == 9 &&
            instruction.keys.size == 7 &&
            instruction.hasPrivileges(1, requireSigner = false, requireWritable = true) &&
            instruction.hasPrivileges(2, requireSigner = true, requireWritable = false) &&
            instruction.hasPrivileges(
                3,
                requireSigner = false,
                requireWritable = true,
                expected = associatedTokenAddress(instruction.keys[2].pubkey.value),
            ) &&
            instruction.isFixedAccount(4, writable = false, expected = USDC_MINT) &&
            instruction.isFixedAccount(5, writable = true, expected = DEX_VAULT) &&
            instruction.isFixedAccount(6, writable = false, expected = Programs.TOKEN)
        ) {
            val amount = u64Le(bytes, 1)
            val direction = if (op == OP_DEPOSIT_COLLATERAL) {
                DecodedActionPerpCollateralDirection.V_deposit
            } else {
                DecodedActionPerpCollateralDirection.V_withdraw
            }
            return action(
                DecodedActionPerpCollateral(
                    venue = VenueId.V_percolator,
                    direction = direction,
                    asset = USDC_ASSET,
                    amount = Exact(rawAmount(amount, 6L)),
                    account = instruction.keys[1].pubkey,
                ),
            )
        }

        if (op == OP_REFRESH_LEG) {
            val refresh = decodeRefreshLeg(instruction) ?: return null
            val extra = linkedMapOf(
                "op" to "refreshLeg",
                "mode" to refresh.mode,
                "market" to refresh.market,
                "account" to refresh.account,
            )
            if (refresh.owner != null) extra["owner"] = refresh.owner
            return unknownWithReason(instruction, bytes, "noContractAction", extra)
        }

        if (op == OP_TRADE &&
            bytes.size == 18 &&
            instruction.keys.size == 6 &&
            instruction.isFixedAccount(1, writable = true) &&
            instruction.hasPrivileges(2, requireSigner = false, requireWritable = true) &&
            instruction.hasPrivileges(3, requireSigner = true, requireWritable = false) &&
            instruction.hasPrivileges(4, requireSigner = false, requireWritable = true) &&
            instruction.hasPrivileges(5, requireSigner = true, requireWritable = false)
        ) {
            val mode = bytes[1].toInt() and 0xff
            val quantity = u64Le(bytes, 2)
            val price = u64Le(bytes, 10)
            val market = MARKETS[instruction.keys[1].pubkey.value] ?: return null
            if (mode > 1 || quantity == BigInteger.ZERO || price == BigInteger.ZERO) return null

            val longPortfolio = instruction.keys[2].pubkey
            val longOwner = instruction.keys[3].pubkey
            val shortPortfolio = instruction.keys[4].pubkey
            val shortOwner = instruction.keys[5].pubkey
            if (longPortfolio == shortPortfolio) {
                return unknownWithReason(instruction, bytes, "bilateralAliasedPortfolio")
            }

            val expectedVault = context.vault
            val vaultIsLong: Boolean = when {
                expectedVault != null -> {
                    val longIsVault = longOwner.value == expectedVault
                    val shortIsVault = shortOwner.value == expectedVault
                    if (longIsVault && shortIsVault) {
                        return unknownWithReason(instruction, bytes, "bilateralVaultOwnsBothLegs")
                    }
                    if (!longIsVault && !shortIsVault) {
                        return unknownWithReason(instruction, bytes, "bilateralVaultOwnsNeitherLeg")
                    }
                    if (bilateralCounterparty != null) {
                        val otherPortfolio = if (longIsVault) shortPortfolio else longPortfolio
                        if (otherPortfolio.value != bilateralCounterparty) {
                            return unknownWithReason(instruction, bytes, "bilateralVaultOwnsNeitherLeg")
                        }
                    }
                    longIsVault
                }
                bilateralCounterparty != null -> {
                    if (longOwner == shortOwner) {
                        return unknownWithReason(instruction, bytes, "bilateralVaultOwnsBothLegs")
                    }
                    when (bilateralCounterparty) {
                        shortPortfolio.value -> true
                        longPortfolio.value -> false
                        else -> return unknownWithReason(instruction, bytes, "bilateralVaultOwnsNeitherLeg")
                    }
                }
                else -> return unknownWithReason(instruction, bytes, "bilateralNoVault")
            }

            val otherOwner = if (vaultIsLong) shortOwner.value else longOwner.value
            if (otherOwner in context.squadronKeys) {
                return unknownWithReason(instruction, bytes, "bilateralSquadronCounterparty")
            }
            if (!portfolioOwnerMatches(longPortfolio.value, longOwner.value, context) ||
                !portfolioOwnerMatches(shortPortfolio.value, shortOwner.value, context)
            ) {
                return unknownWithReason(instruction, bytes, "bilateralOwnerUnverified")
            }

            val side = if (vaultIsLong) Side.V_long else Side.V_short
            val account = if (vaultIsLong) longPortfolio else shortPortfolio
            val counterpartyAccount = if (vaultIsLong) shortPortfolio else longPortfolio
            val counterpartySide = if (vaultIsLong) Side.V_short else Side.V_long
            return tradeAction(
                mode = mode,
                market = market,
                side = side,
                quantity = quantity,
                price = price,
                account = account,
                counterpartyAccount = counterpartyAccount,
                counterpartySide = counterpartySide,
            )
        }

        if (op == OP_TRADE_WITH_MATCHER &&
            bytes.size == 20 &&
            (bytes[1].toInt() and 0xff) == 1 &&
            instruction.keys.size >= 7 &&
            instruction.hasPrivileges(1, requireSigner = false, requireWritable = true) &&
            instruction.hasPrivileges(2, requireSigner = true, requireWritable = false) &&
            instruction.isFixedAccount(3, writable = true, expected = LP) &&
            instruction.isFixedAccount(4, writable = false, expected = MATCHER) &&
            instruction.isFixedAccount(5, writable = true, expected = MATCHER_CONTEXT) &&
            instruction.isFixedAccount(6, writable = true) &&
            (7 until instruction.keys.size).all { !instruction.keys[it].isSigner } &&
            instruction.keys.map { it.pubkey.value }.toSet().size == instruction.keys.size
        ) {
            val mode = bytes[2].toInt() and 0xff
            val takerIsLong = bytes[3].toInt() and 0xff
            val quantity = u64Le(bytes, 4)
            val price = u64Le(bytes, 12)
            val market = MARKETS[instruction.keys[6].pubkey.value] ?: return null
            if (mode > 1 || takerIsLong > 1 || quantity == BigInteger.ZERO || price == BigInteger.ZERO) return null
            // CLOSE keeps the position-side bit meaning: 1 reduces a long, 0 reduces a short.
            val side = if (takerIsLong == 1) Side.V_long else Side.V_short
            return tradeAction(mode, market, side, quantity, price, instruction.keys[1].pubkey)
        }

        // NETTED (mode 4), multi-leg baskets and unbounded prices remain unknown.
        return null
    }

    private fun tradeAction(
        mode: Int,
        market: String,
        side: Side,
        quantity: BigInteger,
        price: BigInteger,
        account: Address,
        counterpartyAccount: Address? = null,
        counterpartySide: Side? = null,
    ): DecodeResult {
        val sizeBase = Exact(rawAmount(quantity, 6L))
        val limitPrice = Exact(rawAmount(price, 6L))
        val decoded: DecodedAction = if (mode == 0) {
            DecodedActionPerpOpen(
                venue = VenueId.V_percolator,
                market = market,
                side = side,
                sizeBase = sizeBase,
                limitPrice = limitPrice,
                settle = SettleMode.V_sync,
                account = account,
                counterparty = if (counterpartyAccount != null && counterpartySide != null) {
                    DecodedActionPerpOpenCounterparty(counterpartyAccount, counterpartySide)
                } else {
                    null
                },
            )
        } else {
            DecodedActionPerpClose(
                venue = VenueId.V_percolator,
                market = market,
                side = side,
                sizeBase = sizeBase,
                limitPrice = limitPrice,
                settle = SettleMode.V_sync,
                account = account,
                counterparty = if (counterpartyAccount != null && counterpartySide != null) {
                    DecodedActionPerpCloseCounterparty(counterpartyAccount, counterpartySide)
                } else {
                    null
                },
            )
        }
        return action(decoded)
    }

    private fun portfolioOwnerMatches(portfolio: String, expectedOwner: String, context: DecodeContext): Boolean {
        val verifiedOwner = context.percolatorPortfolioOwners[portfolio]
        return when {
            verifiedOwner != null -> verifiedOwner == expectedOwner
            context.requireVerifiedPortfolioOwners -> false
            else -> true
        }
    }

    private fun unknownWithReason(
        instruction: Ix,
        bytes: ByteArray,
        reason: String,
        extra: Map<String, String> = emptyMap(),
    ): DecodeResult {
        val evidence = linkedMapOf(
            "programId" to instruction.programId.value,
            "reason" to reason,
        )
        evidence.putAll(extra)
        return DecodeResult(
            actions = listOf(
                DecodedActionUnknown(
                    programId = instruction.programId,
                    accounts = instruction.keys.toList(),
                    dataHex = bytes.hex(),
                ),
            ),
            flags = listOf(
                RiskFlag(
                    code = RiskCode.V_UNKNOWN_PROGRAM,
                    severity = Severity.V_danger,
                    enforcement = RiskFlagEnforcement.V_advisory,
                    evidence = evidence,
                ),
            ),
        )
    }

    private fun action(value: DecodedAction): DecodeResult = DecodeResult(listOf(value))

    private fun Ix.hasPrivileges(
        index: Int,
        requireSigner: Boolean,
        requireWritable: Boolean,
        expected: String? = null,
    ): Boolean {
        val meta = keys.getOrNull(index) ?: return false
        return (!requireSigner || meta.isSigner) &&
            (!requireWritable || meta.isWritable) &&
            (expected == null || meta.pubkey.value == expected)
    }

    private fun Ix.isFixedAccount(
        index: Int,
        writable: Boolean,
        expected: String? = null,
    ): Boolean {
        val meta = keys.getOrNull(index) ?: return false
        return !meta.isSigner &&
            meta.isWritable == writable &&
            (expected == null || meta.pubkey.value == expected)
    }

    private fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun decodeBase64(text: String): ByteArray = Base64.getDecoder().decode(text).also {
        require(Base64.getEncoder().encodeToString(it) == text) { "Expected canonical base64" }
    }

    private fun u64Le(bytes: ByteArray, offset: Int): BigInteger =
        BigInteger(1, bytes.copyOfRange(offset, offset + 8).reversedArray())

    private fun associatedTokenAddress(owner: String): String =
        Pda.findProgramAddress(
            listOf(Base58.address(owner), Base58.address(Programs.TOKEN), Base58.address(USDC_MINT)),
            Programs.ATA,
        ).first
}

fun DecoderRegistry.registerPercolator(): DecoderRegistry = PercolatorDecoder.register(this)

fun DecoderRegistry.registerPercolator(bilateralCounterparty: String): DecoderRegistry =
    register(PercolatorDecoder.PROGRAM, PercolatorDecoder.bilateral(bilateralCounterparty))
