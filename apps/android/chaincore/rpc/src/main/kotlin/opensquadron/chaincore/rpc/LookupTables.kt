package opensquadron.chaincore.rpc

import java.math.BigInteger
import kotlinx.serialization.json.*

object LookupTables {
    const val PROGRAM_ID = "AddressLookupTab1e1111111111111111111111111"

    /** AccountInfo JSON from a successful readVerified, including this table in the verified batch. */
    fun decode(info: JsonObject): JsonObject {
        if (info.field("owner").text() != PROGRAM_ID || info.field("executable").bool()) {
            throw RpcProtocolException("Invalid lookup table owner")
        }
        val data = decodeBase64(info.field("dataB64").text())
        if (data.size < 56 || (data.size - 56) % 32 != 0 || (data.size - 56) / 32 > 256 ||
            !data.copyOfRange(0, 4).contentEquals(byteArrayOf(1, 0, 0, 0))) {
            throw RpcProtocolException("Invalid lookup table layout")
        }
        val authorityTag = data[21].toInt() and 255
        if (authorityTag !in 0..1) throw RpcProtocolException("Invalid lookup table authority option")
        val count = (data.size - 56) / 32
        val startIndex = data[20].toInt() and 255
        if (startIndex > count) throw RpcProtocolException("Invalid lookup table start index")
        fun u64(offset: Int) = BigInteger(1, data.copyOfRange(offset, offset + 8).reversedArray())
        val extended = u64(12)
        if (extended > BigInteger.valueOf(9007199254740991L)) throw RpcProtocolException("Lookup table slot exceeds safe range")
        return buildJsonObject {
            put("address", info.field("address").address())
            put("authority", if (authorityTag == 0) JsonNull else JsonPrimitive(Base58.encode(data.copyOfRange(22, 54))))
            put("deactivationSlot", u64(4).toString())
            put("lastExtendedSlot", extended.toLong())
            put("lastExtendedSlotStartIndex", startIndex)
            put("addresses", strings((0 until count).map { i -> Base58.encode(data.copyOfRange(56 + 32 * i, 88 + 32 * i)) }))
        }
    }
}
