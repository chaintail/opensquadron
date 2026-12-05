package opensquadron.chaincore.rpc

import kotlin.math.abs
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

/** Maximum permitted slot or block-height gap between two independent RPC endpoints. */
const val MAX_SLOT_GAP: Long = 150L

/** Tolerance for non-atomic `getSlot` + `getBlockHeight` reads or unconfirmed `processed` tips. */
const val NON_ATOMIC_SLOT_JITTER: Long = 4L

/** Standard reason string returned whenever blockhash expiry cannot be plausibly decided. */
const val UNKNOWN_EXPIRY_REASON: String = "unknown, ask again"

internal const val MAX_SAFE_INTEGER: Long = 9_007_199_254_740_991L

/** Parsed fields of a Solana `getEpochInfo` JSON-RPC response. */
data class EpochInfo(
    val absoluteSlot: Long,
    val blockHeight: Long,
    val epoch: Long,
    val slotIndex: Long,
    val slotsInEpoch: Long,
)

/** How a single endpoint's `(blockHeight, slot)` observation was fetched. */
enum class HeightReadingSource {
    EpochInfo,
    BlockHeight,
}

/** One endpoint's `(blockHeight, slot)` reading used to corroborate blockhash expiry. */
data class EndpointHeightReading(
    val endpoint: String,
    val blockHeight: Long,
    val slot: Long,
    val source: HeightReadingSource,
    val epoch: Long? = null,
    val slotIndex: Long? = null,
    val slotsInEpoch: Long? = null,
)

/** Result of plausibility validation for one endpoint's height reading. */
sealed interface PlausibilityCheck {
    data object Ok : PlausibilityCheck
    data class Rejected(val detail: String) : PlausibilityCheck
}

/** Result of checking whether two independent endpoints plausibly agree on current block height. */
sealed interface AgreedHeightsDecision {
    data class Agreed(
        val first: EndpointHeightReading,
        val second: EndpointHeightReading,
        val minHeight: Long,
        val maxHeight: Long,
        val endpoints: Pair<String, String>,
    ) : AgreedHeightsDecision

    data class Unknown(
        val reason: String = UNKNOWN_EXPIRY_REASON,
        val detail: String,
        val endpoints: List<String>,
    ) : AgreedHeightsDecision
}

/**
 * Two-endpoint blockhash expiry decision mirroring `packages/solana/src/expiry.ts`.
 *
 * Reports [Expired] only when two independent endpoints return plausible block heights strictly
 * below their slots, moving consistently with slot progression, agreeing within [MAX_SLOT_GAP],
 * and both strictly above `lastValidBlockHeight`. Any disagreement or implausible value yields
 * [Unknown] (`"unknown, ask again"`), never [Expired].
 */
sealed interface BlockhashExpiryDecision {
    data class Expired(
        val blockHeight: Long,
        val heights: Pair<Long, Long>,
        val slots: Pair<Long, Long>,
        val endpoints: Pair<String, String>,
    ) : BlockhashExpiryDecision

    data class Valid(
        val blockHeight: Long,
        val heights: Pair<Long, Long>,
        val slots: Pair<Long, Long>,
        val endpoints: Pair<String, String>,
    ) : BlockhashExpiryDecision

    data class Unknown(
        val reason: String = UNKNOWN_EXPIRY_REASON,
        val detail: String,
        val endpoints: List<String>,
    ) : BlockhashExpiryDecision
}

/** Parses and cross-checks `getEpochInfo` wire fields using exact integer arithmetic only. */
fun parseEpochInfo(value: JsonElement): EpochInfo {
    val row = value.obj()
    val absoluteSlot = row.field("absoluteSlot").natural()
    val blockHeight = row.field("blockHeight").natural()
    val epoch = row.field("epoch").natural()
    val slotIndex = row.field("slotIndex").natural()
    val slotsInEpoch = row.field("slotsInEpoch").natural()
    val txCount = row["transactionCount"]
    if (txCount != null && txCount != JsonNull) {
        txCount.u64()
    }
    if (slotsInEpoch < 1L || slotIndex >= slotsInEpoch || absoluteSlot < slotIndex) {
        throw RpcProtocolException("Inconsistent epoch info fields")
    }
    return EpochInfo(
        absoluteSlot = absoluteSlot,
        blockHeight = blockHeight,
        epoch = epoch,
        slotIndex = slotIndex,
        slotsInEpoch = slotsInEpoch,
    )
}

/**
 * Checks whether a single endpoint's `(blockHeight, slot)` observation is internally plausible
 * and progresses consistently with any prior agreed observation from the same endpoint.
 */
fun isPlausibleHeightReading(
    reading: EndpointHeightReading,
    previous: EndpointHeightReading? = null,
    maxGap: Long = MAX_SLOT_GAP,
    commitment: String = "confirmed",
): PlausibilityCheck {
    if (reading.blockHeight !in 0L..MAX_SAFE_INTEGER) {
        return PlausibilityCheck.Rejected("Invalid block height")
    }
    if (reading.slot !in 0L..MAX_SAFE_INTEGER) {
        return PlausibilityCheck.Rejected("Invalid slot")
    }
    // On Solana, block height counts non-skipped blocks and must sit strictly below the slot.
    if (reading.blockHeight >= reading.slot) {
        return PlausibilityCheck.Rejected("Block height must be below slot")
    }
    if (reading.slotsInEpoch != null || reading.slotIndex != null) {
        val slotsInEpoch = reading.slotsInEpoch
        val slotIndex = reading.slotIndex
        if (slotsInEpoch == null || slotIndex == null ||
            slotsInEpoch !in 1L..MAX_SAFE_INTEGER ||
            slotIndex !in 0L until slotsInEpoch ||
            reading.slot < slotIndex
        ) {
            return PlausibilityCheck.Rejected("Inconsistent epoch info fields")
        }
    }
    if (previous != null) {
        val atomic = reading.source == HeightReadingSource.EpochInfo &&
            previous.source == HeightReadingSource.EpochInfo &&
            commitment != "processed"
        val jitter = if (atomic) 0L else NON_ATOMIC_SLOT_JITTER
        val deltaSlot = reading.slot - previous.slot
        val deltaHeight = reading.blockHeight - previous.blockHeight
        if (deltaSlot < -jitter) {
            return PlausibilityCheck.Rejected("Slot regressed between polls")
        }
        if (deltaHeight < -jitter) {
            return PlausibilityCheck.Rejected("Block height regressed between polls")
        }
        if (deltaHeight > maxOf(0L, deltaSlot) + jitter) {
            return PlausibilityCheck.Rejected("Block height advanced faster than slot")
        }
        if (deltaSlot > maxGap && deltaHeight <= 0L) {
            return PlausibilityCheck.Rejected("Block height stalled while slot advanced")
        }
    }
    return PlausibilityCheck.Ok
}

/**
 * Evaluates whether two independent endpoints' `(blockHeight, slot)` readings are individually
 * plausible, mutually consistent, and within [maxGap] of one another.
 */
fun evaluateAgreedHeights(
    first: EndpointHeightReading?,
    second: EndpointHeightReading?,
    previousFirst: EndpointHeightReading? = null,
    previousSecond: EndpointHeightReading? = null,
    maxGap: Long = MAX_SLOT_GAP,
    commitment: String = "confirmed",
): AgreedHeightsDecision {
    require(maxGap in 0L..MAX_SAFE_INTEGER) { "Invalid maxGap" }
    val present = listOfNotNull(first?.endpoint, second?.endpoint)
    if (first == null || second == null || first.endpoint == second.endpoint) {
        return AgreedHeightsDecision.Unknown(
            detail = "Requires block height from two independent endpoints",
            endpoints = present,
        )
    }
    val endpoints = listOf(first.endpoint, second.endpoint)
    val independent = try {
        val firstDomain = SolanaRpc.providerDomain(SolanaRpc.endpointUri(first.endpoint))
        val secondDomain = SolanaRpc.providerDomain(SolanaRpc.endpointUri(second.endpoint))
        firstDomain != secondDomain
    } catch (_: IllegalArgumentException) {
        false
    }
    if (!independent) {
        return AgreedHeightsDecision.Unknown(
            detail = "Requires block height from two independent endpoints",
            endpoints = endpoints,
        )
    }

    val firstCheck = isPlausibleHeightReading(first, previousFirst, maxGap, commitment)
    if (firstCheck is PlausibilityCheck.Rejected) {
        return AgreedHeightsDecision.Unknown(detail = firstCheck.detail, endpoints = endpoints)
    }
    val secondCheck = isPlausibleHeightReading(second, previousSecond, maxGap, commitment)
    if (secondCheck is PlausibilityCheck.Rejected) {
        return AgreedHeightsDecision.Unknown(detail = secondCheck.detail, endpoints = endpoints)
    }

    if (abs(first.slot - second.slot) > maxGap) {
        return AgreedHeightsDecision.Unknown(detail = "Endpoint slot gap exceeds limit", endpoints = endpoints)
    }
    if (abs(first.blockHeight - second.blockHeight) > maxGap) {
        return AgreedHeightsDecision.Unknown(detail = "Endpoint block height gap exceeds limit", endpoints = endpoints)
    }

    val (earlier, later) = if (first.slot <= second.slot) first to second else second to first
    val deltaSlot = later.slot - earlier.slot
    val deltaHeight = later.blockHeight - earlier.blockHeight
    val atomic = first.source == HeightReadingSource.EpochInfo &&
        second.source == HeightReadingSource.EpochInfo &&
        commitment != "processed"
    val jitter = if (atomic) 0L else NON_ATOMIC_SLOT_JITTER
    if (deltaHeight < -jitter || deltaHeight > deltaSlot + jitter) {
        return AgreedHeightsDecision.Unknown(
            detail = "Endpoint block heights are inconsistent with slot progression",
            endpoints = endpoints,
        )
    }

    return AgreedHeightsDecision.Agreed(
        first = first,
        second = second,
        minHeight = minOf(first.blockHeight, second.blockHeight),
        maxHeight = maxOf(first.blockHeight, second.blockHeight),
        endpoints = first.endpoint to second.endpoint,
    )
}

/**
 * Evaluates blockhash expiry from two independent endpoints' `(blockHeight, slot)` readings.
 * Rejects implausible readings (such as an endpoint returning the slot for `getBlockHeight`)
 * and reports `"unknown, ask again"` whenever the two endpoints cannot plausibly agree.
 */
fun evaluateBlockhashExpiry(
    lastValidBlockHeight: Long,
    first: EndpointHeightReading?,
    second: EndpointHeightReading?,
    previousFirst: EndpointHeightReading? = null,
    previousSecond: EndpointHeightReading? = null,
    maxGap: Long = MAX_SLOT_GAP,
    commitment: String = "confirmed",
): BlockhashExpiryDecision {
    require(lastValidBlockHeight in 0L..MAX_SAFE_INTEGER) { "Invalid lastValidBlockHeight" }
    val agreed = when (
        val heights = evaluateAgreedHeights(
            first = first,
            second = second,
            previousFirst = previousFirst,
            previousSecond = previousSecond,
            maxGap = maxGap,
            commitment = commitment,
        )
    ) {
        is AgreedHeightsDecision.Agreed -> heights
        is AgreedHeightsDecision.Unknown -> return BlockhashExpiryDecision.Unknown(
            reason = heights.reason,
            detail = heights.detail,
            endpoints = heights.endpoints,
        )
    }

    val heights = agreed.first.blockHeight to agreed.second.blockHeight
    val slots = agreed.first.slot to agreed.second.slot
    return when {
        agreed.minHeight > lastValidBlockHeight -> BlockhashExpiryDecision.Expired(
            blockHeight = agreed.minHeight,
            heights = heights,
            slots = slots,
            endpoints = agreed.endpoints,
        )
        agreed.maxHeight <= lastValidBlockHeight -> BlockhashExpiryDecision.Valid(
            blockHeight = agreed.maxHeight,
            heights = heights,
            slots = slots,
            endpoints = agreed.endpoints,
        )
        else -> BlockhashExpiryDecision.Unknown(
            detail = "Endpoints straddle blockhash expiry boundary",
            endpoints = listOf(agreed.endpoints.first, agreed.endpoints.second),
        )
    }
}
