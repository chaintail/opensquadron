package opensquadron.chaincore.decode.phoenix

import java.math.BigInteger
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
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
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionTokenAccountCreate
import opensquadron.chaincore.model.DecodedActionTokenAuthority
import opensquadron.chaincore.model.DecodedActionTokenAuthorityOp
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Exact
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.RiskFlag
import opensquadron.chaincore.model.RiskFlagEnforcement
import opensquadron.chaincore.model.SettleMode
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.model.SimReason
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda

/**
 * Phoenix Eternal and Ember instruction decoder, pinned by the decode-phoenix vectors.
 * Pure local decoding: no network client, server state or account cache participates.
 *
 * Supported single instructions:
 * - Eternal: DepositFunds, WithdrawFunds, PlaceMarketOrder (ImmediateOrCancel with bounded price)
 * - Ember: EmberDeposit, EmberWithdraw (explicit Some(amount > 0))
 * - Associated Token: idempotent/create ATA for the pinned canonical Phoenix mint
 * - SPL Token: Approve / ApproveChecked (pinned Ember-state approval on the owner's canonical
 *   Phoenix-token ATA decodes as `perp.collateral withdraw`; any other delegate, account,
 *   mint/decimals or zero amount decodes as `token.authority approve` with `TOKEN_DELEGATE_OR_CLOSE`)
 *
 * Sequence decoding (`decodeInstructions` / `DecoderRegistry.decodeAllWithPhoenix`) collapses
 * `[EmberDeposit, DepositFunds]` and `[Approve(EMBER_STATE), optional CreateUsdcAta, WithdrawFunds, EmberWithdraw]`.
 * In sequence decoding, any non-Ember delegate, wrong account, excess approval or standalone
 * approval raises `TOKEN_DELEGATE_OR_CLOSE`.
 *
 * Trailing bytes, out-of-range fields, unbounded prices, `EmberWithdraw(None)`, `RegisterTrader`,
 * substituted accounts and altered privileges fail closed to unknown with `UNKNOWN_PROGRAM`.
 */
object PhoenixDecoder : InstructionDecoder {
    const val ETERNAL_PROGRAM = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih"
    const val EMBER_PROGRAM = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy"
    const val EMBER_STATE = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz"
    const val LOG_AUTHORITY = "GdxfTLSsdSY37G6fZoYtdGDSfgFnbT2EmRpuePZxWShS"
    const val GLOBAL_CONFIG = "2zskx2iyCvb6Stg7RBZkt1f6MrF4dpYtMG3yMvKwqtUZ"
    const val PERP_ASSET_MAP = "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC"
    const val USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    const val CANONICAL_MINT = "PhUsd11YkbjSaWjFncfAAmatntsjx3MgDR9B6g1ks3A"
    const val GLOBAL_VAULT = "csZXgw2G58hbiWc9ndxaxrQVYVvqdXgQzYLuznEzHJu"
    const val EMBER_VAULT = "FKcEb4TdPDTRuMnQDpSEPQBcrm15S73xiUD6Qf8ZLUkq"
    const val WITHDRAW_QUEUE = "3c3NTwpg7yW91FxijkHBXwVH1xUifun3Z8TC5eW5Si3K"
    const val GTI_HEADER = "HCrPXLByGqRh2szQi3gj7oRdRVBNi1gccAyn4CQCT3HK"
    const val ATB_HEADER = "2U32rSzzrQS3eVmGHsnbw5kcqKF3wQXpHGd3hMq5YJok"

    val USDC_ASSET: AssetRef = AssetRef(AssetMint(USDC_MINT), "USDC", 6L)

    enum class ArenaKind(internal val seed: String) {
        GTI("global_trader_index"),
        ATB("active_trader_buffer"),
    }

    data class MarketPin(
        val symbol: String,
        val market: String,
        val assetId: Int,
        val tickSize: BigInteger,
        val baseLotDecimals: Int,
        val spline: String,
    )

    val MARKET_PINS: Map<String, MarketPin> by lazy {
        val solMarket = "71Si24E4uc3oCaPbPZTozC1ptSNNqygjjebxSmErSsC2"
        val btcMarket = "AXFz1MuzMUBHi5UKJuK3FDCQ73o3rSzubGU2mPr4LLU7"
        val ethMarket = "9u7aqptdRFbsnnoHtjK13E5JkeM14EW5fAKTRPidVF88"
        val tick = BigInteger.valueOf(100L)
        mapOf(
            "SOL" to MarketPin("SOL", solMarket, 0, tick, 2, splineCollectionAddress(solMarket)),
            "BTC" to MarketPin("BTC", btcMarket, 1, tick, 4, splineCollectionAddress(btcMarket)),
            "ETH" to MarketPin("ETH", ethMarket, 2, tick, 3, splineCollectionAddress(ethMarket)),
        )
    }

    private val marketPinsByAddress: Map<String, MarketPin> by lazy {
        MARKET_PINS.values.associateBy { it.market }
    }

    private val arenaCache = ConcurrentHashMap<Pair<ArenaKind, Int>, String>()

    // Anchor-style 8-byte instruction discriminators matching Rise SDK 0.12.1.
    private val ETERNAL_DEPOSIT_FUNDS_DISC = byteArrayOf(
        202.toByte(), 39, 52, 211.toByte(), 53, 20, 250.toByte(), 88,
    )
    private val ETERNAL_WITHDRAW_FUNDS_DISC = byteArrayOf(
        241.toByte(), 36, 29, 111, 208.toByte(), 31, 104, 217.toByte(),
    )
    private val ETERNAL_PLACE_MARKET_ORDER_DISC = byteArrayOf(
        90, 118, 192.toByte(), 252.toByte(), 192.toByte(), 99, 39, 145.toByte(),
    )
    private val EMBER_DEPOSIT_DISC = byteArrayOf(
        242.toByte(), 35, 198.toByte(), 137.toByte(), 82, 225.toByte(), 242.toByte(), 182.toByte(),
    )
    private val EMBER_WITHDRAW_DISC = byteArrayOf(
        183.toByte(), 18, 70, 156.toByte(), 148.toByte(), 109, 161.toByte(), 34,
    )

    private const val ORDER_PACKET_IOC = 2
    private const val ORDER_FLAG_NONE = 0
    private const val ORDER_FLAG_REDUCE_ONLY = 128

    private data class ParsedSplApprove(
        val tokenAccount: Address,
        val delegate: Address,
        val delegateIsSigner: Boolean,
        val delegateIsWritable: Boolean,
        val owner: Address,
        val amount: BigInteger,
        val mint: Address? = null,
        val decimals: Int? = null,
    )

    private data class ParsedEmberCall(
        val direction: DecodedActionPerpCollateralDirection,
        val owner: String,
        val amount: BigInteger,
    )

    private data class ParsedEternalCollateral(
        val direction: DecodedActionPerpCollateralDirection,
        val trader: String,
        val traderAccount: Address,
        val amount: BigInteger,
    )

    private data class ParsedCreateAta(
        val owner: String,
        val mint: String,
        val action: DecodedActionTokenAccountCreate,
    )

    /** Registers Eternal and Ember program decoders on a caller-owned registry. */
    fun register(registry: DecoderRegistry): DecoderRegistry =
        registry.register(ETERNAL_PROGRAM, this).register(EMBER_PROGRAM, this)

    fun splineCollectionAddress(market: String, programId: String = ETERNAL_PROGRAM): String =
        Pda.findProgramAddress(
            listOf("spline".toByteArray(Charsets.US_ASCII), Base58.address(market)),
            programId,
        ).first

    fun traderAddress(
        authority: String,
        traderPdaIndex: Int = 0,
        subaccountIndex: Int = 0,
        programId: String = ETERNAL_PROGRAM,
    ): String {
        require(traderPdaIndex in 0..255) { "Trader PDA index must be in 0..255" }
        require(subaccountIndex in 0..100) { "Trader subaccount index must be in 0..100" }
        return Pda.findProgramAddress(
            listOf(
                "trader".toByteArray(Charsets.US_ASCII),
                Base58.address(authority),
                byteArrayOf(traderPdaIndex.toByte()),
                byteArrayOf(subaccountIndex.toByte()),
            ),
            programId,
        ).first
    }

    fun arenaAddress(kind: ArenaKind, arenaIndex: Int, programId: String = ETERNAL_PROGRAM): String {
        require(arenaIndex in 1..255) { "Additional arena index must be in 1..255" }
        if (programId == ETERNAL_PROGRAM) {
            return arenaCache.computeIfAbsent(kind to arenaIndex) {
                Pda.findProgramAddress(
                    listOf(kind.seed.toByteArray(Charsets.US_ASCII), byteArrayOf(arenaIndex.toByte())),
                    ETERNAL_PROGRAM,
                ).first
            }
        }
        return Pda.findProgramAddress(
            listOf(kind.seed.toByteArray(Charsets.US_ASCII), byteArrayOf(arenaIndex.toByte())),
            programId,
        ).first
    }

    fun associatedTokenAddress(owner: String, mint: String, tokenProgram: String = Programs.TOKEN): String =
        Pda.findProgramAddress(
            listOf(Base58.address(owner), Base58.address(tokenProgram), Base58.address(mint)),
            Programs.ATA,
        ).first

    /** Single-instruction decoder returning null for unsupported or tampered layouts. */
    fun decode(instruction: Ix): DecodeResult? {
        val bytes = validateEnvelope(instruction)
        return decodeSingleBytes(instruction, bytes)
    }

    override fun decode(instruction: Ix, context: DecodeContext): DecodeResult? {
        val bytes = validateEnvelope(instruction)
        return decodeSingleBytes(instruction, bytes)
    }

    /**
     * Decodes a single Phoenix instruction with its risk flags (`TOKEN_DELEGATE_OR_CLOSE` on
     * non-Ember delegates; `UNKNOWN_PROGRAM` with lossless raw bytes on unsupported or tampered
     * instructions). Mirrors TypeScript `decodePhoenixInstruction`.
     */
    fun decodeInstruction(instruction: Ix): DecodeResult {
        val bytes = validateEnvelope(instruction)
        return decodeSingleBytes(instruction, bytes) ?: unknownResult(instruction, bytes)
    }

    /**
     * Decodes a Phoenix instruction sequence. Mirrors TypeScript `decodePhoenixInstructions`.
     * Collapses `[EmberDeposit, DepositFunds]` and `[Approve(EMBER_STATE), optional CreateUsdcAta, WithdrawFunds, EmberWithdraw]`.
     * Any other delegate, wrong token account, excess approval or standalone approval raises `TOKEN_DELEGATE_OR_CLOSE`.
     */
    fun decodeInstructions(instructions: List<Ix>): DecodeResult =
        decodeSequence(instructions, fallback = null, context = DecodeContext())

    /**
     * Sequence-aware decoding through a caller-owned `DecoderRegistry`.
     * Applies Phoenix withdrawal-triple and deposit-pair collapses and delegates all other
     * instructions to `registry`.
     */
    fun decodeAll(
        instructions: List<Ix>,
        registry: DecoderRegistry,
        context: DecodeContext = DecodeContext(),
    ): DecodeResult = decodeSequence(instructions, fallback = registry, context = context)

    /** Maps Phoenix Eternal and Ember custom program error codes to typed `SimReason` values. */
    fun explainError(code: Int): SimReason? = when {
        code < 0 -> null
        code in setOf(12289, 12293, 12294, 12305) -> SimReason.V_staleOracle
        code in setOf(24578, 24582, 24589, 24590) -> SimReason.V_priceBandPassed
        code in setOf(6028, 8201, 20481, 20484, 36865) -> SimReason.V_insufficientFunds
        code in setOf(8193, 8449, 16385, 24580, 24581, 24588, 37123, 37126, 37136) -> SimReason.V_venueRefusesFill
        code in 257..271 || code in 6000..6035 || code in setOf(16386, 16387, 16388, 24584) -> SimReason.V_programError
        else -> null
    }

    private fun decodeSingleBytes(ix: Ix, data: ByteArray): DecodeResult? {
        return when (ix.programId.value) {
            Programs.ATA -> parseCreateAta(ix, data, setOf(CANONICAL_MINT))?.let { action(it.action) }
            Programs.TOKEN -> {
                val approve = parseSplApprove(ix, data) ?: return null
                if (isPinnedEmberWithdrawApproval(approve)) {
                    action(
                        DecodedActionPerpCollateral(
                            venue = VenueId.V_phoenix,
                            direction = DecodedActionPerpCollateralDirection.V_withdraw,
                            asset = USDC_ASSET,
                            amount = Exact(rawAmount(approve.amount, 6L)),
                            account = Address(traderAddress(approve.owner.value, 0, 0)),
                        ),
                    )
                } else {
                    DecodeResult(
                        actions = listOf(
                            DecodedActionTokenAuthority(
                                op = DecodedActionTokenAuthorityOp.V_approve,
                                account = approve.tokenAccount,
                                to = approve.delegate,
                            ),
                        ),
                        flags = listOf(tokenDelegateFlag(approve)),
                    )
                }
            }
            EMBER_PROGRAM -> {
                val ember = parseEmberCall(ix, data) ?: return null
                action(
                    DecodedActionPerpCollateral(
                        venue = VenueId.V_phoenix,
                        direction = ember.direction,
                        asset = USDC_ASSET,
                        amount = Exact(rawAmount(ember.amount, 6L)),
                        account = Address(traderAddress(ember.owner, 0, 0)),
                    ),
                )
            }
            ETERNAL_PROGRAM -> {
                val collateral = parseEternalCollateral(ix, data)
                if (collateral != null) {
                    action(
                        DecodedActionPerpCollateral(
                            venue = VenueId.V_phoenix,
                            direction = collateral.direction,
                            asset = USDC_ASSET,
                            amount = Exact(rawAmount(collateral.amount, 6L)),
                            account = collateral.traderAccount,
                        ),
                    )
                } else {
                    parsePlaceMarketOrder(ix, data)?.let(::action)
                }
            }
            else -> null
        }
    }

    private fun decodeSequence(
        instructions: List<Ix>,
        fallback: DecoderRegistry?,
        context: DecodeContext,
    ): DecodeResult {
        val rawData = instructions.map(::validateEnvelope)
        val actions = mutableListOf<DecodedAction>()
        val flags = mutableListOf<RiskFlag>()
        var i = 0

        while (i < instructions.size) {
            val ix = instructions[i]
            val data = rawData[i]

            // Match Phoenix withdrawal sequence: Approve(EMBER_STATE) -> [CreateUsdcAta] -> WithdrawFunds -> EmberWithdraw.
            if (ix.programId.value == Programs.TOKEN) {
                val approve = parseSplApprove(ix, data)
                if (approve != null) {
                    val checkedMintMatchesContext = approve.mint == null || context.assets[approve.mint.value].let { known ->
                        known == null || (known.mint.value == approve.mint.value && known.decimals == approve.decimals?.toLong())
                    }
                    if (checkedMintMatchesContext && isPinnedEmberWithdrawApproval(approve)) {
                        var cursor = i + 1
                        var optionalUsdcAta: DecodedActionTokenAccountCreate? = null
                        var contextDisagreesOnAta = false
                        if (cursor < instructions.size) {
                            val maybeAta = parseCreateAta(instructions[cursor], rawData[cursor], setOf(USDC_MINT))
                            if (maybeAta != null && maybeAta.owner == approve.owner.value) {
                                val knownUsdc = context.assets[USDC_MINT]
                                if (knownUsdc != null && knownUsdc.mint.value != USDC_MINT) {
                                    contextDisagreesOnAta = true
                                } else {
                                    val label = if (fallback != null) knownUsdc?.symbol ?: USDC_MINT else USDC_MINT
                                    optionalUsdcAta = DecodedActionTokenAccountCreate(
                                        detail = "Associated token account for $label owned by ${maybeAta.owner}",
                                    )
                                    cursor += 1
                                }
                            }
                        }
                        if (!contextDisagreesOnAta && cursor + 1 < instructions.size) {
                            val wf = parseEternalCollateral(instructions[cursor], rawData[cursor])
                            val ew = parseEmberCall(instructions[cursor + 1], rawData[cursor + 1])
                            if (
                                wf != null && wf.direction == DecodedActionPerpCollateralDirection.V_withdraw &&
                                wf.trader == approve.owner.value &&
                                ew != null && ew.direction == DecodedActionPerpCollateralDirection.V_withdraw &&
                                ew.owner == approve.owner.value &&
                                approve.amount == ew.amount &&
                                wf.amount <= approve.amount
                            ) {
                                if (optionalUsdcAta != null) actions.add(optionalUsdcAta)
                                actions.add(
                                    DecodedActionPerpCollateral(
                                        venue = VenueId.V_phoenix,
                                        direction = DecodedActionPerpCollateralDirection.V_withdraw,
                                        asset = USDC_ASSET,
                                        amount = Exact(rawAmount(ew.amount, 6L)),
                                        account = wf.traderAccount,
                                    ),
                                )
                                i = cursor + 2
                                continue
                            }
                        }
                    }
                    // If ApproveChecked disagrees with verified context metadata in registry mode, fail closed via registry.
                    if (!checkedMintMatchesContext && fallback != null) {
                        val res = fallback.decode(ix, context)
                        actions.addAll(res.actions)
                        flags.addAll(res.flags)
                        i += 1
                        continue
                    }
                    // Any non-Ember delegate, wrong account, excess approval, or standalone approval raises TOKEN_DELEGATE_OR_CLOSE.
                    actions.add(
                        DecodedActionTokenAuthority(
                            op = DecodedActionTokenAuthorityOp.V_approve,
                            account = approve.tokenAccount,
                            to = approve.delegate,
                        ),
                    )
                    flags.add(tokenDelegateFlag(approve))
                    i += 1
                    continue
                }
            }

            // Match Phoenix deposit pair: EmberDeposit + DepositFunds for the same owner and amount.
            if (ix.programId.value == EMBER_PROGRAM && i + 1 < instructions.size) {
                val ed = parseEmberCall(ix, data)
                if (ed != null && ed.direction == DecodedActionPerpCollateralDirection.V_deposit) {
                    val df = parseEternalCollateral(instructions[i + 1], rawData[i + 1])
                    if (
                        df != null &&
                        df.direction == DecodedActionPerpCollateralDirection.V_deposit &&
                        df.trader == ed.owner &&
                        df.amount == ed.amount
                    ) {
                        actions.add(
                            DecodedActionPerpCollateral(
                                venue = VenueId.V_phoenix,
                                direction = DecodedActionPerpCollateralDirection.V_deposit,
                                asset = USDC_ASSET,
                                amount = Exact(rawAmount(df.amount, 6L)),
                                account = df.traderAccount,
                            ),
                        )
                        i += 2
                        continue
                    }
                }
            }

            val single = if (fallback != null) {
                fallback.decode(ix, context)
            } else {
                decodeSingleBytes(ix, data) ?: unknownResult(ix, data)
            }
            actions.addAll(single.actions)
            flags.addAll(single.flags)
            i += 1
        }

        return DecodeResult(actions, flags)
    }

    /** Verifies the contiguous GTI + ATB writable arena slice with no duplicate or substituted accounts. */
    private fun validArenas(ix: Ix, start: Int, end: Int): Boolean {
        if (end - start < 2) return false
        if (!ix.isFixedAccount(start, writable = true, expected = GTI_HEADER)) return false
        var atbStart = -1
        for (i in (start + 1) until end) {
            if (ix.keys[i].pubkey.value == ATB_HEADER) {
                atbStart = i
                break
            }
        }
        if (atbStart < start + 1) return false
        val seen = HashSet<String>(end - start)
        for (i in start until end) {
            val k = ix.keys[i]
            if (k.isSigner || !k.isWritable || !seen.add(k.pubkey.value)) return false
        }
        for (i in (start + 1) until atbStart) {
            val arenaIndex = i - start
            if (arenaIndex !in 1..255) return false
            if (ix.keys[i].pubkey.value != arenaAddress(ArenaKind.GTI, arenaIndex)) return false
        }
        for (i in (atbStart + 1) until end) {
            val arenaIndex = i - atbStart
            if (arenaIndex !in 1..255) return false
            if (ix.keys[i].pubkey.value != arenaAddress(ArenaKind.ATB, arenaIndex)) return false
        }
        return true
    }

    private fun parseSplApprove(ix: Ix, data: ByteArray): ParsedSplApprove? {
        if (ix.programId.value != Programs.TOKEN || data.isEmpty()) return null
        val tag = data[0].toInt() and 0xff
        if (tag == 4) {
            if (data.size != 9 || ix.keys.size != 3) return null
            if (
                !ix.isFixedAccount(0, writable = true) ||
                !ix.hasPrivileges(1, requireSigner = false, requireWritable = false) ||
                !ix.hasPrivileges(2, requireSigner = true, requireWritable = false)
            ) {
                return null
            }
            return ParsedSplApprove(
                tokenAccount = ix.keys[0].pubkey,
                delegate = ix.keys[1].pubkey,
                delegateIsSigner = ix.keys[1].isSigner,
                delegateIsWritable = ix.keys[1].isWritable,
                owner = ix.keys[2].pubkey,
                amount = u64Le(data, 1),
            )
        }
        if (tag == 13) {
            if (data.size != 10 || ix.keys.size != 4) return null
            if (
                !ix.isFixedAccount(0, writable = true) ||
                !ix.isFixedNonSigner(1, requireWritable = false) ||
                !ix.hasPrivileges(2, requireSigner = false, requireWritable = false) ||
                !ix.hasPrivileges(3, requireSigner = true, requireWritable = false)
            ) {
                return null
            }
            return ParsedSplApprove(
                tokenAccount = ix.keys[0].pubkey,
                mint = ix.keys[1].pubkey,
                delegate = ix.keys[2].pubkey,
                delegateIsSigner = ix.keys[2].isSigner,
                delegateIsWritable = ix.keys[2].isWritable,
                owner = ix.keys[3].pubkey,
                amount = u64Le(data, 1),
                decimals = data[9].toInt() and 0xff,
            )
        }
        return null
    }

    private fun isPinnedEmberWithdrawApproval(parsed: ParsedSplApprove): Boolean {
        if (parsed.delegate.value != EMBER_STATE || parsed.delegateIsSigner || parsed.delegateIsWritable) return false
        if (parsed.amount <= BigInteger.ZERO) return false
        if (parsed.mint != null && (parsed.mint.value != CANONICAL_MINT || parsed.decimals != 6)) return false
        return parsed.tokenAccount.value == associatedTokenAddress(parsed.owner.value, CANONICAL_MINT)
    }

    private fun parseEmberCall(ix: Ix, data: ByteArray): ParsedEmberCall? {
        if (ix.programId.value != EMBER_PROGRAM || data.size < 9 || ix.keys.size != 8) return null
        val disc = data.copyOfRange(0, 8)
        val isDeposit = disc.contentEquals(EMBER_DEPOSIT_DISC)
        val isWithdraw = !isDeposit && disc.contentEquals(EMBER_WITHDRAW_DISC)
        if (!isDeposit && !isWithdraw) return null

        val amount = if (isDeposit) {
            if (data.size != 16) return null
            u64Le(data, 8)
        } else {
            // EmberWithdraw carries Option<u64>: only explicit Some(amount > 0) has a verifiable amount.
            if (data.size != 17 || (data[8].toInt() and 0xff) != 1) return null
            u64Le(data, 9)
        }
        if (amount <= BigInteger.ZERO) return null

        val owner = ix.keys[0].pubkey.value
        val usdcAta = associatedTokenAddress(owner, USDC_MINT)
        val phoenixAta = associatedTokenAddress(owner, CANONICAL_MINT)
        if (
            !ix.hasPrivileges(0, requireSigner = true, requireWritable = false) ||
            !ix.isFixedAccount(1, writable = false, expected = EMBER_STATE) ||
            !ix.isFixedAccount(2, writable = false, expected = USDC_MINT) ||
            !ix.isFixedAccount(3, writable = true, expected = CANONICAL_MINT) ||
            !ix.isFixedAccount(4, writable = true, expected = usdcAta) ||
            !ix.isFixedAccount(5, writable = true, expected = phoenixAta) ||
            !ix.isFixedAccount(6, writable = true, expected = EMBER_VAULT) ||
            !ix.isFixedAccount(7, writable = false, expected = Programs.TOKEN)
        ) {
            return null
        }
        val direction = if (isDeposit) {
            DecodedActionPerpCollateralDirection.V_deposit
        } else {
            DecodedActionPerpCollateralDirection.V_withdraw
        }
        return ParsedEmberCall(direction, owner, amount)
    }

    private fun parseEternalCollateral(ix: Ix, data: ByteArray): ParsedEternalCollateral? {
        if (ix.programId.value != ETERNAL_PROGRAM || data.size != 16) return null
        val disc = data.copyOfRange(0, 8)
        val isDeposit = disc.contentEquals(ETERNAL_DEPOSIT_FUNDS_DISC)
        val isWithdraw = !isDeposit && disc.contentEquals(ETERNAL_WITHDRAW_FUNDS_DISC)
        if (!isDeposit && !isWithdraw) return null

        val amount = u64Le(data, 8)
        if (amount <= BigInteger.ZERO) return null

        if (
            !ix.isFixedAccount(0, writable = false, expected = ETERNAL_PROGRAM) ||
            !ix.isFixedAccount(1, writable = false, expected = LOG_AUTHORITY) ||
            !ix.isFixedAccount(2, writable = true, expected = GLOBAL_CONFIG) ||
            !ix.hasPrivileges(3, requireSigner = true, requireWritable = false)
        ) {
            return null
        }
        val trader = ix.keys[3].pubkey.value
        val phoenixAta = associatedTokenAddress(trader, CANONICAL_MINT)

        if (isDeposit) {
            if (ix.keys.size < 10) return null
            if (
                !ix.isFixedAccount(4, writable = true, expected = phoenixAta) ||
                !ix.isFixedAccount(5, writable = true) ||
                !ix.isFixedAccount(6, writable = true, expected = GLOBAL_VAULT) ||
                !ix.isFixedAccount(7, writable = false, expected = Programs.TOKEN) ||
                !validArenas(ix, 8, ix.keys.size)
            ) {
                return null
            }
            return ParsedEternalCollateral(
                direction = DecodedActionPerpCollateralDirection.V_deposit,
                trader = trader,
                traderAccount = ix.keys[5].pubkey,
                amount = amount,
            )
        }

        if (ix.keys.size < 12) return null
        if (
            !ix.isFixedAccount(4, writable = true) ||
            !ix.isFixedAccount(5, writable = true, expected = PERP_ASSET_MAP) ||
            !ix.isFixedAccount(6, writable = true, expected = GLOBAL_VAULT) ||
            !ix.isFixedAccount(7, writable = true, expected = phoenixAta) ||
            !ix.isFixedAccount(8, writable = false, expected = Programs.TOKEN) ||
            !validArenas(ix, 9, ix.keys.size - 1) ||
            !ix.isFixedAccount(ix.keys.size - 1, writable = true, expected = WITHDRAW_QUEUE)
        ) {
            return null
        }
        return ParsedEternalCollateral(
            direction = DecodedActionPerpCollateralDirection.V_withdraw,
            trader = trader,
            traderAccount = ix.keys[4].pubkey,
            amount = amount,
        )
    }

    private fun parseCreateAta(ix: Ix, data: ByteArray, allowedMints: Set<String>): ParsedCreateAta? {
        if (ix.programId.value != Programs.ATA || ix.keys.size != 6) return null
        if (data.size > 1 || (data.size == 1 && (data[0].toInt() and 0xff) !in 0..1)) return null
        val owner = ix.keys[2].pubkey.value
        val mint = ix.keys[3].pubkey.value
        if (mint !in allowedMints) return null
        val expectedAta = associatedTokenAddress(owner, mint)
        val mintOk = if (mint == CANONICAL_MINT) {
            ix.isFixedNonSigner(3, requireWritable = false, expected = mint)
        } else {
            ix.isFixedAccount(3, writable = false, expected = mint)
        }
        if (
            !ix.hasPrivileges(0, requireSigner = true, requireWritable = true) ||
            !ix.isFixedAccount(1, writable = true, expected = expectedAta) ||
            !ix.hasPrivileges(2, requireSigner = false, requireWritable = false) ||
            !mintOk ||
            !ix.isFixedAccount(4, writable = false, expected = Programs.SYSTEM) ||
            !ix.isFixedAccount(5, writable = false, expected = Programs.TOKEN)
        ) {
            return null
        }
        return ParsedCreateAta(
            owner = owner,
            mint = mint,
            action = DecodedActionTokenAccountCreate(
                detail = "Associated token account for $mint owned by $owner",
            ),
        )
    }

    private fun parsePlaceMarketOrder(ix: Ix, data: ByteArray): DecodedAction? {
        if (ix.programId.value != ETERNAL_PROGRAM || ix.keys.size < 10) return null
        if (data.size < 9 || !data.copyOfRange(0, 8).contentEquals(ETERNAL_PLACE_MARKET_ORDER_DISC)) return null
        if ((data[8].toInt() and 0xff) != ORDER_PACKET_IOC) return null

        var offset = 9
        fun readU8(): Int? = if (offset + 1 <= data.size) (data[offset++].toInt() and 0xff) else null
        fun readU64(): BigInteger? {
            if (offset + 8 > data.size) return null
            val v = u64Le(data, offset)
            offset += 8
            return v
        }
        // Returns Pair(valid, value) where value is null for None.
        fun readOptionU64(): Pair<Boolean, BigInteger?> {
            val tag = readU8() ?: return false to null
            return when (tag) {
                0 -> true to null
                1 -> {
                    val v = readU64() ?: return false to null
                    true to v
                }
                else -> false to null
            }
        }

        val side = readU8() ?: return null
        if (side != 0 && side != 1) return null
        val (priceOk, price) = readOptionU64()
        if (!priceOk || price == null || price <= BigInteger.ZERO) return null
        val numBaseLots = readU64() ?: return null
        if (numBaseLots <= BigInteger.ZERO) return null
        val (numQuoteOk, numQuote) = readOptionU64()
        if (!numQuoteOk || numQuote != null) return null
        readU64() ?: return null // minBaseLotsToFill
        readU64() ?: return null // minQuoteLotsToFill
        val selfTrade = readU8() ?: return null
        if (selfTrade > 2) return null
        val (matchLimitOk, _) = readOptionU64()
        if (!matchLimitOk) return null
        if (offset + 16 > data.size) return null
        offset += 16 // clientOrderId (u128)
        val (lastValidSlotOk, _) = readOptionU64()
        if (!lastValidSlotOk) return null
        val orderFlags = readU8() ?: return null
        val cancelExisting = readU8() ?: return null
        if (cancelExisting > 1 || offset != data.size) return null
        if (orderFlags != ORDER_FLAG_NONE && orderFlags != ORDER_FLAG_REDUCE_ONLY) return null

        val orderbook = ix.keys[ix.keys.size - 2].pubkey.value
        val pin = marketPinsByAddress[orderbook] ?: return null
        if (
            !ix.isFixedAccount(0, writable = false, expected = ETERNAL_PROGRAM) ||
            !ix.isFixedAccount(1, writable = false, expected = LOG_AUTHORITY) ||
            !ix.isFixedAccount(2, writable = true, expected = GLOBAL_CONFIG) ||
            !ix.hasPrivileges(3, requireSigner = true, requireWritable = false) ||
            !ix.isFixedAccount(4, writable = true) ||
            !ix.isFixedAccount(5, writable = true, expected = PERP_ASSET_MAP) ||
            !validArenas(ix, 6, ix.keys.size - 2) ||
            !ix.isFixedAccount(ix.keys.size - 2, writable = true, expected = pin.market) ||
            !ix.isFixedAccount(ix.keys.size - 1, writable = true, expected = pin.spline)
        ) {
            return null
        }

        val reduceOnly = orderFlags == ORDER_FLAG_REDUCE_ONLY
        // Reduce-only orders trade opposite to the position side: a Bid closes a short; an Ask closes a long.
        val positionSide = if (reduceOnly) {
            if (side == 0) Side.V_short else Side.V_long
        } else {
            if (side == 0) Side.V_long else Side.V_short
        }
        val sizeBase = Exact(rawAmount(numBaseLots, pin.baseLotDecimals.toLong()))
        val limitPrice = Exact(rawAmount(price.multiply(pin.tickSize), (6 - pin.baseLotDecimals).toLong()))
        val account = ix.keys[4].pubkey

        return if (reduceOnly) {
            DecodedActionPerpClose(
                venue = VenueId.V_phoenix,
                market = pin.symbol,
                side = positionSide,
                sizeBase = sizeBase,
                limitPrice = limitPrice,
                settle = SettleMode.V_sync,
                account = account,
            )
        } else {
            DecodedActionPerpOpen(
                venue = VenueId.V_phoenix,
                market = pin.symbol,
                side = positionSide,
                sizeBase = sizeBase,
                limitPrice = limitPrice,
                settle = SettleMode.V_sync,
                account = account,
            )
        }
    }

    private fun tokenDelegateFlag(parsed: ParsedSplApprove): RiskFlag = RiskFlag(
        code = RiskCode.V_TOKEN_DELEGATE_OR_CLOSE,
        severity = Severity.V_danger,
        enforcement = RiskFlagEnforcement.V_advisory,
        evidence = mapOf(
            "account" to parsed.tokenAccount.value,
            "delegate" to parsed.delegate.value,
            "amount" to parsed.amount.toString(),
        ),
    )

    private fun unknownResult(ix: Ix, data: ByteArray): DecodeResult {
        val phoenixProgram = ix.programId.value == ETERNAL_PROGRAM || ix.programId.value == EMBER_PROGRAM
        return DecodeResult(
            actions = listOf(
                DecodedActionUnknown(
                    programId = ix.programId,
                    accounts = ix.keys.toList(),
                    dataHex = data.hex(),
                ),
            ),
            flags = listOf(
                RiskFlag(
                    code = RiskCode.V_UNKNOWN_PROGRAM,
                    severity = Severity.V_danger,
                    enforcement = RiskFlagEnforcement.V_advisory,
                    evidence = mapOf(
                        "programId" to ix.programId.value,
                        "reason" to if (phoenixProgram) "unsupportedOrMalformedInstruction" else "unregisteredProgram",
                    ),
                ),
            ),
        )
    }

    private fun action(value: DecodedAction): DecodeResult = DecodeResult(listOf(value))

    /** Minimum required privileges so compiled Squads/Solana messages decode without rejecting promoted bits. */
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

    /** Fixed program/state/mint/PDA accounts keep exact non-signer and writability flags. */
    private fun Ix.isFixedAccount(index: Int, writable: Boolean, expected: String? = null): Boolean {
        val meta = keys.getOrNull(index) ?: return false
        return !meta.isSigner &&
            meta.isWritable == writable &&
            (expected == null || meta.pubkey.value == expected)
    }

    /** Fixed non-signer account whose writability may be promoted by another instruction in a compiled message. */
    private fun Ix.isFixedNonSigner(index: Int, requireWritable: Boolean, expected: String? = null): Boolean {
        val meta = keys.getOrNull(index) ?: return false
        return !meta.isSigner &&
            (!requireWritable || meta.isWritable) &&
            (expected == null || meta.pubkey.value == expected)
    }

    private fun validateEnvelope(instruction: Ix): ByteArray {
        val bytes = decodeBase64(instruction.dataB64)
        Base58.address(instruction.programId.value)
        instruction.keys.forEach { Base58.address(it.pubkey.value) }
        return bytes
    }

    private fun decodeBase64(text: String): ByteArray = Base64.getDecoder().decode(text).also {
        require(Base64.getEncoder().encodeToString(it) == text) { "Expected canonical base64" }
    }

    private fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun u64Le(bytes: ByteArray, offset: Int): BigInteger =
        BigInteger(1, bytes.copyOfRange(offset, offset + 8).reversedArray())
}

/** Registers Phoenix Eternal and Ember decoders on a caller-owned registry. */
fun DecoderRegistry.registerPhoenix(): DecoderRegistry = PhoenixDecoder.register(this)

/** Decodes an instruction list through this registry with Phoenix withdrawal/deposit collapsing. */
fun DecoderRegistry.decodeAllWithPhoenix(
    instructions: List<Ix>,
    context: DecodeContext = DecodeContext(),
): DecodeResult = PhoenixDecoder.decodeAll(instructions, this, context)
