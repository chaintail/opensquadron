package com.opensquadron.app.feature.assets

import com.opensquadron.app.feature.swap.WRAPPED_SOL
import com.opensquadron.app.ui.kit.Fmt
import java.math.BigInteger
import java.util.Base64
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.tx.create.TransferAsset

/** The zero-length ImmutableOwner extension needs no extra instructions. Others require review. */
internal fun simpleTokenLayout(data: ByteArray, program: String): Boolean =
    (data.size == 165 || (program == Programs.TOKEN_2022 && data.size == 170 &&
        data.copyOfRange(165, 170).contentEquals(byteArrayOf(2, 7, 0, 0, 0)))) &&
        data.validOption(72) && data.validOption(109) && data.validOption(129)

private fun ByteArray.validOption(offset: Int): Boolean =
    this[offset].toInt() in 0..1 && (1..3).all { this[offset + it].toInt() == 0 }

internal fun simpleTransferMint(info: AccountInfo, decimals: Int): Boolean {
    val bytes = Base64.getDecoder().decode(info.dataB64)
    if (bytes.size != 82 || !bytes.validOption(0) || !bytes.validOption(46)) return false
    return when (info.address.value) {
        PercolatorDecoder.USDC_MINT, TETHER_MINT -> decimals == 6 && info.owner.value == Programs.TOKEN
        WRAPPED_SOL -> decimals == 9 && info.owner.value == Programs.TOKEN
        else -> true
    }
}

/** Decimals do not enter this derivation. A real token is built only from verified mint bytes. */
internal fun associatedKey(mint: String, program: String, owner: Address): Address? = try {
    Address(TransferAsset.Token(mint, 0, program, false).associatedAddress(owner.value))
} catch (_: IllegalArgumentException) {
    null
}

internal enum class SourceState {
    Available, Empty, Missing, Frozen, UnsupportedMint, UnsupportedAccount, Unverified,
}

/** A portfolio amount and an associated source are different facts. Keep each row and its address.
 * Never pass this breakdown to a signer. Send independently reads the derived source again.
 */
internal data class TokenSources(
    val vault: Address,
    val program: String,
    val mint: String,
    val decimals: Int,
    val mintSupported: Boolean,
    val accounts: List<TokenAccount>,
    val associated: Address?,
    val verifiedSlot: Long,
    val absent: Boolean = false,
    val invalid: Boolean = false,
) {
    val source = accounts.singleOrNull { it.address == associated }
    val separate = accounts.filterNot { it.address == associated }
    val total = accounts.sumOf { it.raw }
    val separateRaw = separate.sumOf { it.raw }
    val frozenSeparate = separate.filter { it.frozen }.sumOf { it.raw }
    val state = when {
        invalid -> SourceState.Unverified
        !mintSupported || associated == null -> SourceState.UnsupportedMint
        source == null -> if (absent) SourceState.Missing else SourceState.Unverified
        source.frozen -> SourceState.Frozen
        !source.simple -> SourceState.UnsupportedAccount
        source.raw.signum() == 0 -> SourceState.Empty
        else -> SourceState.Available
    }

    init {
        require(total.bitLength() <= 64 && accounts.all { it.mint == mint })
        require(accounts.distinctBy { it.address }.size == accounts.size)
    }

    fun aggregate(index: Int) = Holding(index, mint, total.toString(), decimals,
        frozen = accounts.any { it.frozen }, token2022 = program == Programs.TOKEN_2022)

    /** An owner index may omit the associated account. Only a paired read at its exact PDA
     * can establish absence or include an omitted balance. Changed evidence needs a refresh. */
    fun withAssociated(info: AccountInfo?): TokenSources {
        val key = associated ?: return this
        if (info == null) return copy(absent = true, invalid = invalid || source != null)
        if (absent) return copy(invalid = true)
        return try {
            require(info.address == key && info.slot >= verifiedSlot)
            val actual = decodeToken(info, program, vault)
            require(actual.mint == mint)
            if (source == null) copy(accounts = accounts + actual, absent = false)
            else copy(invalid = invalid || actual != source)
        } catch (_: IllegalArgumentException) {
            copy(invalid = true)
        }
    }

    fun exact(raw: BigInteger) = Fmt.rawToExact(raw.toString(), decimals)
    fun reason(): String? = when (state) {
        SourceState.Available -> null
        SourceState.Missing -> "No associated account. Send can’t use separate token accounts."
        SourceState.Frozen -> "The associated account is frozen."
        SourceState.Empty -> "The associated account is empty."
        SourceState.UnsupportedMint -> if (mint == WRAPPED_SOL && program == Programs.TOKEN && decimals == 9)
            "Send can’t transfer wrapped SOL." else "Send doesn’t support this mint."
        SourceState.UnsupportedAccount -> "Send doesn’t support this account’s layout or extensions."
        SourceState.Unverified -> "Couldn’t verify the associated account. Refresh balances."
    }
}
