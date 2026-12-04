package opensquadron.data.fixture

import java.nio.file.Files
import java.nio.file.Path
import kotlin.coroutines.Continuation
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.coroutines.startCoroutine
import kotlin.test.*
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.data.api.*
import org.junit.jupiter.api.Test

class FixtureRepositoriesTest {
    private val root = Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")))
    private val owned = root.resolve("apps/android/app/src/main/kotlin/opensquadron/data/fixture/assets")
    private fun read(path: String): String = Files.readString(
        if (path.startsWith("fixtures/core/")) root.resolve("packages/contracts/$path") else owned.resolve(path),
    )
    private fun provider(override: (String, String) -> String = { _, text -> text }) =
        FixtureRepositories { path -> override(path, read(path)) }.repositories
    private val address get() = ContractJson.decode<SquadronSnapshot>("SquadronSnapshot", read("fixtures/core/snapshot.json")).multisig
    private val stranger = Address("11111111111111111111111111111111")

    @Test fun everyCoreFixtureLoadsThroughThePublicRepositories() = immediate {
        val data = provider()
        val index = Json.parseToJsonElement(read("fixtures/core/index.json")).jsonObject
        assertEquals(setOf("snapshot.json", "proposals.json", "positions.json", "findings.json"), index.keys)
        val loaded = mapOf(
            "snapshot.json" to ContractJson.encodeToElement(data.squadrons.snapshot(address).value()),
            "proposals.json" to ContractJson.encodeToElement(data.proposals.list(address).value()),
            "positions.json" to ContractJson.encodeToElement(data.positions.list(address).value()),
            "findings.json" to ContractJson.encodeToElement(data.risk.health(address).value()),
        )
        index.keys.forEach { file ->
            assertEquals(Json.parseToJsonElement(read("fixtures/core/$file")), loaded.getValue(file), file)
        }
        assertEquals(8, data.proposals.list(address).value().size)
        data.proposals.list(address).value().forEach { proposal ->
            assertEquals(proposal, data.proposals.get(address, proposal.index).value())
        }
    }

    @Test fun squadronListAndMembershipAreReadyForDebugScreens() = immediate {
        val data = provider()
        val snapshot = data.squadrons.snapshot(address).value()
        val row = data.squadrons.list().value().single()
        assertEquals(snapshot.multisig, row.multisig)
        assertEquals(snapshot.threshold, row.threshold)
        assertEquals(snapshot.members.size.toLong(), row.memberCount)
        assertEquals(data.squadrons.overview(address).value().pendingCount, row.pendingCount)
        assertEquals(listOf(row), data.squadrons.list(snapshot.members.first().key).value())
        assertEquals(emptyList(), data.squadrons.list(stranger).value())
    }

    @Test fun projectionsKeepExactStringsAndPriceProvenance() = immediate {
        val data = provider()
        val overview = data.squadrons.overview(address).value()
        val risk = data.risk.report(address).value()
        assertEquals("16587.429", overview.navUsd.value)
        assertEquals(overview.navUsd, risk.navUsd)
        assertEquals(overview.observedAt, risk.observedAt)
        val balance = data.squadrons.balances(address, 0).value().first()
        assertEquals("7000000000", balance.amount.value)
        val sol = AssetMint("SOL")
        val reading = data.market.prices(listOf(sol, sol)).value().getValue(sol)
        assertEquals("138.20", reading.value.value)
        assertEquals(Source.V_pyth, reading.source)
        assertEquals(overview.observedAt, reading.observedAt)
        assertNotNull(reading.endpoint)
        assertFalse(reading.stale)
        assertEquals(1, data.market.prices(listOf(sol, sol)).value().size)
        assertEquals(emptyMap(), data.market.prices(emptyList()).value())
    }

    @Test fun unknownResourcesNeverLeakTheKnownSquadron() = immediate {
        val data = provider()
        val index = U64("2")
        listOf(
            data.squadrons.snapshot(stranger), data.squadrons.overview(stranger),
            data.squadrons.balances(stranger), data.proposals.list(stranger),
            data.proposals.get(stranger, index), data.proposals.intel(stranger, index),
            data.positions.list(stranger), data.risk.report(stranger), data.risk.health(stranger),
            data.squadrons.balances(address, 99), data.proposals.get(address, U64("999")),
            data.proposals.intel(address, U64("999")),
        ).forEach { assertIs<RepositoryResult.NotFound>(it) }
        assertIs<RepositoryResult.Unavailable>(data.proposals.intel(address, index))
        assertIs<RepositoryResult.Unavailable>(data.market.prices(listOf(AssetMint(stranger.value))))
    }

    @Test fun malformedOrMissingAssetsFailClosed() {
        assertFails { FixtureRepositories { path -> if (path.endsWith("positions.json")) "[] trailing" else read(path) } }
        assertFails { FixtureRepositories { path -> if (path.endsWith("risk.json")) error("missing") else read(path) } }
        assertFails { FixtureRepositories { path -> if (path.endsWith("core/index.json")) "{}" else read(path) } }
        assertFails { FixtureRepositories { path ->
            if (path.endsWith("prices.json")) """{"SOL":{"value":138.20}}""" else read(path)
        } }
    }

    @Test fun inconsistentScopeIsRejectedAtConstruction() {
        assertFailsWith<IllegalArgumentException> { provider { path, text ->
            if (path.endsWith("proposals.json")) text.replace(address.value, stranger.value) else text
        } }
        assertFailsWith<IllegalArgumentException> { provider { path, text ->
            if (path.endsWith("overview.json")) text.replace("16587.429", "1") else text
        } }
    }

    @Test fun mutableNestedResultsCannotChangeLaterReads() = immediate {
        val data = provider()
        val first = data.proposals.list(address).value()
        val expected = data.proposals.list(address).value()
        (first.first().approved as? MutableList<Address>)?.clear()
        (first as? MutableList<ProposalView>)?.clear()
        assertEquals(expected, data.proposals.list(address).value())
        val findings = data.risk.health(address).value()
        val original = data.risk.health(address).value()
        (findings.first().inputs as? MutableMap<String, String>)?.clear()
        assertEquals(original, data.risk.health(address).value())
    }

    @Test fun mismatchIsAlwaysADistinctStop() = immediate {
        val read = provider().proposals.list(address).value().first().read
        assertFailsWith<IllegalArgumentException> { RepositoryResult.EndpointMismatch(read.copy(match = true)) }
        assertFalse(RepositoryResult.EndpointMismatch(read.copy(match = false)).read.match)
    }

    private fun <T> RepositoryResult<T>.value(): T = assertIs<RepositoryResult.Success<T>>(this).value

    /** Fixture methods do not suspend; no coroutine library or Android runtime is required. */
    private fun immediate(body: suspend () -> Unit) {
        var result: Result<Unit>? = null
        body.startCoroutine(object : Continuation<Unit> {
            override val context = EmptyCoroutineContext
            override fun resumeWith(value: Result<Unit>) { result = value }
        })
        requireNotNull(result) { "Fixture method unexpectedly suspended" }.getOrThrow()
    }
}
