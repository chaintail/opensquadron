package opensquadron.chaincore.model

import java.nio.file.Files
import java.nio.file.Path
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertIs

class ContractModelsTest {
    private fun fixture(name: String): String = Files.readString(
        Path.of(requireNotNull(System.getProperty("opensquadron.repoRoot")))
            .resolve("packages/contracts/fixtures/core").resolve(name)
    )

    @Test fun exactDecimalsAndUnsignedAmountsStayLossless() {
        val decimal = "-9007199254740993.123456789000000001"
        val raw = "18446744073709551615"
        val exact = ContractJson.decode<Exact>("Exact", "\"$decimal\"")
        val amount = ContractJson.decode<U64>("U64", "\"$raw\"")
        assertEquals(decimal, exact.value)
        assertEquals(raw, amount.value)
        assertEquals(JsonPrimitive(decimal), ContractJson.encodeToElement(exact))
        assertEquals(JsonPrimitive(raw), ContractJson.encodeToElement(amount))
        for (invalid in listOf("1.2", "\"1e3\"", "\"01.2\"", "null")) {
            assertFailsWith<IllegalArgumentException> { ContractJson.decode<Exact>("Exact", invalid) }
        }
        assertFailsWith<IllegalArgumentException> { U64("-1") }
        assertFailsWith<IllegalArgumentException> { Exact("NaN") }
    }

    @Test fun requiredNullableAndOptionalFieldsRemainDistinct() {
        val source = Json.parseToJsonElement(fixture("snapshot.json")).jsonObject
        val decoded = ContractJson.decode<SquadronSnapshot>("SquadronSnapshot", source.toString())
        assertEquals(null, decoded.configAuthority)
        assertEquals(JsonNull, ContractJson.encodeToElement(decoded).jsonObject["configAuthority"])
        assertFailsWith<IllegalArgumentException> {
            ContractJson.decode<SquadronSnapshot>("SquadronSnapshot", JsonObject(source - "configAuthority").toString())
        }
        val position = Json.parseToJsonElement(fixture("positions.json")).jsonArray.last().jsonObject
        val result = ContractJson.decode<PerpPosition>("PerpPosition", position.toString())
        assertEquals(null, result.pending)
        assertEquals(false, ContractJson.encodeToElement(result).jsonObject.containsKey("pending"))
        assertFailsWith<IllegalArgumentException> {
            ContractJson.decode<PerpPosition>("PerpPosition", JsonObject(position + ("pending" to JsonNull)).toString())
        }
    }

    @Test fun everyDecodedActionKindInTheFixturesRoundTripsWithoutExtraDiscriminators() {
        val proposals = ContractJson.decode<List<ProposalView>>("ProposalView[]", fixture("proposals.json"))
        val actions = proposals.flatMap { it.actions }
        assertEquals(setOf("transfer", "swap", "perp.open", "perp.close", "perp.collateral", "perp.account",
            "config", "token.authority", "system.takeover", "account.create", "token.account.create",
            "compute.budget", "memo", "unknown"), actions.map { it.kind }.toSet())
        for (action in actions) {
            val encoded = ContractJson.encodeToElement(action)
            assertEquals(false, encoded.jsonObject.containsKey("type"))
            assertEquals(action, ContractJson.decode<DecodedAction>("DecodedAction", encoded.toString()))
        }
        assertFails { ContractJson.codec.decodeFromString<DecodedAction>("""{"kind":"unregistered"}""") }
    }

    @Test fun verifiedReadRequiresExactlyTwoEndpointsAndSafeIntegralSlots() {
        val proposal = Json.parseToJsonElement(fixture("proposals.json")).jsonArray.first().jsonObject
        val read = proposal.getValue("read").jsonObject
        for (endpoints in listOf(JsonArray(emptyList()), JsonArray(listOf(JsonPrimitive("https://rpc.example"))))) {
            assertFailsWith<IllegalArgumentException> {
                ContractJson.decode<VerifiedRead>("VerifiedRead", JsonObject(read + ("endpoints" to endpoints)).toString())
            }
        }
        for (slot in listOf(JsonPrimitive(-1), JsonPrimitive("1"), JsonPrimitive(9007199254740992L))) {
            val snapshot = Json.parseToJsonElement(fixture("snapshot.json")).jsonObject
            assertFailsWith<IllegalArgumentException> {
                ContractJson.decode<SquadronSnapshot>("SquadronSnapshot", JsonObject(snapshot + ("slot" to slot)).toString())
            }
        }
    }

    @Test fun fixtureIndexAndUnknownFieldsFailClosed() {
        assertFailsWith<IllegalArgumentException> { CoreFixtureLoader { "{}" } }
        val loader = CoreFixtureLoader(::fixture)
        assertEquals(4, CoreFixtureLoader.entries.size)
        assertEquals(8, loader.loadAll().proposals.size)
        val source = Json.parseToJsonElement(fixture("snapshot.json")).jsonObject
        assertFailsWith<IllegalArgumentException> {
            ContractJson.decode<SquadronSnapshot>("SquadronSnapshot", JsonObject(source + ("unexpected" to JsonPrimitive(true))).toString())
        }
    }
}
