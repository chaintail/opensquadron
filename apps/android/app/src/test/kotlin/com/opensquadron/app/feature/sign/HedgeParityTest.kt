package com.opensquadron.app.feature.sign

import java.nio.file.Path
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.*
import org.junit.Test

class HedgeParityTest {
    private val root = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")))
    private fun data(path: String) = Json.parseToJsonElement(root.resolve(path).toFile().readText())

    @Test fun nativeHedgeDecodeMatchesTheDesktopTitleAndEveryLine() {
        val vectors = data("packages/vectors/out/decode-jupiter/ix.json").jsonObject.getValue("cases").jsonArray
        val expected = data("apps/android/integration/cut1/hedge.json").jsonArray
        val registry = LiveSignChainGateway.defaultSigningDecoderRegistry()
        val renderer = WordingRenderer()
        assertEquals(4, expected.distinctBy { it.jsonObject.getValue("name") }.size)
        for (item in expected) {
            val web = item.jsonObject
            val name = web.getValue("name").jsonPrimitive.content
            val vector = vectors.single { it.jsonObject.getValue("name").jsonPrimitive.content == name }.jsonObject
            val ix = ContractJson.codec.decodeFromJsonElement(Ix.serializer(), vector.getValue("input"))
            val decoded = registry.decode(ix)
            assertTrue(decoded.flags.isEmpty(), name)
            val action = decoded.actions.single()
            assertEquals(ContractJson.codec.decodeFromJsonElement(DecodedAction.serializer(), vector.getValue("expected")), action)
            assertTrue(SignRules.settlesByKeeper(decoded.actions))
            val text = renderer.describe(action)
            assertEquals(web.getValue("key").jsonPrimitive.content, text.key, name)
            assertEquals(web.getValue("title").jsonPrimitive.content, text.title, name)
            assertEquals(text.title, SignRules.summaryOf(decoded.actions), name)
            assertEquals(web.getValue("lines").jsonArray.map { it.jsonPrimitive.content }, text.lines, name)
        }
    }
}
