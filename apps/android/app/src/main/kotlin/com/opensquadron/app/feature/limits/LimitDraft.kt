package com.opensquadron.app.feature.limits

import com.opensquadron.app.feature.members.ChangeRequest
import com.opensquadron.app.feature.members.GovernanceSnapshot
import com.opensquadron.app.feature.members.HUMAN_ONLY
import com.opensquadron.app.feature.members.LimitPrecision
import com.opensquadron.app.feature.members.NATIVE
import com.opensquadron.app.feature.members.USD_COIN
import com.opensquadron.app.feature.members.mintPrecision
import com.opensquadron.app.feature.members.parseSigner
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.ensureTransfer
import com.opensquadron.app.feature.send.parseRecipient
import java.math.BigInteger
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.VerificationMismatchException

internal enum class AssetChoice(val title: String) { SOL("SOL"), USDC("USDC"), MINT("Other") }

internal fun limitUnits(value: String, decimals: Int): String {
    ensureTransfer(decimals in 0..255 && value.length <= 276 &&
        value.matches(Regex("(0|[1-9][0-9]{0,19})([.][0-9]+)?")), "Enter a decimal amount without commas or symbols.")
    val fraction = value.substringAfter('.', "")
    ensureTransfer(fraction.length <= decimals, "Use at most $decimals decimal places.")
    val raw = BigInteger(value.substringBefore('.') + fraction.padEnd(decimals, '0'))
    ensureTransfer(raw.signum() > 0, "Enter a cap above zero.")
    ensureTransfer(raw.bitLength() <= 64, "This cap is above the on-chain maximum.")
    return raw.toString()
}

internal fun vaultNumber(input: String): Int? = input.toIntOrNull()?.takeIf { it.toString() == input && it in 0..255 }

internal data class LimitWindow(val start: Instant, val end: Instant) {
    fun interval(zone: ZoneId = ZoneId.systemDefault(), locale: Locale = Locale.getDefault()): String {
        val local = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
            .withLocale(locale).withZone(zone)
        return "${local.format(start)} – ${local.format(end)}"
    }
}

/** Compute only the recorded window. The on-chain balance changes on use, never on a local timer. */
internal fun recordedWindow(seconds: String, period: Int): LimitWindow? {
    val value = seconds.toLongOrNull()?.takeIf { it in 1..253_402_300_799L } ?: return null
    val duration = when (period) {
        1 -> 86_400L
        2 -> 604_800L
        3 -> 2_592_000L
        else -> return null
    }
    if (value + duration > 253_402_300_799L) return null
    val start = Instant.ofEpochSecond(value)
    return LimitWindow(start, start.plusSeconds(duration))
}

internal data class LimitDraft(
    val vault: String = "0",
    val asset: AssetChoice = AssetChoice.SOL,
    val customMint: String = "",
    val amount: String = "",
    val period: Int = 0,
    val spenders: List<String> = emptyList(),
    val human: Boolean = false,
    val recipients: String = "",
    val unrestricted: Boolean = false,
) {
    val mint get() = when (asset) {
        AssetChoice.SOL -> NATIVE
        AssetChoice.USDC -> USD_COIN
        AssetChoice.MINT -> parseRecipient(customMint)?.value
    }

    fun request(precision: LimitPrecision?, seed: () -> String = { newLimitSeed() }): ChangeRequest {
        val index = vaultNumber(vault) ?: throw SendStop("Choose a vault from 0 to 255.")
        val key = mint ?: throw SendStop("Enter a token mint address.")
        val verified = precision?.takeIf { it.mint == key } ?: throw SendStop("Verify the token before setting its cap.")
        val raw = limitUnits(amount, verified.decimals)
        ensureTransfer(period in 0..3, "Choose a spending window.")
        ensureTransfer(spenders.isNotEmpty() && spenders.distinct() == spenders &&
            spenders.all { parseSigner(it)?.value == it }, "Choose members with signing wallets.")
        ensureTransfer(human, HUMAN_ONLY)
        ensureTransfer(recipients.length <= 2048, "Use a smaller recipient list so the proposal fits.")
        val keys = recipients.lines().map { it.trim() }.filter { it.isNotEmpty() }
        if (unrestricted) ensureTransfer(keys.isEmpty(), "Clear the recipient list to allow all recipients.")
        else ensureTransfer(keys.isNotEmpty(), "Enter at least one recipient address.")
        keys.forEachIndexed { i, address ->
            ensureTransfer(parseRecipient(address)?.value == address && address != key, "Check recipient ${i + 1}.")
        }
        ensureTransfer(keys.distinct() == keys, "Each recipient must appear only once.")
        return ChangeRequest(
            StoredConfigAction.AddSpendingLimit(seed(), index, key, raw, period, spenders.toList(), keys),
            precision = verified, confirmedHuman = human,
        )
    }
}

// The program uses a fresh public seed to derive the limit account. It is never a signer.
private fun newLimitSeed() = Base58.encode(ByteArray(32).also { SecureRandom().nextBytes(it) })

/** Precision is optional for existing limits. The exact stored raw units are always retained. */
internal suspend fun TransferRpc.existingPrecisions(snapshot: GovernanceSnapshot): Map<String, LimitPrecision> {
    val result = mutableMapOf(NATIVE to LimitPrecision.Sol)
    val mints = snapshot.limits?.entries.orEmpty().map { it.data.mint }.distinct().filterNot { it == NATIVE }
    for (batch in mints.chunked(100)) {
        val read = try {
            verified(batch, snapshot.slot)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (mismatch: VerificationMismatchException) {
            throw mismatch
        } catch (failure: SendStop) {
            throw failure
        } catch (_: Exception) {
            continue
        }
        for (mint in batch) {
            val verified = runCatching { mintPrecision(mint, read[mint]) }.getOrNull()
            if (verified != null) result[mint] = verified
        }
    }
    return result
}
