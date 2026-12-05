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
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

/**
 * Percolator Round-4 instruction decoder, pinned by the decode-percolator vectors.
 * Pure local decoding: no network client, server state or account cache participates.
 * RefreshLeg, NETTED trades, multi-leg baskets, unbounded prices and altered account
 * metas return null so DecoderRegistry preserves the lossless unknown envelope.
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

    fun register(registry: DecoderRegistry): DecoderRegistry = registry.register(PROGRAM, this)

    /**
     * Decoder variant that projects bilateral op-11 trades onto the non-counterparty portfolio,
     * so a vault sitting on the short side displays its own side and portfolio address.
     */
    fun bilateral(counterpartyPortfolio: String): InstructionDecoder {
        Base58.address(counterpartyPortfolio)
        return InstructionDecoder { instruction, context -> decodeInstruction(instruction, context, counterpartyPortfolio) }
    }

    fun decode(instruction: Ix): DecodeResult? = decodeInstruction(instruction, DecodeContext(), null)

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
            instruction.matches(0, signer = false, writable = true) &&
            (
                (instruction.matches(1, signer = true, writable = false) &&
                    instruction.matches(2, signer = false, writable = true)) ||
                    (instruction.matches(1, signer = true, writable = true) &&
                        instruction.matches(2, signer = true, writable = true))
            )
        ) {
            val portfolio = instruction.keys[0].pubkey
            val authority = instruction.keys[1].pubkey
            val recipient = instruction.keys[2].pubkey
            // Within the frozen PerpAccount contract (no recipient field), accept close only when
            // rent returns to the closing authority (and to the locally verified expected vault
            // when vault context is present). Any third-party rent recipient returns null so
            // DecoderRegistry preserves the lossless unknown envelope with accounts[2] intact.
            if (recipient != authority) return null
            val expectedVault = context.vault
            if (expectedVault != null) {
                if (authority.value != expectedVault || recipient.value != expectedVault) return null
                if (!portfolioOwnerMatches(portfolio.value, expectedVault, context)) return null
            }
            return action(
                DecodedActionPerpAccount(
                    venue = VenueId.V_percolator,
                    op = DecodedActionPerpAccountOp.V_close,
                    account = portfolio,
                ),
            )
        }

        if (!instruction.matches(0, signer = false, writable = true, expected = DEX)) return null

        if (op == OP_INIT_PORTFOLIO &&
            bytes.size == 1 &&
            instruction.keys.size == 3 &&
            instruction.matches(1, signer = false, writable = true) &&
            instruction.matches(2, signer = true, writable = false)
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
            instruction.matches(1, signer = false, writable = true) &&
            instruction.matches(2, signer = true, writable = false) &&
            instruction.matches(
                3,
                signer = false,
                writable = true,
                expected = associatedTokenAddress(instruction.keys[2].pubkey.value),
            ) &&
            instruction.matches(4, signer = false, writable = false, expected = USDC_MINT) &&
            instruction.matches(5, signer = false, writable = true, expected = DEX_VAULT) &&
            instruction.matches(6, signer = false, writable = false, expected = Programs.TOKEN)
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

        if (op == OP_TRADE &&
            bytes.size == 18 &&
            instruction.keys.size == 6 &&
            instruction.matches(1, signer = false, writable = true) &&
            instruction.matches(2, signer = false, writable = true) &&
            instruction.matches(3, signer = true, writable = false) &&
            instruction.matches(4, signer = false, writable = true) &&
            instruction.matches(5, signer = true, writable = false)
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
            if (longPortfolio == shortPortfolio) return null
            if (!portfolioOwnerMatches(longPortfolio.value, longOwner.value, context)) return null
            if (!portfolioOwnerMatches(shortPortfolio.value, shortOwner.value, context)) return null
            val expectedVault = context.vault
            val (side, account) = when {
                bilateralCounterparty != null -> when (bilateralCounterparty) {
                    longPortfolio.value -> {
                        if (expectedVault != null &&
                            (shortOwner.value != expectedVault || longOwner.value == expectedVault)
                        ) {
                            return null
                        }
                        Side.V_short to shortPortfolio
                    }
                    shortPortfolio.value -> {
                        if (expectedVault != null &&
                            (longOwner.value != expectedVault || shortOwner.value == expectedVault)
                        ) {
                            return null
                        }
                        Side.V_long to longPortfolio
                    }
                    else -> return null
                }
                expectedVault != null -> {
                    val vaultIsLong = longOwner.value == expectedVault
                    val vaultIsShort = shortOwner.value == expectedVault
                    when {
                        vaultIsLong && !vaultIsShort -> Side.V_long to longPortfolio
                        vaultIsShort && !vaultIsLong -> Side.V_short to shortPortfolio
                        else -> return null
                    }
                }
                else -> return null
            }
            return tradeAction(mode, market, side, quantity, price, account)
        }

        if (op == OP_TRADE_WITH_MATCHER &&
            bytes.size == 20 &&
            (bytes[1].toInt() and 0xff) == 1 &&
            instruction.keys.size >= 7 &&
            instruction.matches(1, signer = false, writable = true) &&
            instruction.matches(2, signer = true, writable = false) &&
            instruction.matches(3, signer = false, writable = true, expected = LP) &&
            instruction.matches(4, signer = false, writable = false, expected = MATCHER) &&
            instruction.matches(5, signer = false, writable = true, expected = MATCHER_CONTEXT) &&
            instruction.matches(6, signer = false, writable = true) &&
            (7 until instruction.keys.size).all { instruction.matches(it, signer = false, writable = false) } &&
            instruction.keys.map { it.pubkey.value }.toSet().size == instruction.keys.size
        ) {
            val mode = bytes[2].toInt() and 0xff
            val takerIsLong = bytes[3].toInt() and 0xff
            val quantity = u64Le(bytes, 4)
            val price = u64Le(bytes, 12)
            val market = MARKETS[instruction.keys[6].pubkey.value] ?: return null
            if (mode > 1 || takerIsLong > 1 || quantity == BigInteger.ZERO || price == BigInteger.ZERO) return null
            // CLOSE keeps the position-side bit meaning: true reduces a long, false reduces a short.
            val side = if (takerIsLong == 1) Side.V_long else Side.V_short
            return tradeAction(mode, market, side, quantity, price, instruction.keys[1].pubkey)
        }

        // RefreshLeg (10), NETTED (mode 4), multi-leg baskets and unbounded prices remain unknown.
        return null
    }

    private fun tradeAction(
        mode: Int,
        market: String,
        side: Side,
        quantity: BigInteger,
        price: BigInteger,
        account: Address,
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

    private fun action(value: DecodedAction): DecodeResult = DecodeResult(listOf(value))

    private fun Ix.matches(index: Int, signer: Boolean, writable: Boolean, expected: String? = null): Boolean {
        val meta = keys.getOrNull(index) ?: return false
        return meta.isSigner == signer &&
            meta.isWritable == writable &&
            (expected == null || meta.pubkey.value == expected)
    }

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
