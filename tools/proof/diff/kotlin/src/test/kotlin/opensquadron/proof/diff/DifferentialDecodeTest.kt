package opensquadron.proof.diff

import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.Description
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.decode.core.createDecoderRegistry
import opensquadron.chaincore.decode.percolator.registerPercolator
import opensquadron.chaincore.decode.phoenix.PhoenixDecoder
import opensquadron.chaincore.decode.phoenix.decodeAllWithPhoenix
import opensquadron.chaincore.decode.phoenix.registerPhoenix
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.wire.AddressLookupTable
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * QA-02 Kotlin differential decode suite.
 *
 * Reads the committed decode-core (95), decode-jupiter (12), squads/message.json (5 x 2 encodings)
 * and tools/proof/diff/corpus/generated-500.json (500) cases, decodes every case through the real
 * chaincore decoder registry, stored-message decompiler and shared wording renderer, canonicalizes
 * the output identically to tools/proof/diff/canonical.ts, writes the canonical JSON and hash
 * manifest under apps/android/chaincore/build/reports/diff/, prints one QA02-KOTLIN-DIFF digest
 * line for the Android gate log, and asserts zero differences against tools/proof/diff/corpus/ts-hashes.json.
 */
class DifferentialDecodeTest {
    private val registry = createDecoderRegistry().registerPercolator().registerPhoenix()
    private val renderer = WordingRenderer()
    private val loader = VectorLoader()
    private val root: Path = VectorLoader.repositoryRoot()

    private val coreFiles = listOf(
        "system.json",
        "token.json",
        "token-2022.json",
        "ata.json",
        "compute-budget.json",
        "memo.json",
    )

    private fun escapeString(value: String): String = buildString(value.length + 2) {
        append('"')
        for (ch in value) {
            when (val code = ch.code) {
                0x22 -> append("\\\"")
                0x5c -> append("\\\\")
                0x08 -> append("\\b")
                0x0c -> append("\\f")
                0x0a -> append("\\n")
                0x0d -> append("\\r")
                0x09 -> append("\\t")
                in 0x00..0x1f -> append("\\u").append(code.toString(16).padStart(4, '0'))
                else -> append(ch)
            }
        }
        append('"')
    }

    private fun canonicalJson(element: JsonElement): String = when (element) {
        is JsonNull -> "null"
        is JsonPrimitive -> if (element.isString) escapeString(element.content) else element.content
        is JsonArray -> element.joinToString(prefix = "[", separator = ",", postfix = "]") { canonicalJson(it) }
        is JsonObject -> element.entries
            .sortedBy { it.key }
            .joinToString(prefix = "{", separator = ",", postfix = "}") { (k, v) ->
                "${escapeString(k)}:${canonicalJson(v)}"
            }
    }

    private fun sha256Hex(text: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 255) }

    private fun hexBytes(hex: String): ByteArray {
        require(hex.length % 2 == 0) { "Hex string must have even length" }
        return ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    private fun parseContext(obj: JsonObject?): DecodeContext {
        if (obj == null) return DecodeContext()
        fun mapAssets(key: String): Map<String, AssetRef> =
            obj[key]?.jsonObject?.mapValues { (_, v) ->
                ContractJson.codec.decodeFromJsonElement(AssetRef.serializer(), v)
            } ?: emptyMap()
        val vault = obj["vault"]?.jsonPrimitive?.content
        val owners = obj["portfolioOwners"]?.jsonObject?.entries?.associate { (k, v) -> k to v.jsonPrimitive.content }
            ?: emptyMap()
        val squadronKeys = obj["squadronKeys"]?.jsonArray?.map { it.jsonPrimitive.content }?.toSet() ?: emptySet()
        val requireVerified = obj["requireVerifiedOwners"]?.jsonPrimitive?.boolean ?: false
        return DecodeContext(
            assets = mapAssets("assets"),
            tokenAccounts = mapAssets("tokenAccounts"),
            vault = vault,
            percolatorPortfolioOwners = owners,
            requireVerifiedPortfolioOwners = requireVerified,
            squadronKeys = squadronKeys,
        )
    }

    private fun parseTables(array: JsonArray): List<AddressLookupTable> = array.map { item ->
        val obj = item.jsonObject
        AddressLookupTable(
            obj.getValue("key").jsonPrimitive.content,
            obj.getValue("addresses").jsonArray.map { it.jsonPrimitive.content },
        )
    }

    private fun encodeDescription(description: Description): JsonObject = buildJsonObject {
        put("key", description.key)
        put("title", description.title)
        put("lines", JsonArray(description.lines.map(::JsonPrimitive)))
    }

    private fun buildRecord(
        id: String,
        section: String,
        resolved: List<Ix>?,
        actions: List<opensquadron.chaincore.model.DecodedAction>,
        flags: List<opensquadron.chaincore.model.RiskFlag>,
    ): JsonObject {
        val actionsEl = ContractJson.encodeToElement(actions)
        ContractJson.validate("DecodedAction[]", actionsEl)
        val flagsEl = ContractJson.encodeToElement(flags)
        flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
        val descriptionsEl = JsonArray(actions.map { encodeDescription(renderer.describe(it)) })
        return buildJsonObject {
            put("id", id)
            put("section", section)
            if (resolved != null) {
                put("resolvedInstructions", ContractJson.encodeToElement(resolved))
            }
            put("actions", actionsEl)
            put("flags", flagsEl)
            put("descriptions", descriptionsEl)
        }
    }

    @Test
    fun `Kotlin matches TypeScript canonical JSON hashes on all decode vectors and 500 generated messages`() {
        val allRecords = mutableListOf<JsonObject>()
        val coreRecords = mutableListOf<JsonObject>()
        val jupiterRecords = mutableListOf<JsonObject>()
        val percolatorRecords = mutableListOf<JsonObject>()
        val phoenixRecords = mutableListOf<JsonObject>()
        val squadsRecords = mutableListOf<JsonObject>()
        val generatedRecords = mutableListOf<JsonObject>()

        // 1. Committed F-05 decode-core vectors (95 cases)
        for (fileName in coreFiles) {
            for (item in loader.cases("decode-core/$fileName")) {
                val c = item.jsonObject
                val name = c.getValue("name").jsonPrimitive.content
                val input = c.getValue("input").jsonObject
                val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), input.getValue("instruction"))
                val ctx = parseContext(input["context"]?.jsonObject)
                val decoded = registry.decode(ix, ctx)
                val record = buildRecord("decode-core/$fileName/$name", "decodeCore", null, decoded.actions, decoded.flags)
                coreRecords.add(record)
                allRecords.add(record)
            }
        }

        // 2. Committed F-10 decode-jupiter vectors (12 cases)
        for (item in loader.cases("decode-jupiter/ix.json")) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), c.getValue("input"))
            val decoded = registry.decode(ix, DecodeContext())
            val record = buildRecord("decode-jupiter/ix.json/$name", "decodeJupiter", null, decoded.actions, decoded.flags)
            jupiterRecords.add(record)
            allRecords.add(record)
        }

        // 2a. Committed F-12 / DEC-MIRROR decode-percolator vectors (33 ix + 15 ven04 + 4 ven04 messages = 52 cases)
        for (item in loader.cases("decode-percolator/ix.json")) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), c.getValue("input"))
            val ctx = parseContext(c["context"]?.jsonObject)
            val decoded = registry.decode(ix, ctx)
            val record = buildRecord("decode-percolator/ix.json/$name", "decodePercolator", null, decoded.actions, decoded.flags)
            percolatorRecords.add(record)
            allRecords.add(record)
        }
        val ven04Doc = loader.load("decode-percolator/ven04.json")
        for (item in ven04Doc.getValue("cases").jsonArray) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), c.getValue("input"))
            val ctx = parseContext(c["context"]?.jsonObject)
            val decoded = registry.decode(ix, ctx)
            val record = buildRecord("decode-percolator/ven04.json/$name", "decodePercolator", null, decoded.actions, decoded.flags)
            percolatorRecords.add(record)
            allRecords.add(record)
        }
        for (item in ven04Doc.getValue("storedMessages").jsonArray) {
            val msg = item.jsonObject
            val name = msg.getValue("name").jsonPrimitive.content
            val encoding = if (msg.getValue("encoding").jsonPrimitive.content == "compact") {
                StoredMessages.Encoding.COMPACT
            } else {
                StoredMessages.Encoding.BORSH
            }
            val wire = hexBytes(msg.getValue("compactHex").jsonPrimitive.content)
            val resolved = StoredMessages.decompile(wire, emptyList(), encoding)
            val ctx = parseContext(msg["context"]?.jsonObject)
            val decoded = registry.decodeAll(resolved, ctx)
            val record = buildRecord("decode-percolator/ven04.json/msg/$name", "decodePercolator", resolved, decoded.actions, decoded.flags)
            percolatorRecords.add(record)
            allRecords.add(record)
        }

        // 2b. Committed VEN-07 decode-phoenix single (40), sequence (6), ven07 single (10) and ven07 messages (8) = 64 cases
        for (item in loader.cases("decode-phoenix/ix.json")) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), c.getValue("input"))
            val decoded = PhoenixDecoder.decodeInstruction(ix)
            val record = buildRecord("decode-phoenix/ix.json/$name", "decodePhoenix", null, decoded.actions, decoded.flags)
            phoenixRecords.add(record)
            allRecords.add(record)
        }
        val phoenixSeqPath = root.resolve("packages/vectors/out/decode-phoenix/withdraw-approval.json")
        val phoenixSeqDoc = ContractJson.codec.parseToJsonElement(Files.readString(phoenixSeqPath)).jsonObject
        for (item in phoenixSeqDoc.getValue("cases").jsonArray) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val ixs = c.getValue("inputs").jsonArray.map { ContractJson.codec.decodeFromJsonElement(Ix.serializer(), it) }
            val decoded = registry.decodeAllWithPhoenix(ixs, DecodeContext())
            assertEquals(PhoenixDecoder.decodeInstructions(ixs), decoded, "Phoenix standalone vs registry parity: $name")
            val record = buildRecord("decode-phoenix/withdraw-approval.json/$name", "decodePhoenix", null, decoded.actions, decoded.flags)
            phoenixRecords.add(record)
            allRecords.add(record)
        }
        val ven07Path = root.resolve("packages/vectors/out/decode-phoenix/ven07.json")
        val ven07Doc = ContractJson.codec.parseToJsonElement(Files.readString(ven07Path)).jsonObject
        for (item in ven07Doc.getValue("cases").jsonArray) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), c.getValue("input"))
            val decoded = PhoenixDecoder.decodeInstruction(ix)
            val record = buildRecord("decode-phoenix/ven07.json/$name", "decodePhoenix", null, decoded.actions, decoded.flags)
            phoenixRecords.add(record)
            allRecords.add(record)
        }
        for (item in ven07Doc.getValue("storedMessages").jsonArray) {
            val msg = item.jsonObject
            val name = msg.getValue("name").jsonPrimitive.content
            val encoding = if (msg.getValue("encoding").jsonPrimitive.content == "compact") {
                StoredMessages.Encoding.COMPACT
            } else {
                StoredMessages.Encoding.BORSH
            }
            val wire = hexBytes(msg.getValue("compactHex").jsonPrimitive.content)
            val resolved = StoredMessages.decompile(wire, emptyList(), encoding)
            val decoded = registry.decodeAllWithPhoenix(resolved, DecodeContext())
            assertEquals(PhoenixDecoder.decodeInstructions(resolved), decoded, "Phoenix ven07 standalone vs registry parity: $name")
            val record = buildRecord("decode-phoenix/ven07.json/msg/$name", "decodePhoenix", resolved, decoded.actions, decoded.flags)
            phoenixRecords.add(record)
            allRecords.add(record)
        }

        // 3. Committed F-03 squads/message.json vectors (5 cases x 2 encodings = 10 cases)
        for (item in loader.cases("squads/message.json")) {
            val c = item.jsonObject
            val name = c.getValue("name").jsonPrimitive.content
            val tables = parseTables(c.getValue("input").jsonObject.getValue("lookupTables").jsonArray)
            val expected = c.getValue("expected").jsonObject
            for ((encodingName, encoding, field) in listOf(
                Triple("borsh", StoredMessages.Encoding.BORSH, "storedBorshHex"),
                Triple("compact", StoredMessages.Encoding.COMPACT, "compactHex"),
            )) {
                val wire = hexBytes(expected.getValue(field).jsonPrimitive.content)
                val resolved = StoredMessages.decompile(wire, tables, encoding)
                val decoded = registry.decodeAll(resolved, DecodeContext())
                val record = buildRecord(
                    "squads/message.json/$name/$encodingName",
                    "squadsMessages",
                    resolved,
                    decoded.actions,
                    decoded.flags,
                )
                squadsRecords.add(record)
                allRecords.add(record)
            }
        }

        // 4. Generated Squads stored messages (500 baseline + 50 FIX-DIV divergence-closure cases = 550)
        val corpusPath = root.resolve("tools/proof/diff/corpus/generated-500.json")
        assertTrue(Files.isRegularFile(corpusPath), "Missing generated corpus at $corpusPath")
        val corpus = ContractJson.codec.parseToJsonElement(Files.readString(corpusPath)).jsonObject
        val corpusCases = corpus.getValue("cases").jsonArray
        assertEquals(550, corpusCases.size, "Expected 550 generated messages")

        for (item in corpusCases) {
            val c = item.jsonObject
            val id = c.getValue("id").jsonPrimitive.content
            val encodingName = c.getValue("encoding").jsonPrimitive.content
            val encoding = when (encodingName) {
                "borsh" -> StoredMessages.Encoding.BORSH
                "compact" -> StoredMessages.Encoding.COMPACT
                else -> throw IllegalArgumentException("Unsupported encoding $encodingName")
            }
            val wire = hexBytes(c.getValue("messageHex").jsonPrimitive.content)
            val tables = parseTables(c.getValue("lookupTables").jsonArray)
            if (c["expectDecompileError"]?.jsonPrimitive?.content == "true") {
                var rejected = false
                try {
                    StoredMessages.decompile(wire, tables, encoding)
                } catch (_: IllegalArgumentException) {
                    rejected = true
                }
                assertTrue(rejected, "Expected StoredMessages.decompile to reject $id")
                val record = buildJsonObject {
                    put("id", id)
                    put("section", "generatedMessages")
                    put("decompileRejected", true)
                    put("actions", JsonArray(emptyList()))
                    put("flags", JsonArray(emptyList()))
                    put("descriptions", JsonArray(emptyList()))
                }
                generatedRecords.add(record)
                allRecords.add(record)
                continue
            }
            val ctx = parseContext(c["context"]?.jsonObject)
            val resolved = StoredMessages.decompile(wire, tables, encoding)
            val decoded = registry.decodeAll(resolved, ctx)
            val record = buildRecord(id, "generatedMessages", resolved, decoded.actions, decoded.flags)
            generatedRecords.add(record)
            allRecords.add(record)
        }

        fun summarize(list: List<JsonObject>): Pair<String, Map<String, String>> {
            val sha = sha256Hex(canonicalJson(JsonArray(list)))
            val byId = list.associate { rec ->
                rec.getValue("id").jsonPrimitive.content to sha256Hex(canonicalJson(rec))
            }
            return sha to byId
        }

        val (coreSha, coreById) = summarize(coreRecords)
        val (jupiterSha, jupiterById) = summarize(jupiterRecords)
        val (percolatorSha, percolatorById) = summarize(percolatorRecords)
        val (phoenixSha, phoenixById) = summarize(phoenixRecords)
        val (squadsSha, squadsById) = summarize(squadsRecords)
        val (generatedSha, generatedById) = summarize(generatedRecords)
        val overallSha = sha256Hex(canonicalJson(JsonArray(allRecords)))

        // Write Kotlin canonical JSON output and hash manifest into build/reports/diff/
        val outDir = root.resolve("apps/android/chaincore/build/reports/diff")
        Files.createDirectories(outDir)
        Files.writeString(outDir.resolve("kotlin-output.json"), canonicalJson(JsonArray(allRecords)) + "\n")

        fun sectionJson(count: Int, sha: String, hashes: Map<String, String>): JsonObject = buildJsonObject {
            put("count", count)
            put("sha256", sha)
            put("caseHashes", buildJsonObject {
                hashes.entries.sortedBy { it.key }.forEach { (k, v) -> put(k, v) }
            })
        }

        val kotlinHashes = buildJsonObject {
            put("format", "opensquadron-diff-hashes-v1")
            put("runtime", "kotlin")
            put("totalCases", allRecords.size)
            put("overallSha256", overallSha)
            put("sections", buildJsonObject {
                put("decodeCore", sectionJson(coreRecords.size, coreSha, coreById))
                put("decodeJupiter", sectionJson(jupiterRecords.size, jupiterSha, jupiterById))
                put("decodePercolator", sectionJson(percolatorRecords.size, percolatorSha, percolatorById))
                put("decodePhoenix", sectionJson(phoenixRecords.size, phoenixSha, phoenixById))
                put("squadsMessages", sectionJson(squadsRecords.size, squadsSha, squadsById))
                put("generatedMessages", sectionJson(generatedRecords.size, generatedSha, generatedById))
            })
        }
        Files.writeString(outDir.resolve("kotlin-hashes.json"), canonicalJson(kotlinHashes) + "\n")

        // Compare directly against TypeScript's committed hash manifest
        val tsHashesPath = root.resolve("tools/proof/diff/corpus/ts-hashes.json")
        assertTrue(Files.isRegularFile(tsHashesPath), "Missing TypeScript hash manifest at $tsHashesPath")
        val tsManifest = ContractJson.codec.parseToJsonElement(Files.readString(tsHashesPath)).jsonObject
        val tsSections = tsManifest.getValue("sections").jsonObject

        val mismatches = mutableListOf<String>()
        val actualBySection = mapOf(
            "decodeCore" to coreById,
            "decodeJupiter" to jupiterById,
            "decodePercolator" to percolatorById,
            "decodePhoenix" to phoenixById,
            "squadsMessages" to squadsById,
            "generatedMessages" to generatedById,
        )
        for ((sectionName, ktCases) in actualBySection) {
            val tsCases = tsSections.getValue(sectionName).jsonObject.getValue("caseHashes").jsonObject
            for (id in (tsCases.keys + ktCases.keys).sorted()) {
                val tsHash = tsCases[id]?.jsonPrimitive?.content ?: "<missing>"
                val ktHash = ktCases[id] ?: "<missing>"
                if (tsHash != ktHash) {
                    mismatches.add("$sectionName/$id: ts=$tsHash kt=$ktHash")
                }
            }
        }

        println(
            "QA02-KOTLIN-DIFF cases=${allRecords.size} overallSha256=$overallSha " +
                "decodeCore=$coreSha decodeJupiter=$jupiterSha decodePercolator=$percolatorSha " +
                "decodePhoenix=$phoenixSha squadsMessages=$squadsSha " +
                "generatedMessages=$generatedSha mismatches=${mismatches.size}",
        )

        assertEquals(
            emptyList(),
            mismatches,
            "Differential decode mismatches (${mismatches.size} total, first 10): ${mismatches.take(10).joinToString("; ")}",
        )
        assertEquals(tsManifest.getValue("overallSha256").jsonPrimitive.content, overallSha, "Overall canonical JSON SHA-256 mismatch")
    }
}
