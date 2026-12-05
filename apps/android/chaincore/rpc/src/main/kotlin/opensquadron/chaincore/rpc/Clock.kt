package opensquadron.chaincore.rpc

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** Solana Clock sysvar account address. */
const val CLOCK_SYSVAR: String = "SysvarC1ock11111111111111111111111111111111"

/** Solana Sysvar program owner address. */
const val SYSVAR_OWNER: String = "Sysvar1111111111111111111111111111111111111"

/** Largest Clock `unix_timestamp` gap, in seconds, between the two endpoints of one clock read. */
const val MAX_CLOCK_SECONDS_GAP: Long = 150L

internal const val MIN_SAFE_INTEGER: Long = -9_007_199_254_740_991L

/** The Clock sysvar as one endpoint states it, mirroring `packages/solana/src/clock.ts`. */
data class SolanaClock(
    val slot: Long,
    val epoch: Long,
    val unixTimestamp: Long,
)

/** Evidence for a two-endpoint Clock sysvar read, mirroring `ClockRead.read` in contracts. */
data class ClockReadMeta(
    val match: Boolean,
    val endpoints: Pair<String, String>,
    val slots: Pair<Long, Long>,
)

/** Result of [SolanaRpc.readClock], mirroring `ClockRead` in `packages/contracts/src/core/rpc.ts`. */
data class ClockRead(
    val clock: SolanaClock?,
    val read: ClockReadMeta,
)

/** One endpoint's Clock account, or null when it is not the valid 40-byte Clock sysvar within safe 2^53 - 1 bounds. */
fun clockOf(info: JsonObject?): SolanaClock? {
    if (info == null) return null
    val address = (info["address"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val owner = (info["owner"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    val executable = (info["executable"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull ?: return null
    val dataB64 = (info["dataB64"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
    if (address != CLOCK_SYSVAR || owner != SYSVAR_OWNER || executable) return null
    val data = try {
        decodeBase64(dataB64)
    } catch (_: RpcProtocolException) {
        return null
    }
    if (data.size != 40) return null
    val buf = ByteBuffer.wrap(data).order(ByteOrder.LITTLE_ENDIAN)
    // `slot` (offset 0) and `epoch` (offset 16) are little-endian u64; values >= 2^63 sign-wrap negative
    // and values > 2^53 - 1 exceed MAX_SAFE_INTEGER, so 0..MAX_SAFE_INTEGER matches safe(BigUint64).
    val slot = buf.getLong(0).takeIf { it in 0L..MAX_SAFE_INTEGER } ?: return null
    val epoch = buf.getLong(16).takeIf { it in 0L..MAX_SAFE_INTEGER } ?: return null
    // `unix_timestamp` (offset 32) is little-endian i64 bounded to [-(2^53 - 1), 2^53 - 1].
    val unixTimestamp = buf.getLong(32).takeIf { it in MIN_SAFE_INTEGER..MAX_SAFE_INTEGER } ?: return null
    return SolanaClock(slot = slot, epoch = epoch, unixTimestamp = unixTimestamp)
}

/**
 * The rule that replaces byte equality for the Clock sysvar, mirroring `packages/solana/src/clock.ts`:
 * both legs return the 40-byte Clock owned by the Sysvar program, their clock slots are at most
 * [MAX_SLOT_GAP] apart and their timestamps at most [MAX_CLOCK_SECONDS_GAP] apart. The result is
 * the clock with the earlier timestamp (tie-breaking on earlier slot), so a "time has passed"
 * decision taken on it holds on both endpoints.
 */
fun clockAgreement(a: JsonObject?, b: JsonObject?): SolanaClock? {
    val first = clockOf(a) ?: return null
    val second = clockOf(b) ?: return null
    if (abs(first.slot - second.slot) > MAX_SLOT_GAP) return null
    if (abs(first.unixTimestamp - second.unixTimestamp) > MAX_CLOCK_SECONDS_GAP) return null
    if (first.unixTimestamp != second.unixTimestamp) {
        return if (first.unixTimestamp < second.unixTimestamp) first else second
    }
    return if (first.slot <= second.slot) first else second
}
