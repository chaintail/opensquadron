package opensquadron.chaincore.rpc

import java.io.IOException
import java.net.URI
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.*

/** Options for `sendTransaction`, mirroring `SendOptions` in `packages/contracts/src/core/rpc.ts`. */
data class SendOptions(
    val skipPreflight: Boolean? = null,
    val maxRetries: Long? = 0L,
    val minContextSlot: Long? = null,
) {
    init {
        require(maxRetries == null || maxRetries in 0L..MAX_SAFE_INTEGER) { "Invalid maxRetries" }
        require(minContextSlot == null || minContextSlot in 0L..MAX_SAFE_INTEGER) { "Invalid minContextSlot" }
    }
}

/** A non-acknowledgeable signing Stop. Deliberately carries no account payload. */
class VerificationMismatchException(val read: JsonObject) :
    IllegalStateException("The RPC endpoints disagree. Signing stopped.")

/**
 * Contract JSON boundary until F-02b supplies the generated Kotlin models. Return shapes are
 * AccountInfo, VerifiedRead, Blockhash, SimulationResult and SignatureStatus from contracts/core.
 * No local copies of those model classes. This client never caches, redirects or switches providers.
 */
class SolanaRpc(
    val endpoint: String,
    private val verificationEndpoint: String? = null,
    private val transport: RpcTransport = HttpRpcTransport(),
    private val defaultCommitment: String = "confirmed",
) {
    private val primary = endpointUri(endpoint)
    private val secondary = verificationEndpoint?.let { endpointUri(it) }
    private val ids = AtomicLong(0)

    init { commitment(defaultCommitment) }

    /** True when a secondary verification endpoint is configured on a distinct provider domain. */
    fun hasIndependentEndpoints(): Boolean =
        secondary != null && providerDomain(primary) != providerDomain(secondary)

    /** Fresh answers only. Matching providers on a different cluster cannot authorize a send. */
    fun verifyMainnet() {
        val other = secondary ?: throw IllegalStateException("Two independent RPC endpoints are required")
        require(hasIndependentEndpoints()) { "Verification requires independent RPC domains" }
        val first = call(primary, "getGenesisHash", JsonArray(emptyList()))
        val second = call(other, "getGenesisHash", JsonArray(emptyList()))
        if (first != second || first != JsonPrimitive("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d")) {
            throw RpcProtocolException("Both providers must verify Solana mainnet.")
        }
    }

    private fun call(uri: URI, method: String, params: JsonArray): JsonElement {
        val id = ids.incrementAndGet()
        val request = buildJsonObject {
            put("jsonrpc", "2.0")
            put("id", id)
            put("method", method)
            put("params", params)
        }
        val reply = try { Json.parseToJsonElement(transport.post(uri, request.toString())).obj() }
        catch (_: SerializationException) { throw RpcProtocolException("Invalid RPC JSON") }
        if (reply["jsonrpc"] != JsonPrimitive("2.0") || reply["id"] != JsonPrimitive(id)) {
            throw RpcProtocolException("RPC envelope does not match the request")
        }
        if (reply.containsKey("result") == reply.containsKey("error")) {
            throw RpcProtocolException("RPC must return exactly one result or error")
        }
        if (reply.containsKey("error")) {
            val error = reply.field("error").obj()
            val errorMessage = error.field("message").text()
            val code = error.field("code") as? JsonPrimitive ?: throw RpcProtocolException("Invalid RPC error")
            if (code.isString) throw RpcProtocolException("Invalid RPC error code")
            throw RpcResponseException(
                code = code.longOrNull ?: throw RpcProtocolException("Invalid RPC error code"),
                rpcMessage = errorMessage,
            )
        }
        return reply.field("result")
    }

    private fun options(commitment: String, minContextSlot: Long?, base64: Boolean = false): JsonObject {
        commitment(commitment)
        require(minContextSlot == null || minContextSlot in 0..9007199254740991L)
        return buildJsonObject {
            put("commitment", commitment)
            if (base64) put("encoding", "base64")
            if (minContextSlot != null) put("minContextSlot", minContextSlot)
        }
    }

    fun getAccount(address: String, commitment: String = defaultCommitment, minContextSlot: Long? = null): JsonObject? {
        Base58.address(address)
        val (slot, value) = context(call(primary, "getAccountInfo", JsonArray(listOf(
            JsonPrimitive(address), options(commitment, minContextSlot, true),
        ))), minContextSlot)
        return account(value, address, slot).takeUnless { it == JsonNull }?.obj()
    }

    private fun snapshot(uri: URI, addresses: List<String>, config: JsonObject, minimum: Long?): Pair<Long, JsonArray> {
        val (slot, values) = context(call(uri, "getMultipleAccounts", JsonArray(listOf(strings(addresses), config))), minimum)
        val rows = values.array()
        if (rows.size != addresses.size) throw RpcProtocolException("Account count differs")
        return slot to JsonArray(rows.mapIndexed { i, row -> account(row, addresses[i], slot) })
    }

    /** Read-path convenience only; multiple chunks do not form one bank snapshot. */
    fun getAccounts(addresses: List<String>, commitment: String = defaultCommitment, minContextSlot: Long? = null): JsonArray {
        val keys = addresses.toList()
        keys.forEach { Base58.address(it) }
        val config = options(commitment, minContextSlot, true)
        return JsonArray(keys.chunked(100).flatMap { snapshot(primary, it, config, minContextSlot).second })
    }

    /**
     * Signing-path read. Both endpoints must answer for the entire batch. Any disagreement or
     * unavailable endpoint stops the call; a caller cannot acknowledge it into success.
     * Missing accounts compare equal only when absent at both endpoints.
     */
    fun readVerified(addresses: List<String>, commitment: String = defaultCommitment, minContextSlot: Long? = null): JsonObject {
        val keys = addresses.toList()
        require(keys.size in 1..100) { "Verification requires 1 to 100 accounts in one snapshot" }
        keys.forEach { Base58.address(it) }
        val other = secondary ?: throw IllegalStateException("Two independent RPC endpoints are required")
        require(providerDomain(primary) != providerDomain(other)) { "Verification requires independent RPC domains" }
        require(commitment in setOf("confirmed", "finalized")) { "Signing requires confirmed or finalized commitment" }
        val config = options(commitment, minContextSlot, true)
        val (firstSlot, first) = snapshot(primary, keys, config, minContextSlot)
        val (secondSlot, second) = snapshot(other, keys, config, minContextSlot)
        val match = keys.indices.all { sameAccount(first[it], second[it]) }
        val read = buildJsonObject {
            put("endpoints", strings(listOf(endpoint, verificationEndpoint!!)))
            put("match", match)
            put("accounts", JsonArray(keys.mapIndexed { i, key -> buildJsonObject {
                put("address", key)
                put("dataHash", sha256(if (first[i] == JsonNull) byteArrayOf() else
                    decodeBase64(first[i].obj().field("dataB64").text())))
                put("slot", firstSlot)
            } }))
        }
        if (!match) throw VerificationMismatchException(read)
        if (kotlin.math.abs(firstSlot - secondSlot) > 150) throw RpcProtocolException("Verification slot gap exceeds 150")
        return buildJsonObject {
            put("accounts", first)
            put("read", read)
        }
    }

    /**
     * The Clock sysvar from both legs of the signing pair, mirroring `packages/solana/src/client.ts`.
     * Enforces two independent RPC domains, `confirmed`/`finalized` commitment, context-slot gap <= 150,
     * and applies [clockAgreement] (returning the earlier clock, or `clock = null` on rule mismatch).
     */
    fun readClock(commitment: String = defaultCommitment, minContextSlot: Long? = null): ClockRead {
        val other = secondary ?: throw IllegalStateException("Two independent RPC endpoints are required")
        require(providerDomain(primary) != providerDomain(other)) { "Verification requires independent RPC domains" }
        require(commitment in setOf("confirmed", "finalized")) { "Signing requires confirmed or finalized commitment" }
        val config = options(commitment, minContextSlot, true)
        val keys = listOf(CLOCK_SYSVAR)
        val (firstSlot, first) = snapshot(primary, keys, config, minContextSlot)
        val (secondSlot, second) = snapshot(other, keys, config, minContextSlot)
        if (kotlin.math.abs(firstSlot - secondSlot) > MAX_SLOT_GAP) {
            throw RpcProtocolException("Verification slot gap exceeds 150")
        }
        val clock = clockAgreement(
            first[0].takeUnless { it == JsonNull }?.obj(),
            second[0].takeUnless { it == JsonNull }?.obj(),
        )
        return ClockRead(
            clock = clock,
            read = ClockReadMeta(
                match = clock != null,
                endpoints = endpoint to verificationEndpoint!!,
                slots = firstSlot to secondSlot,
            ),
        )
    }

    fun getProgramAccounts(
        programId: String,
        filters: JsonArray = JsonArray(emptyList()),
        commitment: String = defaultCommitment,
        minContextSlot: Long? = null,
    ): JsonArray {
        Base58.address(programId)
        val rpcFilters = buildProgramFilters(filters)
        val config = JsonObject(options(commitment, minContextSlot, true) + mapOf(
            "withContext" to JsonPrimitive(true), "filters" to rpcFilters,
        ))
        val (_, rows) = programSnapshot(primary, programId, config, minContextSlot)
        return JsonArray(rows.values.toList())
    }

    /**
     * Signing-path program-account enumeration. Both independent endpoints must return the exact
     * same accounts (owner, lamports, executable, canonical base64 data) within 150 slots.
     * Any disagreement throws [VerificationMismatchException].
     */
    fun readVerifiedProgramAccounts(
        programId: String,
        filters: JsonArray = JsonArray(emptyList()),
        commitment: String = defaultCommitment,
        minContextSlot: Long? = null,
    ): JsonObject {
        Base58.address(programId)
        val other = secondary ?: throw IllegalStateException("Two independent RPC endpoints are required")
        require(providerDomain(primary) != providerDomain(other)) { "Verification requires independent RPC domains" }
        require(commitment in setOf("confirmed", "finalized")) { "Signing requires confirmed or finalized commitment" }
        val rpcFilters = buildProgramFilters(filters)
        val config = JsonObject(options(commitment, minContextSlot, true) + mapOf(
            "withContext" to JsonPrimitive(true), "filters" to rpcFilters,
        ))
        val (firstSlot, firstMap) = programSnapshot(primary, programId, config, minContextSlot)
        val (secondSlot, secondMap) = programSnapshot(other, programId, config, minContextSlot)
        val allKeys = (firstMap.keys + secondMap.keys).sorted()
        val match = allKeys.all { key -> sameAccount(firstMap[key] ?: JsonNull, secondMap[key] ?: JsonNull) }
        val read = buildJsonObject {
            put("endpoints", strings(listOf(endpoint, verificationEndpoint!!)))
            put("match", match)
            put("accounts", JsonArray(allKeys.map { key ->
                val row = firstMap[key]
                buildJsonObject {
                    put("address", key)
                    put("dataHash", sha256(if (row == null) byteArrayOf() else
                        decodeBase64(row.field("dataB64").text())))
                    put("slot", firstSlot)
                }
            }))
        }
        if (!match) throw VerificationMismatchException(read)
        if (kotlin.math.abs(firstSlot - secondSlot) > 150) throw RpcProtocolException("Verification slot gap exceeds 150")
        return buildJsonObject {
            put("accounts", JsonArray(allKeys.map { firstMap.getValue(it) }))
            put("read", read)
        }
    }

    /** Sends a locally signed and verified transaction through the primary RPC. Defaults to `maxRetries = 0`. */
    fun sendTransaction(
        txB64: String,
        commitment: String = defaultCommitment,
        options: SendOptions = SendOptions(),
    ): String = sendTo(primary, txB64, commitment, options)

    /** Sends a locally signed and verified transaction through the secondary RPC, if configured. */
    fun sendTransactionToSecondary(
        txB64: String,
        commitment: String = defaultCommitment,
        options: SendOptions = SendOptions(),
    ): String {
        val other = secondary ?: throw IllegalStateException("Two independent RPC endpoints are required")
        return sendTo(other, txB64, commitment, options)
    }

    private fun sendTo(uri: URI, txB64: String, commitment: String, options: SendOptions): String {
        transaction(txB64)
        val config = buildJsonObject {
            put("encoding", "base64")
            put("preflightCommitment", commitment(commitment))
            options.skipPreflight?.let { put("skipPreflight", it) }
            options.maxRetries?.let { put("maxRetries", it) }
            options.minContextSlot?.let { put("minContextSlot", it) }
        }
        val sig = call(uri, "sendTransaction", JsonArray(listOf(JsonPrimitive(txB64), config))).text()
        Base58.signature(sig)
        return sig
    }

    private fun buildProgramFilters(filters: JsonArray): JsonArray = JsonArray(filters.map { filter ->
        val row = filter.obj()
        when (row.keys) {
            setOf("dataSize") -> buildJsonObject { put("dataSize", row.field("dataSize").natural()) }
            setOf("memcmp") -> {
                val memcmp = row.field("memcmp").obj()
                if (memcmp.keys != setOf("offset", "bytesB58")) throw RpcProtocolException("Invalid memcmp filter")
                val bytes = memcmp.field("bytesB58").text()
                require(Base58.decode(bytes).size in 1..128) { "Invalid memcmp size" }
                buildJsonObject { put("memcmp", buildJsonObject {
                    put("offset", memcmp.field("offset").natural())
                    put("bytes", bytes)
                }) }
            }
            else -> throw RpcProtocolException("Invalid program account filter")
        }
    })

    private fun programSnapshot(
        uri: URI,
        programId: String,
        config: JsonObject,
        minContextSlot: Long?,
    ): Pair<Long, LinkedHashMap<String, JsonObject>> {
        val (slot, value) = context(call(uri, "getProgramAccounts", JsonArray(listOf(JsonPrimitive(programId), config))), minContextSlot)
        val out = linkedMapOf<String, JsonObject>()
        for (entry in value.array()) {
            val row = entry.obj()
            val key = row.field("pubkey").address()
            if (key in out) throw RpcProtocolException("Duplicate program account")
            val info = account(row.field("account"), key, slot).obj()
            if (info.field("owner").text() != programId) throw RpcProtocolException("Program account has wrong owner")
            out[key] = info
        }
        return slot to out
    }

    fun getLatestBlockhash(commitment: String = defaultCommitment, minContextSlot: Long? = null): JsonObject {
        val (slot, result) = context(call(primary, "getLatestBlockhash", JsonArray(listOf(options(commitment, minContextSlot)))), minContextSlot)
        val value = result.obj()
        return buildJsonObject {
            put("blockhash", value.field("blockhash").address())
            put("lastValidBlockHeight", value.field("lastValidBlockHeight").natural())
            put("slot", slot)
        }
    }

    fun simulate(
        txB64: String,
        sigVerify: Boolean,
        replaceRecentBlockhash: Boolean,
        accounts: List<String>? = null,
        commitment: String = defaultCommitment,
    ): JsonObject {
        require(!(sigVerify && replaceRecentBlockhash)) { "Signature verification cannot replace the blockhash" }
        val keys = accounts?.toList()
        keys?.forEach { Base58.address(it) }
        require(keys == null || keys.size <= 100)
        transaction(txB64)
        val config = buildJsonObject {
            put("encoding", "base64")
            put("commitment", commitment(commitment))
            put("sigVerify", sigVerify)
            put("replaceRecentBlockhash", replaceRecentBlockhash)
            if (keys != null) put("accounts", buildJsonObject {
                put("encoding", "base64")
                put("addresses", strings(keys))
            })
        }
        val (slot, result) = context(call(primary, "simulateTransaction", JsonArray(listOf(JsonPrimitive(txB64), config))), null)
        val value = result.obj()
        val logs = value.field("logs")
        return buildJsonObject {
            put("err", compactError(value.field("err")))
            put("logs", if (logs == JsonNull) JsonArray(emptyList()) else JsonArray(logs.array().map { JsonPrimitive(it.text()) }))
            put("slot", slot)
            value["unitsConsumed"]?.let { put("unitsConsumed", it.natural()) }
            value["accounts"]?.takeUnless { it == JsonNull }?.let { rows ->
                if (keys == null || rows.array().size != keys.size) throw RpcProtocolException("Simulation account count differs")
                put("accounts", JsonArray(rows.array().mapIndexed { i, row -> account(row, keys[i], slot) }))
            }
        }
    }

    fun getEpochInfo(commitment: String = defaultCommitment): EpochInfo {
        val result = call(primary, "getEpochInfo", JsonArray(listOf(options(commitment, null))))
        return parseEpochInfo(result)
    }

    private fun readEndpointHeight(uri: URI, endpointLabel: String, commitment: String): EndpointHeightReading? {
        val config = JsonArray(listOf(options(commitment, null)))
        try {
            val info = parseEpochInfo(call(uri, "getEpochInfo", config))
            return EndpointHeightReading(
                endpoint = endpointLabel,
                blockHeight = info.blockHeight,
                slot = info.absoluteSlot,
                source = HeightReadingSource.EpochInfo,
                epoch = info.epoch,
                slotIndex = info.slotIndex,
                slotsInEpoch = info.slotsInEpoch,
            )
        } catch (error: RpcResponseException) {
            // Fall back to getSlot + getBlockHeight only when getEpochInfo is unsupported by the endpoint.
            if (error.code != -32601L && error.code != -32602L) return null
        } catch (_: RpcProtocolException) {
            return null
        } catch (_: RpcTransportException) {
            return null
        } catch (_: IOException) {
            return null
        }
        return try {
            // Read slot before blockHeight so a buggy endpoint returning the slot cannot slip below a later slot tick.
            val slot = call(uri, "getSlot", config).natural()
            val blockHeight = call(uri, "getBlockHeight", config).natural()
            EndpointHeightReading(
                endpoint = endpointLabel,
                blockHeight = blockHeight,
                slot = slot,
                source = HeightReadingSource.BlockHeight,
            )
        } catch (_: RpcResponseException) {
            null
        } catch (_: RpcProtocolException) {
            null
        } catch (_: RpcTransportException) {
            null
        } catch (_: IOException) {
            null
        }
    }

    /**
     * Reads `(blockHeight, slot)` from two independent RPC endpoints at `confirmed`/`finalized`
     * commitment and verifies individual plausibility, slot-vs-height sanity, and mutual agreement.
     */
    fun readVerifiedHeights(
        commitment: String = defaultCommitment,
        previous: MutableMap<String, EndpointHeightReading>? = null,
    ): AgreedHeightsDecision {
        commitment(commitment)
        val other = secondary ?: return AgreedHeightsDecision.Unknown(
            detail = "Requires block height from two independent endpoints",
            endpoints = listOf(endpoint),
        )
        val otherLabel = verificationEndpoint!!
        val endpoints = listOf(endpoint, otherLabel)
        if (providerDomain(primary) == providerDomain(other)) {
            return AgreedHeightsDecision.Unknown(
                detail = "Verification requires independent RPC domains",
                endpoints = endpoints,
            )
        }
        if (commitment !in setOf("confirmed", "finalized")) {
            return AgreedHeightsDecision.Unknown(
                detail = "Expiry verification requires confirmed or finalized commitment",
                endpoints = endpoints,
            )
        }
        val first = readEndpointHeight(primary, endpoint, commitment)
        val second = readEndpointHeight(other, otherLabel, commitment)
        val decision = evaluateAgreedHeights(
            first = first,
            second = second,
            previousFirst = first?.let { previous?.get(it.endpoint) },
            previousSecond = second?.let { previous?.get(it.endpoint) },
            commitment = commitment,
        )
        if (previous != null && decision is AgreedHeightsDecision.Agreed) {
            previous[decision.first.endpoint] = decision.first
            previous[decision.second.endpoint] = decision.second
        }
        return decision
    }

    /**
     * Evaluates whether [lastValidBlockHeight] has expired across two independent endpoints at
     * `confirmed`/`finalized` commitment. Never declares [BlockhashExpiryDecision.Expired] on
     * single-endpoint data, implausible `blockHeight >= slot`, or endpoint disagreement.
     */
    fun checkBlockhashExpiry(
        lastValidBlockHeight: Long,
        commitment: String = defaultCommitment,
        previous: MutableMap<String, EndpointHeightReading>? = null,
    ): BlockhashExpiryDecision {
        require(lastValidBlockHeight in 0L..MAX_SAFE_INTEGER) { "Invalid lastValidBlockHeight" }
        commitment(commitment)
        val other = secondary ?: return BlockhashExpiryDecision.Unknown(
            detail = "Requires block height from two independent endpoints",
            endpoints = listOf(endpoint),
        )
        val otherLabel = verificationEndpoint!!
        val endpoints = listOf(endpoint, otherLabel)
        if (providerDomain(primary) == providerDomain(other)) {
            return BlockhashExpiryDecision.Unknown(
                detail = "Verification requires independent RPC domains",
                endpoints = endpoints,
            )
        }
        if (commitment !in setOf("confirmed", "finalized")) {
            return BlockhashExpiryDecision.Unknown(
                detail = "Expiry verification requires confirmed or finalized commitment",
                endpoints = endpoints,
            )
        }
        val first = readEndpointHeight(primary, endpoint, commitment)
        val second = readEndpointHeight(other, otherLabel, commitment)
        val decision = evaluateBlockhashExpiry(
            lastValidBlockHeight = lastValidBlockHeight,
            first = first,
            second = second,
            previousFirst = first?.let { previous?.get(it.endpoint) },
            previousSecond = second?.let { previous?.get(it.endpoint) },
            commitment = commitment,
        )
        if (previous != null && (decision is BlockhashExpiryDecision.Valid || decision is BlockhashExpiryDecision.Expired) &&
            first != null && second != null
        ) {
            previous[first.endpoint] = first
            previous[second.endpoint] = second
        }
        return decision
    }

    fun getSignatureStatuses(signatures: List<String>): JsonArray {
        val keys = signatures.toList()
        keys.forEach { Base58.signature(it) }
        return JsonArray(fetchSignatureStatuses(primary, keys))
    }

    /**
     * Signing-path signature status read across both independent RPC endpoints, enforcing
     * independent provider domains and `confirmed`/`finalized` commitment.
     */
    fun readVerifiedSignatureStatus(
        signature: String,
        commitment: String = defaultCommitment,
    ): Pair<JsonElement, JsonElement> {
        Base58.signature(signature)
        val other = secondary ?: throw IllegalStateException("Two independent RPC endpoints are required")
        require(providerDomain(primary) != providerDomain(other)) { "Verification requires independent RPC domains" }
        require(commitment in setOf("confirmed", "finalized")) { "Signing requires confirmed or finalized commitment" }
        val first = fetchSignatureStatuses(primary, listOf(signature)).single()
        val second = fetchSignatureStatuses(other, listOf(signature)).single()
        return first to second
    }

    private fun fetchSignatureStatuses(uri: URI, keys: List<String>): List<JsonElement> =
        keys.chunked(256).flatMap { part ->
            val (_, result) = context(call(uri, "getSignatureStatuses", JsonArray(listOf(strings(part),
                buildJsonObject { put("searchTransactionHistory", true) }))), null)
            val rows = result.array()
            if (rows.size != part.size) throw RpcProtocolException("Signature count differs")
            rows.mapIndexed { i, row ->
                if (row == JsonNull) JsonNull else {
                    val value = row.obj()
                    val status = value.field("confirmationStatus")
                    buildJsonObject {
                        put("signature", part[i])
                        put("slot", value.field("slot").natural())
                        put("err", compactError(value.field("err")))
                        put("confirmationStatus", if (status == JsonNull) JsonNull else JsonPrimitive(commitment(status.text())))
                    }
                }
            }
        }

    /** Always verified: signing callers cannot accidentally fetch a single-provider lookup table. */
    fun getLookupTable(address: String, commitment: String = defaultCommitment, minContextSlot: Long? = null): JsonObject? {
        val row = readVerified(listOf(address), commitment, minContextSlot).field("accounts").array().single()
        return if (row == JsonNull) null else LookupTables.decode(row.obj())
    }

    private fun transaction(txB64: String) {
        require(decodeBase64(txB64).size in 1..1232) { "Transaction must contain 1 to 1232 bytes" }
    }

    companion object {
        private fun commitment(value: String): String {
            require(value in setOf("processed", "confirmed", "finalized")) { "Invalid commitment" }
            return value
        }

        internal fun endpointUri(value: String): URI {
            val uri = URI(value)
            require(uri.scheme == "https" && uri.host != null && uri.rawUserInfo == null && uri.rawFragment == null) {
                "RPC endpoints require HTTPS without user information or fragments"
            }
            providerDomain(uri)
            return uri
        }

        /** Conservative grouping: multi-part public suffixes may reject otherwise independent pairs. */
        internal fun providerDomain(uri: URI): String {
            val host = uri.host.lowercase().removeSuffix(".")
            require(host.length <= 253 && !host.contains(':') && !host.all { it.isDigit() || it == '.' }) {
                "RPC requires a DNS provider name"
            }
            val labels = host.split('.')
            require(labels.size >= 2 && labels.all { Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?").matches(it) }) {
                "Invalid RPC provider name"
            }
            return labels.takeLast(2).joinToString(".")
        }
    }
}
