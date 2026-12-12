package com.opensquadron.app.feature.swap

import com.opensquadron.app.feature.send.ensureTransfer
import java.math.BigInteger
import java.util.Base64
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.rawAmount
import opensquadron.chaincore.decode.extra.JupiterSwap
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.DecodedActionSwap
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferAsset
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.TransactionInstruction

internal const val ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
internal const val MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"

private fun key(value: String, writable: Boolean = false, signer: Boolean = false) =
    IxKey(Address(value), signer, writable)

internal fun TransactionInstruction.model() = Ix(Address(programId),
    accounts.map { key(it.pubkey, it.isWritable, it.isSigner) }, Base64.getEncoder().encodeToString(data))

private fun associated(owner: String, mint: String) =
    TransferAsset.Token(mint, 0, Programs.TOKEN, false).associatedAddress(owner)

private fun createAccount(vault: String, token: TransferAsset.Token) = TransactionInstruction(ATA_PROGRAM,
    listOf(AccountMeta(vault, true, true), AccountMeta(token.associatedAddress(vault), isWritable = true),
        AccountMeta(vault), AccountMeta(token.mint), AccountMeta(Programs.SYSTEM), AccountMeta(token.program)),
    byteArrayOf(1))

private fun littleEndian(text: String) = ByteArray(8) { i -> BigInteger(text).shiftRight(i * 8).toByte() }

/** The two V2 discriminators are followed by the optional shared authority, amounts and a linear
 * route. The zero fields rule out both platform and positive-slippage fees. */
private fun SwapQuote.payload(authority: Int?): ByteArray {
    val prefix = if (authority == null) "bb64facc31c4af14" else "d19853937cfed8e9"
    var bytes = prefix.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    if (authority != null) bytes += authority.toByte()
    bytes += littleEndian(order.amount) + littleEndian(outRaw)
    bytes += byteArrayOf(order.slippage.toByte(), (order.slippage shr 8).toByte(), 0, 0, 0, 0,
        legs.size.toByte(), 0, 0, 0)
    for ((i, leg) in legs.withIndex()) {
        bytes += byteArrayOf(leg.venue.variant.toByte(), 0x10, 0x27, i.toByte(), (i + 1).toByte())
    }
    return bytes
}

/** Pin each supported adapter's authority, pool, token program and direction. Variable pool accounts
 * still require program-owner checks on both providers. Extra signer / vault aliases are forbidden. */
private fun SwapQuote.checkLegs(remaining: List<IxKey>, authority: String) {
    var offset = 0
    val protected = setOf(order.source, order.destination, order.scope.vault, authority) +
        listOfNotNull(order.scope.member?.value, order.scope.multisig.value)
    for (leg in legs) {
        val length = when (leg.venue) {
            SwapVenue.ONE -> 12
            SwapVenue.BYREAL -> 21
            SwapVenue.RAYDIUM -> 15
        }
        val keys = remaining.subList(offset, offset + length)
        offset += length
        require(keys[0] == key(leg.venue.program))
        val src = key(associated(authority, leg.input), writable = true)
        val dst = key(associated(authority, leg.output), writable = true)
        val roles = when (leg.venue) {
            SwapVenue.ONE -> mapOf(2 to key(leg.pool, true), 6 to key(authority, true),
                7 to src, 8 to dst, 11 to key(Programs.TOKEN))
            SwapVenue.BYREAL -> mapOf(1 to key(authority), 3 to key(leg.pool, true), 4 to src, 5 to dst,
                // Byreal always takes both token programs, even for two classic SPL mints.
                9 to key(Programs.TOKEN), 10 to key(Programs.TOKEN_2022), 11 to key(MEMO_PROGRAM),
                12 to key(leg.input), 13 to key(leg.output), 20 to key(JupiterSwap.PROGRAM))
            SwapVenue.RAYDIUM -> mapOf(1 to key(authority), 3 to key(leg.pool, true), 4 to src,
                5 to dst, 9 to key(Programs.TOKEN), 14 to key(JupiterSwap.PROGRAM))
        }
        val writable = when (leg.venue) {
            SwapVenue.ONE -> setOf(2, 4, 5, 6, 7, 8, 9, 10)
            SwapVenue.BYREAL -> setOf(3, 4, 5, 6, 7, 8, 15, 16, 17)
            SwapVenue.RAYDIUM -> setOf(3, 4, 5, 6, 7, 8, 10, 11, 12, 13)
        }
        for ((index, entry) in keys.withIndex()) {
            require(!entry.isSigner && entry.isWritable == (index in writable))
            if (index in roles) require(entry == roles[index])
            else require(entry.pubkey.value !in protected && entry.pubkey.value != leg.pool)
        }
    }
    require(offset == remaining.size)
}

private fun SwapQuote.route(): TransactionInstruction {
    val bytes = Base64.getDecoder().decode(swap.dataB64)
    val shared = if (bytes.first() == 0xd1.toByte()) bytes[8].toInt() and 255 else null
    val canonical = payload(shared)
    require(canonical.contentEquals(bytes) && swap.programId.value == JupiterSwap.PROGRAM)
    val vault = order.scope.vault
    val authority = shared?.let { JupiterSwap.programAuthority(it) } ?: vault
    val fixed = buildList {
        if (shared != null) add(key(authority))
        add(key(vault, signer = true))
        add(key(order.source, true))
        if (shared != null) {
            add(key(associated(authority, order.sell.spl), true))
            add(key(associated(authority, order.buy.spl), true))
        }
        add(key(order.destination, true))
        add(key(order.sell.spl))
        add(key(order.buy.spl))
        add(key(Programs.TOKEN))
        add(key(Programs.TOKEN))
        if (shared == null) add(key(JupiterSwap.PROGRAM))
        add(key(JupiterSwap.EVENT_AUTHORITY))
        add(key(JupiterSwap.PROGRAM))
    }
    require(swap.keys.take(fixed.size) == fixed)
    checkLegs(swap.keys.drop(fixed.size), authority)
    val sell = order.sell.reference()
    val buy = order.buy.reference()
    val decoder = DecodeContext(assets = mapOf(order.sell.spl to sell, order.buy.spl to buy),
        tokenAccounts = mapOf(order.source to sell, order.destination to buy), vault = vault)
    val decoded = requireNotNull(JupiterSwap.decode(swap, decoder))
    val action = decoded.actions.single() as DecodedActionSwap
    require(decoded.flags.isEmpty() && action.sell == sell && action.buy == buy &&
        action.sellAmount.value == rawAmount(BigInteger(order.amount), sell.decimals) &&
        action.minBuyAmount.value == rawAmount(BigInteger(minimum), buy.decimals))
    return TransactionInstruction(JupiterSwap.PROGRAM,
        swap.keys.map { AccountMeta(it.pubkey.value, it.isSigner, it.isWritable) }, canonical)
}

internal fun SwapOrder.setupInstructions(count: Int): List<TransactionInstruction> {
    val order = this
    val vault = scope.vault
    return buildList {
        if (order.sell.mint == "SOL") {
            add(createAccount(vault, order.sell.token()))
            add(CreateBuilder.solTransfer(vault, order.source, order.amount))
            add(TransactionInstruction(Programs.TOKEN, listOf(AccountMeta(order.source, isWritable = true)),
                byteArrayOf(17)))
        }
        if (order.buy.mint == "SOL" || count > size) add(createAccount(vault, order.buy.token()))
    }
}

internal fun SwapOrder.closeInstruction(): TransactionInstruction? {
    val order = this
    val vault = scope.vault
    return if (!order.native) null else TransactionInstruction(Programs.TOKEN,
        listOf(AccountMeta(if (order.sell.mint == "SOL") order.source else order.destination, isWritable = true),
            AccountMeta(vault, isWritable = true), AccountMeta(vault, isSigner = true)), byteArrayOf(9))
}

internal fun checkedInstructions(quote: SwapQuote): List<TransactionInstruction> {
    val setup = quote.order.setupInstructions(quote.setup.size)
    val close = quote.order.closeInstruction()
    ensureTransfer(quote.setup == setup.map { it.model() } && quote.cleanup == close?.model(), NO_ROUTE)
    return setup + quote.route() + listOfNotNull(close)
}
