package opensquadron.chaincore.decode.core

import java.nio.file.Files
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.testsupport.VectorLoader
import org.junit.jupiter.api.Test
import kotlin.test.*

class WordingRendererTest {
    private val renderer = WordingRenderer()
    private val root = VectorLoader.repositoryRoot()
    private fun description(value: Description): JsonObject = buildJsonObject {
        put("key", value.key); put("title", value.title)
        put("lines", JsonArray(value.lines.map(::JsonPrimitive)))
    }
    private fun snapshots(): List<JsonElement> {
        val text = Files.readString(root.resolve("packages/decode/src/words/words.test.ts.snapshot"))
        return Regex("= `\\n([\\s\\S]*?)\\n`;").findAll(text).map {
            ContractJson.codec.parseToJsonElement(it.groupValues[1])
        }.toList()
    }

    @Test
    fun `bundled wording is byte-identical to shared table`() {
        val shared = Files.readAllBytes(root.resolve("packages/decode/src/words/wording.json"))
        val bundled = requireNotNull(javaClass.getResourceAsStream("/opensquadron/decode/wording.json")).use { it.readBytes() }
        assertContentEquals(shared, bundled)
        ContractJson.validate("WordingTable", ContractJson.encodeToElement(WordingRenderer.bundledTable))
    }

    @Test
    fun `all contract fixture actions render exactly like TypeScript snapshots`() {
        val proposals = ContractJson.codec.parseToJsonElement(Files.readString(root.resolve("packages/contracts/fixtures/core/proposals.json"))).jsonArray
        val actions = proposals.flatMap { it.jsonObject.getValue("actions").jsonArray }.map {
            ContractJson.codec.decodeFromJsonElement(DecodedAction.serializer(), it)
        }
        assertEquals(14, actions.map { it.kind }.toSet().size)
        assertEquals(snapshots()[0], JsonArray(actions.map { description(renderer.describe(it)) }))
    }

    @Test
    fun `all push types match TypeScript with optional fields omitted`() {
        val out = PushType.entries.map { type -> buildJsonObject {
            put("withIndex", description(renderer.describePush(type, "7", "SOL-PERP")))
            put("bare", description(renderer.describePush(type)))
        } }
        assertEquals(snapshots()[1], JsonArray(out))
    }

    @Test
    fun `missing fields omit a whole line and substitution never reinterprets field contents`() {
        val ix = VectorLoader().cases("decode-core/token.json").map { it.jsonObject }.single {
            it.getValue("name").jsonPrimitive.content == "set_remove_mint_authority"
        }.getValue("input").jsonObject.getValue("instruction")
        val action = assertIs<DecodedActionTokenAuthority>(createDecoderRegistry().decode(
            ContractJson.codec.decodeFromJsonElement(Ix.serializer(), ix)).actions.single())
        val result = renderer.describe(action)
        assertEquals(2, result.lines.size)
        assertEquals("Note: {to} $9", renderer.describe(DecodedActionMemo(detail = "{to} $9")).lines.single())
        assertFailsWith<IllegalArgumentException> { renderer.render("transfer", emptyMap()) }
        val raw = DecodedActionUnknown(programId = Address(Programs.SYSTEM), accounts = emptyList(), dataHex = "ab".repeat(40))
        assertTrue(renderer.describe(raw).lines.contains("Data " + "ab".repeat(32) + "..."))
        assertEquals(80, raw.dataHex.length)
    }

    @Test
    fun `full Jupiter close omits unknown size and keeps the asynchronous fill wording`() {
        val case = VectorLoader().cases("decode-jupiter/ix.json")[1].jsonObject
        val action = ContractJson.codec.decodeFromJsonElement(DecodedAction.serializer(), case.getValue("expected"))
        val text = renderer.describe(action)
        assertEquals("Close a short SOL position on Jupiter", text.title)
        assertTrue(text.lines.none { it.startsWith("Size ") })
        assertTrue(text.lines.contains("Fills a moment after you run it, not in the same step."))
    }
}
