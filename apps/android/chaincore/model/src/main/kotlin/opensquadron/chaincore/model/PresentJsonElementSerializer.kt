package opensquadron.chaincore.model

import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.nullable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

/**
 * Kotlin null means absent; JsonNull means a present JSON null in an open payload. The descriptor
 * is nullable so the decoder hands a present `null` to this serializer instead of short-circuiting
 * it to Kotlin null; absent fields keep their null default and are not encoded.
 */
object PresentJsonElementSerializer : KSerializer<JsonElement?> {
    override val descriptor: SerialDescriptor = JsonElement.serializer().nullable.descriptor

    override fun deserialize(decoder: Decoder): JsonElement =
        decoder.decodeSerializableValue(JsonElement.serializer())

    override fun serialize(encoder: Encoder, value: JsonElement?) {
        encoder.encodeSerializableValue(JsonElement.serializer(), value ?: JsonNull)
    }
}
