package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.VaultReader
import com.opensquadron.app.feature.assets.vaultAddress
import com.opensquadron.app.feature.send.CHANGED
import com.opensquadron.app.feature.send.DualTransferRpc
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.UNAVAILABLE
import com.opensquadron.app.feature.send.checkMint
import com.opensquadron.app.feature.send.checkedToken
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.spendable
import com.opensquadron.app.feature.settings.EndpointPair
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.tx.create.TransferAsset

internal const val WRAPPED_SOL = "So11111111111111111111111111111111111111112"
internal const val USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
internal const val NO_ROUTE = "This route couldn’t be verified. Try another amount or pair."
internal const val STALE_ROUTE = "The quote changed or expired. Get a new quote to review."
internal const val SWAP_STOP = "The simulations couldn’t verify this swap. Refresh balances and try another route."
internal const val SWAP_PERMISSION = "Only a member with permission to initiate can propose this swap."
internal const val SWAP_PENDING = "A swap is waiting for a status check. Open Swap to check it."
internal const val QUOTE_MS = 30_000L
internal val tolerances = listOf(10, 50, 100, 200)

// Only these exact mint / decimal pairs get a symbol. Other verified holdings keep their address.
private val known = linkedMapOf(
    "SOL" to ("SOL" to 9),
    USDC to ("USDC" to 6),
    "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" to ("USDT" to 6),
    "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh" to ("BTC" to 8),
    "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs" to ("ETH" to 8),
    "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ" to ("OTK" to 9),
    WRAPPED_SOL to ("wSOL" to 9),
)

internal val Holding.unit: String get() = known[mint]?.takeIf { it.second == decimals }?.first ?: Fmt.shortKey(mint)
internal val Holding.spl: String get() = if (mint == "SOL") WRAPPED_SOL else mint
internal fun Holding.token(): TransferAsset.Token {
    ensureTransfer(!frozen && !token2022 && (known[mint]?.second ?: decimals) == decimals,
        "This token version or precision isn’t supported for swaps.")
    return TransferAsset.Token(spl, decimals, Programs.TOKEN, false)
}
internal fun Holding.reference() = AssetRef(AssetMint(spl), unit, decimals.toLong())
internal fun Holding.exact(rawValue: String) = Fmt.rawToExact(rawValue, decimals) + " " + unit

internal data class SwapScope(
    val multisig: Address,
    val vaultIndex: Int,
    val member: Address?,
    val endpoints: EndpointPair,
) {
    init { require(vaultIndex in 0..255) }
    val vault = vaultAddress(multisig, vaultIndex).value
    val creator: String get() = member?.value ?: throw SendStop(SWAP_PERMISSION)
}

internal data class SwapOrder(
    val scope: SwapScope,
    val sell: Holding,
    val buy: Holding,
    val amount: String,
    val slippage: Int,
    val venue: SwapVenue? = null,
) {
    init {
        ensureTransfer(sell.vault == scope.vaultIndex && buy.vault == scope.vaultIndex && sell.spl != buy.spl, CHANGED)
        ensureTransfer(slippage in tolerances && amount.matches(Regex("[1-9][0-9]{0,19}")) &&
            BigInteger(amount).bitLength() <= 64 && BigInteger(amount) <= spendable(sell), CHANGED)
    }
    val source = sell.token().associatedAddress(scope.vault)
    val destination = buy.token().associatedAddress(scope.vault)
    val native = sell.mint == "SOL" || buy.mint == "SOL"
}

internal data class SwapBalances(
    val assets: List<Holding>,
    val slot: Long,
    val canPropose: Boolean,
    val partial: Boolean,
)

internal fun buyChoices(assets: List<Holding>, index: Int): List<Holding> {
    val held = assets.associateBy { it.mint }
    return held.values.toList() + known.mapNotNull { (mint, definition) ->
        if (mint in held || mint == WRAPPED_SOL) null else Holding(index, mint, "0", definition.second)
    }
}

/** Watchers use the same verified vault reads. A wallet address is never fabricated for a quote. */
internal suspend fun swapBalances(scope: SwapScope): SwapBalances {
    val rpc = DualTransferRpc(scope.endpoints)
    rpc.mainnet()
    val identity = when (val read = readSquadronIdentity(scope.multisig, scope.endpoints)) {
        is IdentityRead.Verified -> read.identity
        IdentityRead.Mismatch -> throw SendStop(STOP)
        else -> throw SendStop(UNAVAILABLE)
    }
    val read = when (val result = VaultReader(scope.endpoints)
        .read(scope.multisig, listOf(scope.vaultIndex), identity.slot)) {
        is BalanceRead.Verified -> result
        BalanceRead.Mismatch -> throw SendStop(STOP)
        BalanceRead.Unavailable -> throw SendStop(UNAVAILABLE)
    }
    ensureTransfer(read.items.all { it.vault == scope.vaultIndex } &&
        read.items.distinctBy { it.mint }.size == read.items.size, CHANGED)
    var partial = read.incompleteVaults.isNotEmpty()
    var slot = read.earliestSlot
    val supported = read.items.filter { !it.frozen && !it.token2022 }
    val assets = mutableListOf(supported.single { it.mint == "SOL" })
    for (group in supported.filter { it.mint != "SOL" }.chunked(45)) {
        val tokens = group.map { it.token() }
        val keys = tokens.flatMap { listOf(it.mint, it.associatedAddress(scope.vault)) }
        val verified = rpc.verified(keys, slot)
        slot = verified.slot
        for ((i, token) in tokens.withIndex()) {
            try {
                checkMint(verified[token.mint], token)
                val raw = checkedToken(verified[keys[2 * i + 1]], token, scope.vault)
                if (raw.signum() > 0) assets += group[i].copy(raw = raw.toString())
                if (raw.toString() != group[i].raw) partial = true
            } catch (_: SendStop) {
                partial = true
            } catch (_: IllegalArgumentException) {
                partial = true
            }
        }
    }
    return SwapBalances(assets, slot, scope.member != null && scope.member in identity.initiators,
        partial || supported.size != read.items.size)
}
