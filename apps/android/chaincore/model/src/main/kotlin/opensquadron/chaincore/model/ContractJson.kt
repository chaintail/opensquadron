package opensquadron.chaincore.model

import java.net.URI
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

/** Validates the committed wire schema before decoding. Never fetches chain data. */
object ContractJson {
    val codec: Json = Json {
        ignoreUnknownKeys = false
        isLenient = false
        coerceInputValues = false
        encodeDefaults = false
    }

    inline fun <reified T> decode(shape: String, text: String): T {
        val element = codec.parseToJsonElement(text)
        validate(shape, element)
        return codec.decodeFromJsonElement(element)
    }

    inline fun <reified T> encodeToElement(value: T): JsonElement = codec.encodeToJsonElement(value)

    fun validate(shape: String, value: JsonElement) {
        val many = shape.endsWith("[]")
        val name = if (many) shape.dropLast(2) else shape
        val schema = requireNotNull(definitions[name]) { "Unknown core schema: $shape" }.jsonObject
        if (many) {
            require(value is JsonArray) { "$shape must be an array" }
            value.forEachIndexed { index, item -> checkSchema(schema, item, "$name[$index]") }
        } else {
            checkSchema(schema, value, name)
        }
    }

    private val definitions: JsonObject by lazy {
        val stream = requireNotNull(ContractJson::class.java.getResourceAsStream("/opensquadron/chaincore/model/core.schema.json")) {
            "Generated core schema resource is missing"
        }
        stream.bufferedReader(Charsets.UTF_8).use { codec.parseToJsonElement(it.readText()).jsonObject.getValue("\$defs").jsonObject }
    }

    private fun checkSchema(schema: JsonObject, value: JsonElement, path: String) {
        (schema["type"] as? JsonArray)?.let { types ->
            require(types.any { type ->
                try { checkSchema(JsonObject(schema + ("type" to type)), value, path); true }
                catch (_: IllegalArgumentException) { false }
            }) { "$path has an invalid type" }
            return
        }
        schema["\$ref"]?.let {
            val reference = it.jsonPrimitive.content
            require(reference.startsWith("#/\$defs/")) { "Unsupported core reference: $reference" }
            checkSchema(definitions.getValue(reference.removePrefix("#/\$defs/")).jsonObject, value, path)
            return
        }
        for (key in listOf("oneOf", "anyOf")) {
            val options = schema[key] as? JsonArray ?: continue
            val matches = options.count {
                try { checkSchema(it.jsonObject, value, path); true }
                catch (_: IllegalArgumentException) { false }
            }
            require(if (key == "oneOf") matches == 1 else matches > 0) { "$path does not match $key" }
            return
        }
        schema["const"]?.let { require(value == it) { "$path has an invalid constant" } }
        (schema["enum"] as? JsonArray)?.let { require(value in it) { "$path has an unknown enum value" } }
        when (schema["type"]?.jsonPrimitive?.content) {
            "null" -> require(value == JsonNull) { "$path must be null" }
            "string" -> {
                require(value is JsonPrimitive && value.isString) { "$path must be a string" }
                val text = value.content
                schema["pattern"]?.let { require(Regex(it.jsonPrimitive.content).containsMatchIn(text)) { "$path has an invalid string" } }
                schema["minLength"]?.let { require(text.codePointCount(0, text.length).toLong() >= it.jsonPrimitive.longOrNull!!) { "$path is too short" } }
                if (schema["format"]?.jsonPrimitive?.content == "uri") {
                    require(URI.create(text).isAbsolute) { "$path must be an absolute URI" }
                }
            }
            "integer" -> {
                require(value is JsonPrimitive && !value.isString) { "$path must be an integer" }
                val number = requireNotNull(value.longOrNull) { "$path must be a Long integer" }
                schema["minimum"]?.let { require(number >= it.jsonPrimitive.longOrNull!!) { "$path is below minimum" } }
                schema["maximum"]?.let { require(number <= it.jsonPrimitive.longOrNull!!) { "$path exceeds maximum" } }
            }
            "boolean" -> require(value is JsonPrimitive && !value.isString && value.booleanOrNull != null) { "$path must be a boolean" }
            "array" -> {
                require(value is JsonArray) { "$path must be an array" }
                schema["minItems"]?.let { require(value.size.toLong() >= it.jsonPrimitive.longOrNull!!) { "$path has too few items" } }
                schema["maxItems"]?.let { require(value.size.toLong() <= it.jsonPrimitive.longOrNull!!) { "$path has too many items" } }
                val prefix = schema["prefixItems"] as? JsonArray
                value.forEachIndexed { i, item ->
                    val itemSchema = prefix?.getOrNull(i) ?: schema["items"]
                    require(itemSchema != JsonPrimitive(false)) { "$path has extra tuple items" }
                    if (itemSchema is JsonObject) checkSchema(itemSchema, item, "$path[$i]")
                }
            }
            "object" -> {
                require(value is JsonObject) { "$path must be an object" }
                val fields = schema["properties"] as? JsonObject ?: JsonObject(emptyMap())
                (schema["required"] as? JsonArray)?.forEach {
                    require(it.jsonPrimitive.content in value) { "$path is missing ${it.jsonPrimitive.content}" }
                }
                value.forEach { (key, item) ->
                    (schema["propertyNames"] as? JsonObject)?.let { checkSchema(it, JsonPrimitive(key), "$path key") }
                    val fieldSchema = fields[key] ?: schema["additionalProperties"]
                    require(fieldSchema != JsonPrimitive(false)) { "$path has an unknown field: $key" }
                    if (fieldSchema is JsonObject) checkSchema(fieldSchema, item, "$path.$key")
                }
            }
        }
    }
}
