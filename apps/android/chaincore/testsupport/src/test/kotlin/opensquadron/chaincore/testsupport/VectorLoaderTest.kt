package opensquadron.chaincore.testsupport

import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.security.MessageDigest
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.DynamicTest.dynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import org.junit.jupiter.api.io.TempDir

class VectorLoaderTest {
    @TempDir
    lateinit var temporary: Path

    @Test
    fun readsTheSdkProgramConfigVector() {
        val vector = VectorLoader().cases("squads/pda.json").first().jsonObject
        assertEquals("program_config", vector.getValue("name").jsonPrimitive.content)
        val expected = vector.getValue("expected").jsonObject
        assertEquals("BSTq9w3kZwNwpBXJEvTZz2G9ZTNyKBvoSeXMvwb4cNZr", expected.getValue("address").jsonPrimitive.content)
        assertEquals("255", expected.getValue("bump").jsonPrimitive.content)
    }

    @TestFactory
    fun loadsEveryManifestEntry() = listOf("squads", "decode-core", "decode-jupiter").flatMap { set ->
        val root = VectorLoader.repositoryRoot().resolve("packages/vectors/out")
        val manifest = kotlinx.serialization.json.Json.parseToJsonElement(
            Files.readString(root.resolve("$set/manifest.json")),
        ).jsonObject
        manifest.getValue("files").jsonObject.map { (name, entry) ->
            dynamicTest("$set/$name") {
                val bytes = Files.readAllBytes(root.resolve("$set/$name"))
                val sha = MessageDigest.getInstance("SHA-256").digest(bytes)
                    .joinToString("") { "%02x".format(it.toInt() and 0xff) }
                assertEquals(entry.jsonObject.getValue("sha256").jsonPrimitive.content, sha)
                val cases = VectorLoader().cases("$set/$name")
                assertEquals(entry.jsonObject.getValue("cases").jsonPrimitive.content.toInt(), cases.size)
            }
        }
    }

    @Test
    fun preservesExactStringsAndIntegerLexemes() {
        Files.writeString(temporary.resolve("exact.json"), """
            {"format":"vectors-v1","cases":[{"amount":"18446744073709551615","price":"0.000000000000000001","raw":18446744073709551615}]}
        """.trimIndent())
        val vector = VectorLoader(temporary).cases("exact.json").single().jsonObject
        assertTrue(vector.getValue("amount").jsonPrimitive.isString)
        assertEquals("18446744073709551615", vector.getValue("amount").jsonPrimitive.content)
        assertEquals("0.000000000000000001", vector.getValue("price").jsonPrimitive.content)
        assertEquals("18446744073709551615", vector.getValue("raw").jsonPrimitive.content)
    }

    @Test
    fun rejectsTraversalAndAbsolutePaths() {
        val loader = VectorLoader(temporary)
        assertFailsWith<IllegalArgumentException> { loader.load("../outside.json") }
        assertFailsWith<IllegalArgumentException> { loader.load(temporary.resolve("absolute.json").toString()) }
        assertFailsWith<IllegalArgumentException> { loader.load("") }
    }

    @Test
    fun rejectsSymlinksOutsideTheVectorRoot() {
        val root = Files.createDirectory(temporary.resolve("vectors"))
        val outside = Files.writeString(temporary.resolve("outside.json"), "{}")
        Files.createSymbolicLink(root.resolve("escape.json"), outside)
        assertFailsWith<IllegalArgumentException> { VectorLoader(root).load("escape.json") }
    }

    @Test
    fun reportsMissingFiles() {
        assertFailsWith<NoSuchFileException> { VectorLoader(temporary).load("missing.json") }
    }

    @Test
    fun rejectsMalformedJson() {
        Files.writeString(temporary.resolve("broken.json"), "{")
        assertFailsWith<SerializationException> { VectorLoader(temporary).load("broken.json") }
    }

    @Test
    fun rejectsUnsupportedFormatsAndMissingOrEmptyCases() {
        for ((name, body) in mapOf(
            "format" to """{"format":"vectors-v2","cases":[{}]}""",
            "missing" to """{"format":"vectors-v1"}""",
            "empty" to """{"format":"vectors-v1","cases":[]}""",
            "case" to """{"format":"vectors-v1","cases":[1]}""",
            "array" to "[]",
        )) {
            Files.writeString(temporary.resolve("$name.json"), body)
            assertFailsWith<IllegalArgumentException> { VectorLoader(temporary).load("$name.json") }
        }
    }
}
