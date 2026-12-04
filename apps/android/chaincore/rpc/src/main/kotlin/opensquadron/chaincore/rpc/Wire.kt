package opensquadron.chaincore.rpc

import java.math.BigInteger
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.*

internal fun JsonElement.obj(): JsonObject = this as? JsonObject
    ?: throw RpcProtocolException("Expected an object")
internal fun JsonElement.array(): JsonArray = this as? JsonArray
    ?: throw RpcProtocolException("Expected an array")
internal fun JsonObject.field(key: String): JsonElement = this[key]
    ?: throw RpcProtocolException("Missing RPC field: $key")
internal fun JsonElement.text(): String = (this as? JsonPrimitive)?.takeIf { it.isString }?.content
    ?: throw RpcProtocolException("Expected a string")
internal fun JsonElement.bool(): Boolean = (this as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull
    ?: throw RpcProtocolException("Expected a boolean")
internal fun JsonElement.natural(): Long {
    val primitive = this as? JsonPrimitive ?: throw RpcProtocolException("Expected an integer")
    if (primitive.isString || !Regex("0|[1-9][0-9]*").matches(primitive.content)) {
        throw RpcProtocolException("Expected a nonnegative integer")
    }
    return primitive.content.toLongOrNull()?.takeIf { it <= 9007199254740991L }
        ?: throw RpcProtocolException("Integer exceeds safe slot range")
}
internal fun JsonElement.u64(): String {
    val value = (this as? JsonPrimitive)?.content ?: throw RpcProtocolException("Expected u64")
    if (!Regex("0|[1-9][0-9]{0,19}").matches(value) || BigInteger(value).bitLength() > 64) {
        throw RpcProtocolException("Invalid u64")
    }
    return value
}
internal fun JsonElement.address(): String = text().also { Base58.address(it) }
internal fun decodeBase64(text: String): ByteArray {
    val bytes = try { Base64.getDecoder().decode(text) } catch (_: IllegalArgumentException) {
        throw RpcProtocolException("Invalid base64")
    }
    if (Base64.getEncoder().encodeToString(bytes) != text) throw RpcProtocolException("Noncanonical base64")
    return bytes
}
internal fun sha256(bytes: ByteArray): String = MessageDigest.getInstance("SHA-256")
    .digest(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }
internal fun context(result: JsonElement, minimum: Long?): Pair<Long, JsonElement> {
    val row = result.obj()
    val slot = row.field("context").obj().field("slot").natural()
    if (minimum != null && slot < minimum) throw RpcProtocolException("Context precedes minContextSlot")
    return slot to row.field("value")
}
internal fun account(value: JsonElement, address: String, slot: Long): JsonElement {
    if (value == JsonNull) return JsonNull
    val row = value.obj()
    val data = row.field("data").array()
    if (data.size != 2 || data[1].text() != "base64") throw RpcProtocolException("Expected base64 account data")
    val dataB64 = data[0].text()
    decodeBase64(dataB64)
    return buildJsonObject {
        put("address", address)
        put("owner", row.field("owner").address())
        put("lamports", row.field("lamports").u64())
        put("executable", row.field("executable").bool())
        put("dataB64", dataB64)
        put("slot", slot)
    }
}
internal fun sameAccount(a: JsonElement, b: JsonElement): Boolean {
    if (a == JsonNull || b == JsonNull) return a == b
    return listOf("address", "owner", "lamports", "executable", "dataB64").all { a.obj()[it] == b.obj()[it] }
}
internal fun compactError(error: JsonElement): JsonElement = if (error == JsonNull) JsonNull else JsonPrimitive(error.toString())
internal fun strings(values: List<String>): JsonArray = JsonArray(values.map { JsonPrimitive(it) })
