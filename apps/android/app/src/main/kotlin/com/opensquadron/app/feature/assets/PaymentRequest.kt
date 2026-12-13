package com.opensquadron.app.feature.assets

import com.opensquadron.app.ui.kit.Fmt
import com.opensquadron.app.wallet.SOLANA_MAINNET
import opensquadron.chaincore.decode.percolator.PercolatorDecoder
import opensquadron.chaincore.model.Address

internal const val TETHER_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"

/** The local pins used by Receive and Send. Requester text never supplies a symbol or precision. */
internal enum class PaymentAsset(val mint: String, val decimals: Int) {
    SOL("SOL", 9),
    USDC(PercolatorDecoder.USDC_MINT, 6),
    USDT(TETHER_MINT, 6),
}

internal class PaymentAmount private constructor(val exact: String, val raw: String) {
    companion object {
        private val decimal = Regex("""(?:0|[1-9][0-9]{0,19})(?:\.[0-9]{1,9})?""")

        fun parse(text: String, asset: PaymentAsset): PaymentAmount? {
            if (text.length !in 1..30 || !decimal.matches(text)) return null
            val places = asset.decimals
            val fraction = text.substringAfter('.', "")
            if (fraction.length > places) return null
            val units = (text.substringBefore('.') + fraction.padEnd(places, '0')).toBigInteger()
            if (units.signum() <= 0 || units.bitLength() > 64) return null
            val raw = units.toString()
            return PaymentAmount(Fmt.rawToExact(raw, places), raw)
        }
    }
}

/** A static transfer URL has no network field. Only derive one for the verified mainnet vault. */
internal class VaultRequest private constructor(
    val vault: Address, val asset: PaymentAsset, val amount: PaymentAmount, val uri: String,
) {
    companion object {
        fun make(
            multisig: Address, index: Int, asset: PaymentAsset, text: String, network: String,
        ): VaultRequest? {
            if (network != SOLANA_MAINNET || index !in 0..255) return null
            val amount = PaymentAmount.parse(text, asset) ?: return null
            val vault = vaultAddress(multisig, index)
            val token = if (asset == PaymentAsset.SOL) "" else "&spl-token=${asset.mint}"
            val uri = "solana:${vault.value}?amount=${amount.exact}$token"
            if (uri.length > 213 || vault.value == asset.mint) return null
            return VaultRequest(vault, asset, amount, uri)
        }
    }
}
