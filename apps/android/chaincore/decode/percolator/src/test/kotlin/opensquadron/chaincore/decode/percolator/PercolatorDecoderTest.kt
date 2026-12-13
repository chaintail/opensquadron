package opensquadron.chaincore.decode.percolator

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.accounts.StoredAddressTableLookup
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.DecoderRegistry
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.decode.core.createDecoderRegistry
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DecodedActionPerpAccount
import opensquadron.chaincore.model.DecodedActionPerpAccountOp
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpCloseCounterparty
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionPerpOpenCounterparty
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.Side
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.wire.AddressLookupTable
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PercolatorDecoderTest {
    private val loader = VectorLoader()
    private val registry = createDecoderRegistry().registerPercolator()
    private val renderer = WordingRenderer()

    private fun cases(): List<JsonObject> = loader.cases("decode-percolator/ix.json").map { it.jsonObject }

    private fun ven04Doc(): JsonObject = loader.load("decode-percolator/ven04.json")

    private fun ven04Cases(): List<JsonObject> = ven04Doc().getValue("cases").jsonArray.map { it.jsonObject }

    private fun ven04Messages(): List<JsonObject> = ven04Doc().getValue("storedMessages").jsonArray.map { it.jsonObject }

    private fun caseNamed(name: String): JsonObject =
        cases().single { it.getValue("name").jsonPrimitive.content == name }

    private fun instruction(case: JsonObject): Ix =
        ContractJson.codec.decodeFromJsonElement(Ix.serializer(), case.getValue("input"))

    private fun parseContext(obj: JsonObject?): DecodeContext {
        if (obj == null) return DecodeContext()
        val vault = obj["vault"]?.jsonPrimitive?.content
        val owners = obj["portfolioOwners"]?.jsonObject?.entries?.associate { (k, v) -> k to v.jsonPrimitive.content }
            ?: emptyMap()
        val squadronKeys = obj["squadronKeys"]?.jsonArray?.map { it.jsonPrimitive.content }?.toSet() ?: emptySet()
        val requireVerified = obj["requireVerifiedOwners"]?.jsonPrimitive?.boolean ?: false
        return DecodeContext(
            vault = vault,
            percolatorPortfolioOwners = owners,
            requireVerifiedPortfolioOwners = requireVerified,
            squadronKeys = squadronKeys,
        )
    }

    private fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun hexBytes(hex: String): ByteArray {
        require(hex.length % 2 == 0) { "Odd hex string length" }
        return ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    private fun b64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

    private fun assertUnknown(
        ix: Ix,
        target: DecoderRegistry = registry,
        reason: String = "unsupportedOrMalformedInstruction",
        context: DecodeContext = DecodeContext(),
    ) {
        val result = target.decode(ix, context)
        val raw = assertIs<DecodedActionUnknown>(result.actions.single())
        assertEquals(ix.programId, raw.programId)
        assertEquals(ix.keys, raw.accounts)
        assertEquals(Base64.getDecoder().decode(ix.dataB64).hex(), raw.dataHex)
        val flag = result.flags.single()
        assertEquals(RiskCode.V_UNKNOWN_PROGRAM, flag.code)
        assertEquals(Severity.V_danger, flag.severity)
        assertEquals(ix.programId.value, flag.evidence["programId"])
        assertEquals(reason, flag.evidence["reason"])
    }

    @TestFactory
    fun `all 33 independent decode-percolator vectors match exact contract JSON and flags`(): List<DynamicTest> =
        cases().map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            val op = case.getValue("parameters").jsonObject.getValue("op").jsonPrimitive.int
            DynamicTest.dynamicTest("decode-percolator/$name") {
                val ix = instruction(case)
                val ctx = parseContext(case["context"]?.jsonObject)
                val actual = registry.decode(ix, ctx)
                val encodedActions = ContractJson.encodeToElement(actual.actions)
                val encodedFlags = ContractJson.encodeToElement(actual.flags)
                val expected = case.getValue("expected").jsonObject
                val expectedFlags = case.getValue("expectedFlags").jsonArray
                assertEquals(JsonArray(listOf(expected)), encodedActions, name)
                assertEquals(expectedFlags, encodedFlags, name)
                ContractJson.validate("DecodedAction[]", encodedActions)
                actual.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
                if (expected.getValue("kind").jsonPrimitive.content == "unknown") {
                    assertTrue(actual.flags.any { it.code == RiskCode.V_UNKNOWN_PROGRAM }, name)
                    if (op == 10) {
                        assertNotNull(PercolatorDecoder.decodeRefreshLeg(ix), name)
                    }
                } else {
                    assertTrue(actual.flags.isEmpty(), "Semantic Percolator action should not emit flags: $name")
                    val description = renderer.describe(actual.actions.single())
                    assertTrue(description.title.isNotEmpty(), "Missing title for $name")
                    assertTrue(description.lines.isNotEmpty(), "Missing lines for $name")
                }
            }
        }

    @TestFactory
    fun `all 15 ven04 compiled Percolator vectors match exact contract JSON and flags`(): List<DynamicTest> =
        ven04Cases().map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("decode-percolator/ven04/$name") {
                val ix = instruction(case)
                val ctx = parseContext(case["context"]?.jsonObject)
                val actual = registry.decode(ix, ctx)
                val encodedActions = ContractJson.encodeToElement(actual.actions)
                val encodedFlags = ContractJson.encodeToElement(actual.flags)
                assertEquals(JsonArray(listOf(case.getValue("expected").jsonObject)), encodedActions, name)
                assertEquals(case.getValue("expectedFlags").jsonArray, encodedFlags, name)
                ContractJson.validate("DecodedAction[]", encodedActions)
                actual.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
                val expectedRefresh = case["expectedRefresh"]?.jsonObject
                if (expectedRefresh != null) {
                    val refresh = assertNotNull(PercolatorDecoder.decodeRefreshLeg(ix), name)
                    assertEquals(expectedRefresh.getValue("mode").jsonPrimitive.content, refresh.mode, name)
                    assertEquals(expectedRefresh.getValue("market").jsonPrimitive.content, refresh.market, name)
                    assertEquals(expectedRefresh.getValue("account").jsonPrimitive.content, refresh.account, name)
                    assertEquals(expectedRefresh["owner"]?.jsonPrimitive?.content, refresh.owner, name)
                }
            }
        }

    @TestFactory
    fun `truncated or extended semantic layouts fail closed to unknown`(): List<DynamicTest> =
        cases().filter { it.getValue("expected").jsonObject.getValue("kind").jsonPrimitive.content != "unknown" }
            .map { case ->
                val name = case.getValue("name").jsonPrimitive.content
                val ctx = parseContext(case["context"]?.jsonObject)
                DynamicTest.dynamicTest("bounds/$name") {
                    val ix = instruction(case)
                    val bytes = Base64.getDecoder().decode(ix.dataB64)
                    for (size in bytes.indices) {
                        assertUnknown(ix.copy(dataB64 = b64(bytes.copyOf(size))), context = ctx)
                    }
                    assertUnknown(ix.copy(dataB64 = b64(bytes + byteArrayOf(0))), context = ctx)
                }
            }

    @TestFactory
    fun `dropped required privileges, fixed-account elevation and missing or extra fixed accounts fail closed`(): List<DynamicTest> =
        cases().filter { it.getValue("expected").jsonObject.getValue("kind").jsonPrimitive.content != "unknown" }
            .map { case ->
                val name = case.getValue("name").jsonPrimitive.content
                val op = case.getValue("parameters").jsonObject.getValue("op").jsonPrimitive.int
                val ctx = parseContext(case["context"]?.jsonObject)
                val fixedIndices = when (op) {
                    5 -> setOf(0)
                    6, 7 -> setOf(0, 4, 5, 6)
                    11 -> setOf(0, 1)
                    19 -> emptySet()
                    23 -> setOf(0, 3, 4, 5, 6)
                    else -> emptySet()
                }
                DynamicTest.dynamicTest("accounts/$name") {
                    val ix = instruction(case)
                    for (index in ix.keys.indices) {
                        val key = ix.keys[index]
                        // Dropping any required privilege must fail closed.
                        if (key.isSigner) {
                            val droppedSigner = ix.keys.toMutableList().apply { this[index] = key.copy(isSigner = false) }
                            assertUnknown(ix.copy(keys = droppedSigner), context = ctx)
                        }
                        if (key.isWritable) {
                            val droppedWritable = ix.keys.toMutableList().apply { this[index] = key.copy(isWritable = false) }
                            assertUnknown(ix.copy(keys = droppedWritable), context = ctx)
                        }
                        // Fixed program/state/mint accounts never become signers; fixed readonly never becomes writable.
                        if (index in fixedIndices) {
                            val elevatedSigner = ix.keys.toMutableList().apply { this[index] = key.copy(isSigner = true) }
                            assertUnknown(ix.copy(keys = elevatedSigner), context = ctx)
                            if (!key.isWritable) {
                                val elevatedWritable = ix.keys.toMutableList().apply { this[index] = key.copy(isWritable = true) }
                                assertUnknown(ix.copy(keys = elevatedWritable), context = ctx)
                            }
                        } else if (op == 23 && index >= 7) {
                            // Trailing extra accounts in op 23 may be promoted writable, never signer.
                            val elevatedSigner = ix.keys.toMutableList().apply { this[index] = key.copy(isSigner = true) }
                            assertUnknown(ix.copy(keys = elevatedSigner), context = ctx)
                            val promotedWritable = ix.keys.toMutableList().apply { this[index] = key.copy(isWritable = true) }
                            assertNotEquals("unknown", registry.decode(ix.copy(keys = promotedWritable), ctx).actions.single().kind)
                        }
                    }
                    val requiredCount = if (op == 23) 7 else ix.keys.size
                    for (count in 0 until requiredCount) {
                        assertUnknown(ix.copy(keys = ix.keys.take(count)), context = ctx)
                    }
                    if (op != 23) {
                        val extra = IxKey(Address(Programs.SYSTEM), isSigner = false, isWritable = false)
                        assertUnknown(ix.copy(keys = ix.keys + extra), context = ctx)
                    }
                }
            }

    @Test
    fun `collateral, init, bilateral and matcher reject substituted deployment, market, ATA and duplicate accounts`() {
        val systemKey = Address(Programs.SYSTEM)

        val init = instruction(caseNamed("init_portfolio"))
        assertUnknown(init.copy(keys = init.keys.toMutableList().apply { this[0] = this[0].copy(pubkey = systemKey) }))

        for (name in listOf("deposit_three_usdc", "withdraw_three_usdc")) {
            val ix = instruction(caseNamed(name))
            for (index in listOf(0, 3, 4, 5, 6)) {
                val tampered = ix.keys.toMutableList().apply { this[index] = this[index].copy(pubkey = systemKey) }
                assertUnknown(ix.copy(keys = tampered))
            }
            val otherDeposit = instruction(caseNamed("deposit_from_other_owner"))
            val otherAta = otherDeposit.keys[3].pubkey
            assertNotEquals(ix.keys[3].pubkey, otherAta)
            val wrongAta = ix.keys.toMutableList().apply { this[3] = this[3].copy(pubkey = otherAta) }
            assertUnknown(ix.copy(keys = wrongAta))
        }

        val bilateralCase = caseNamed("bilateral_open")
        val bilateral = instruction(bilateralCase)
        val bilateralCtx = parseContext(bilateralCase["context"]?.jsonObject)
        for (index in listOf(0, 1)) {
            val tampered = bilateral.keys.toMutableList().apply { this[index] = this[index].copy(pubkey = systemKey) }
            assertUnknown(bilateral.copy(keys = tampered), context = bilateralCtx)
        }

        val matcher = instruction(caseNamed("matcher_open_short"))
        for (index in listOf(0, 3, 4, 5, 6)) {
            val tampered = matcher.keys.toMutableList().apply { this[index] = this[index].copy(pubkey = systemKey) }
            assertUnknown(matcher.copy(keys = tampered))
        }
        val dupExtra = matcher.copy(keys = matcher.keys + IxKey(matcher.keys[6].pubkey, isSigner = false, isWritable = false))
        assertUnknown(dupExtra)
        val dupPortfolio = matcher.copy(keys = matcher.keys.toMutableList().apply {
            this[1] = this[1].copy(pubkey = matcher.keys[2].pubkey)
        })
        assertUnknown(dupPortfolio)
        val validExtra = matcher.copy(keys = matcher.keys + IxKey(systemKey, isSigner = false, isWritable = false))
        assertIs<DecodedActionPerpOpen>(registry.decode(validExtra).actions.single())
    }

    @Test
    fun `invalid opcodes, modes, side tags, zero bounds and wrong program ids fail closed`() {
        val bilateralCase = caseNamed("bilateral_open")
        val bilateral = instruction(bilateralCase)
        val bilateralCtx = parseContext(bilateralCase["context"]?.jsonObject)
        val bilateralBytes = Base64.getDecoder().decode(bilateral.dataB64)
        for (mode in listOf(2, 3, 4, 255)) {
            val changed = bilateralBytes.copyOf().also { it[1] = mode.toByte() }
            assertUnknown(bilateral.copy(dataB64 = b64(changed)), context = bilateralCtx)
        }
        for (offset in listOf(2, 10)) {
            val changed = bilateralBytes.copyOf().also { it.fill(0, offset, offset + 8) }
            assertUnknown(bilateral.copy(dataB64 = b64(changed)), context = bilateralCtx)
        }

        val matcher = instruction(caseNamed("matcher_open_short"))
        val matcherBytes = Base64.getDecoder().decode(matcher.dataB64)
        for ((offset, value) in listOf(1 to 0, 1 to 2, 1 to 255, 2 to 2, 2 to 3, 2 to 4, 2 to 255, 3 to 2, 3 to 255)) {
            val changed = matcherBytes.copyOf().also { it[offset] = value.toByte() }
            assertUnknown(matcher.copy(dataB64 = b64(changed)))
        }
        for (offset in listOf(4, 12)) {
            val changed = matcherBytes.copyOf().also { it.fill(0, offset, offset + 8) }
            assertUnknown(matcher.copy(dataB64 = b64(changed)))
        }

        for (op in listOf(0, 1, 2, 3, 4, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 20, 21, 22, 24, 255)) {
            val ix = Ix(Address(PercolatorDecoder.PROGRAM), emptyList(), b64(byteArrayOf(op.toByte())))
            assertUnknown(ix)
        }
        assertUnknown(Ix(Address(PercolatorDecoder.PROGRAM), emptyList(), ""))

        val wrongProgram = matcher.copy(programId = matcher.keys[2].pubkey)
        assertNull(PercolatorDecoder.decode(wrongProgram))
        assertUnknown(wrongProgram, reason = "unregisteredProgram")

        assertFailsWith<IllegalArgumentException> { PercolatorDecoder.decode(matcher.copy(dataB64 = "Ag")) }
        assertFailsWith<IllegalArgumentException> { PercolatorDecoder.decode(matcher.copy(programId = Address("not-base58!"))) }
    }

    @Test
    fun `bilateral ruling b selects vault leg, emits counterparty, and refuses self-trade, squadron counterparty and unverified owners`() {
        val openCase = caseNamed("bilateral_open")
        val params = openCase.getValue("parameters").jsonObject
        val longPortfolio = params.getValue("longPortfolio").jsonPrimitive.content
        val longOwner = params.getValue("longOwner").jsonPrimitive.content
        val shortPortfolio = params.getValue("shortPortfolio").jsonPrimitive.content
        val shortOwner = params.getValue("shortOwner").jsonPrimitive.content
        val openIx = instruction(openCase)

        // Default decode without vault context fails closed with bilateralNoVault.
        assertNull(PercolatorDecoder.decode(openIx))
        assertUnknown(openIx, reason = "bilateralNoVault")

        // Vault owning short leg decodes as short on shortPortfolio with long counterparty.
        val shortCtx = DecodeContext(
            vault = shortOwner,
            percolatorPortfolioOwners = mapOf(longPortfolio to longOwner, shortPortfolio to shortOwner),
            requireVerifiedPortfolioOwners = true,
            squadronKeys = setOf(shortOwner),
        )
        val shortAction = assertIs<DecodedActionPerpOpen>(registry.decode(openIx, shortCtx).actions.single())
        assertEquals(Side.V_short, shortAction.side)
        assertEquals(Address(shortPortfolio), shortAction.account)
        assertEquals(DecodedActionPerpOpenCounterparty(Address(longPortfolio), Side.V_long), shortAction.counterparty)

        // Vault owning long leg decodes as long on longPortfolio with short counterparty.
        val longCtx = shortCtx.copy(vault = longOwner, squadronKeys = setOf(longOwner))
        val longAction = assertIs<DecodedActionPerpOpen>(registry.decode(openIx, longCtx).actions.single())
        assertEquals(Side.V_long, longAction.side)
        assertEquals(Address(longPortfolio), longAction.account)
        assertEquals(DecodedActionPerpOpenCounterparty(Address(shortPortfolio), Side.V_short), longAction.counterparty)

        // Missing or mismatched verified portfolio owner fails closed with bilateralOwnerUnverified.
        assertUnknown(
            openIx,
            reason = "bilateralOwnerUnverified",
            context = DecodeContext(vault = shortOwner, requireVerifiedPortfolioOwners = true),
        )
        assertUnknown(
            openIx,
            reason = "bilateralOwnerUnverified",
            context = shortCtx.copy(percolatorPortfolioOwners = mapOf(longPortfolio to longOwner, shortPortfolio to longOwner)),
        )

        // Vault signing both legs fails closed with bilateralVaultOwnsBothLegs.
        val selfKeys = openIx.keys.toMutableList().apply { this[3] = this[3].copy(pubkey = Address(shortOwner)) }
        assertUnknown(openIx.copy(keys = selfKeys), reason = "bilateralVaultOwnsBothLegs", context = DecodeContext(vault = shortOwner))

        // Unrelated vault fails closed with bilateralVaultOwnsNeitherLeg.
        assertUnknown(openIx, reason = "bilateralVaultOwnsNeitherLeg", context = DecodeContext(vault = PercolatorDecoder.LP))

        // Counterparty owner in squadronKeys fails closed with bilateralSquadronCounterparty.
        assertUnknown(
            openIx,
            reason = "bilateralSquadronCounterparty",
            context = shortCtx.copy(squadronKeys = setOf(shortOwner, longOwner)),
        )

        // Portfolio binary layout parser validates program, size, magic and DEX.
        val portfolioData = ByteArray(PercolatorDecoder.PORTFOLIO_DATA_SIZE).also { buf ->
            ByteBuffer.wrap(buf, 0, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(PercolatorDecoder.PORTFOLIO_MAGIC.toInt())
            Base58.address(PercolatorDecoder.DEX).copyInto(buf, 24)
            Base58.address(shortOwner).copyInto(buf, 56)
        }
        assertEquals(shortOwner, PercolatorDecoder.parsePortfolioOwner(PercolatorDecoder.PROGRAM, false, portfolioData))
        assertNull(PercolatorDecoder.parsePortfolioOwner(PercolatorDecoder.PROGRAM, true, portfolioData))
        assertNull(PercolatorDecoder.parsePortfolioOwner(Programs.SYSTEM, false, portfolioData))
        assertNull(PercolatorDecoder.parsePortfolioOwner(PercolatorDecoder.PROGRAM, false, portfolioData.copyOf(100)))
        assertNull(
            PercolatorDecoder.parsePortfolioOwner(
                PercolatorDecoder.PROGRAM,
                false,
                portfolioData.copyOf().also { it[0] = 0 },
            ),
        )
    }

    @Test
    fun `close account requires rent to authority and expected vault and emits rentRecipient`() {
        val closeOwner = instruction(caseNamed("close_to_owner"))
        val portfolio = closeOwner.keys[0].pubkey
        val vault = closeOwner.keys[1].pubkey
        val recipientA = Address(Base58.encode(ByteArray(32) { 21 }))
        val recipientB = Address(Base58.encode(ByteArray(32) { 22 }))

        fun closeTo(destination: Address) = Ix(
            Address(PercolatorDecoder.PROGRAM),
            listOf(
                IxKey(portfolio, isSigner = false, isWritable = true),
                IxKey(vault, isSigner = true, isWritable = false),
                IxKey(destination, isSigner = false, isWritable = true),
            ),
            "Ew==",
        )

        val decodedA = registry.decode(closeTo(recipientA), DecodeContext(vault = vault.value))
        val decodedB = registry.decode(closeTo(recipientB), DecodeContext(vault = vault.value))
        assertNotEquals(decodedA, decodedB)
        assertEquals(recipientA, assertIs<DecodedActionUnknown>(decodedA.actions.single()).accounts[2].pubkey)
        assertEquals(recipientB, assertIs<DecodedActionUnknown>(decodedB.actions.single()).accounts[2].pubkey)
        assertEquals("closeRentRecipientNotVault", decodedA.flags.single().evidence["reason"])

        assertUnknown(closeOwner, reason = "closeRentRecipientNotVault", context = DecodeContext(vault = recipientA.value))

        val verifiedCtx = DecodeContext(
            vault = vault.value,
            percolatorPortfolioOwners = mapOf(portfolio.value to vault.value),
            requireVerifiedPortfolioOwners = true,
        )
        val ok = assertIs<DecodedActionPerpAccount>(registry.decode(closeTo(vault), verifiedCtx).actions.single())
        assertEquals(DecodedActionPerpAccountOp.V_close, ok.op)
        assertEquals(portfolio, ok.account)
        assertEquals(vault, ok.rentRecipient)
        assertUnknown(
            closeTo(vault),
            reason = "closeOwnerUnverified",
            context = DecodeContext(vault = vault.value, requireVerifiedPortfolioOwners = true),
        )
    }
}
