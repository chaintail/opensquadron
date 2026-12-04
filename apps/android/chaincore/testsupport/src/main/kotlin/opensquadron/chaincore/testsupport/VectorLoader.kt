package opensquadron.chaincore.testsupport

import java.nio.file.Files
import java.nio.file.Path
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive

/** Reads the committed oracle files. Included only in the test compilation. */
class VectorLoader(vectorRoot: Path = repositoryRoot().resolve("packages/vectors/out")) {
    private val root = vectorRoot.toRealPath()

    fun load(relativePath: String): JsonObject {
        require(relativePath.isNotBlank()) { "A vector path is required" }
        val relative = Path.of(relativePath)
        require(!relative.isAbsolute && relative.none { it.toString() == ".." }) {
            "Vector paths must stay inside packages/vectors/out"
        }
        require(relativePath.endsWith(".json")) { "A JSON vector file is required" }
        val file = root.resolve(relative).toRealPath()
        require(file.startsWith(root)) { "Vector paths must stay inside packages/vectors/out" }

        val document = Json.parseToJsonElement(Files.readString(file))
        require(document is JsonObject) { "Vector document must be an object: $relativePath" }
        require(document["format"]?.jsonPrimitive?.content in setOf("vectors-v1", "vectors-decode-v1")) {
            "Unsupported vector format: $relativePath"
        }
        val cases = document["cases"]
        require(cases is JsonArray && cases.isNotEmpty()) { "Vector cases are required: $relativePath" }
        require(cases.all { it is JsonObject }) { "Vector cases must be objects: $relativePath" }
        return document
    }

    fun cases(relativePath: String): JsonArray = load(relativePath).getValue("cases") as JsonArray

    companion object {
        fun repositoryRoot(): Path = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")) {
            "The test task must provide opensquadron.repoRoot"
        })
    }
}
