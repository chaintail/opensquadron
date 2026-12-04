package com.opensquadron.app.fixture

import org.json.JSONArray
import org.json.JSONObject

class FixtureResponse(val status: Int, val body: String) {
    companion object {
        fun ok(body: String) = FixtureResponse(200, body)

        /** An `ApiError` body (packages/contracts). */
        fun error(status: Int, code: String, message: String) = FixtureResponse(
            status,
            JSONObject().put("error", JSONObject().put("code", code).put("message", message)).toString(),
        )
    }
}

/**
 * Maps server API paths to the contract fixtures under `assets/fixtures/` (copied there by the
 * debug build from packages/contracts/fixtures). Only paths whose response body is a fixture file
 * as it stands are answered; every other path is a 404.
 *
 * - `GET /v1/health`: `HealthResponse` with the fixture snapshot's slot.
 * - `GET /v1/squadrons/<fixture multisig>/positions`: `fixtures/core/positions.json`.
 * - `GET /v1/squadrons/<fixture multisig>/health`: `fixtures/core/findings.json`.
 * - `GET /fixtures/<set>/<file>.json`: the raw fixture file.
 */
class FixtureRoutes(private val read: (assetPath: String) -> String?) {
    private val snapshot: JSONObject by lazy {
        JSONObject(read("$ROOT/core/snapshot.json") ?: error("fixtures/core/snapshot.json is missing from the debug assets"))
    }

    /** The multisig address of the fixture squadron. */
    val multisig: String get() = snapshot.getString("multisig")

    fun respond(path: String): FixtureResponse {
        val segments = path.trim('/').split('/')
        return when {
            path == "/v1/health" -> FixtureResponse.ok(health())
            segments.size == 4 && segments[0] == "v1" && segments[1] == "squadrons" ->
                squadron(segments[2], segments[3])
            segments.size == 3 && segments[0] == ROOT && segments.all(::safeSegment) ->
                read(segments.joinToString("/"))?.let(FixtureResponse::ok) ?: notFound(path)
            else -> notFound(path)
        }
    }

    private fun squadron(address: String, view: String): FixtureResponse {
        if (address != multisig) return FixtureResponse.error(404, "unknown_squadron", "No fixture for squadron $address")
        val file = when (view) {
            "positions" -> "positions.json"
            "health" -> "findings.json"
            else -> return notFound("/v1/squadrons/$address/$view")
        }
        return read("$ROOT/core/$file")?.let(FixtureResponse::ok) ?: notFound(file)
    }

    private fun health(): String = JSONObject()
        .put("version", "fixtures")
        .put("slot", snapshot.getLong("slot"))
        .put("providers", JSONArray())
        .toString()

    private fun notFound(path: String) = FixtureResponse.error(404, "not_found", "No fixture for $path")

    private fun safeSegment(segment: String) = segment.isNotEmpty() && segment != ".." && segment != "."

    companion object {
        const val ROOT = "fixtures"
    }
}
