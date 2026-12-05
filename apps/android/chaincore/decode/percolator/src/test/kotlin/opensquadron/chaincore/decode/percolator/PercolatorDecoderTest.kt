package opensquadron.chaincore.decode.percolator

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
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
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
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
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PercolatorDecoderTest {
    private val loader = VectorLoader()
    private val registry = createDecoderRegistry().registerPercolator()
    private val renderer = WordingRenderer()

    private fun cases(): List<JsonObject> = loader.cases("decode-percolator/ix.json").map { it.jsonObject }

    private fun caseNamed(name: String): JsonObject =
        cases().single { it.getValue("name").jsonPrimitive.content == name }

    private fun instruction(case: JsonObject): Ix =
        ContractJson.codec.decodeFromJsonElement(Ix.serializer(), case.getValue("input"))

    private fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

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

    private fun contextForCase(case: JsonObject): DecodeContext {
        val params = case.getValue("parameters").jsonObject
        val op = params.getValue("op").jsonPrimitive.int
        return if (op == 11) {
            DecodeContext(vault = params.getValue("longOwner").jsonPrimitive.content)
        } else {
            DecodeContext()
        }
    }

    @Test
    fun `manifest pins the decode-percolator vector corpus, seven ops and derived dex vault`() {
        val base = VectorLoader.repositoryRoot().resolve("packages/vectors/out/decode-percolator")
        val manifest = ContractJson.codec.parseToJsonElement(Files.readString(base.resolve("manifest.json"))).jsonObject
        val doc = loader.load("decode-percolator/ix.json")
        assertEquals("vectors-decode-v1", manifest.getValue("format").jsonPrimitive.content)
        assertEquals(PercolatorDecoder.PROGRAM, manifest.getValue("programId").jsonPrimitive.content)
        assertEquals(PercolatorDecoder.PROGRAM, doc.getValue("programId").jsonPrimitive.content)
        val expectedOps = listOf(5, 6, 7, 10, 11, 19, 23)
        val coverage = manifest.getValue("coverage").jsonObject
        assertEquals(expectedOps, coverage.getValue("ops").jsonArray.map { it.jsonPrimitive.int })
        // coverage.cases totals every vector file in the manifest (ix.json plus later files such as ven04.json).
        val fileCases = manifest.getValue("files").jsonObject.values.sumOf { it.jsonObject.getValue("cases").jsonPrimitive.int }
        assertEquals(fileCases, coverage.getValue("cases").jsonPrimitive.int)
        assertEquals(28, cases().size)
        assertEquals(
            expectedOps,
            cases().map { it.getValue("parameters").jsonObject.getValue("op").jsonPrimitive.int }.distinct().sorted(),
        )
        for ((name, entry) in manifest.getValue("files").jsonObject) {
            val bytes = Files.readAllBytes(base.resolve(name))
            val expectedSha = entry.jsonObject.getValue("sha256").jsonPrimitive.content
            assertEquals(expectedSha, MessageDigest.getInstance("SHA-256").digest(bytes).hex(), name)
            assertEquals(entry.jsonObject.getValue("bytes").jsonPrimitive.int, bytes.size, name)
        }
        val depositVault = caseNamed("deposit_three_usdc").getValue("parameters").jsonObject
            .getValue("vault").jsonPrimitive.content
        assertEquals(depositVault, PercolatorDecoder.DEX_VAULT)
    }

    @TestFactory
    fun `all 28 independent decode-percolator vectors match exact contract JSON`(): List<DynamicTest> =
        cases().map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            val params = case.getValue("parameters").jsonObject
            val op = params.getValue("op").jsonPrimitive.int
            DynamicTest.dynamicTest("decode-percolator/$name") {
                val ix = instruction(case)
                // AND-05: third-party rent destination on close fails closed to unknown so the recipient is preserved.
                if (name == "close_to_other_recipient") {
                    assertUnknown(ix)
                    assertUnknown(ix, context = DecodeContext(vault = params.getValue("authority").jsonPrimitive.content))
                    return@dynamicTest
                }
                // AND-04: bilateral trades without vault context must refuse instead of assuming the long leg.
                if (op == 11) {
                    assertUnknown(ix)
                }
                val ctx = contextForCase(case)
                val actual = registry.decode(ix, ctx)
                val encoded = ContractJson.encodeToElement(actual.actions)
                val expected = case.getValue("expected").jsonObject
                assertEquals(JsonArray(listOf(expected)), encoded)
                ContractJson.validate("DecodedAction[]", encoded)
                actual.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
                if (expected.getValue("kind").jsonPrimitive.content == "unknown") {
                    assertUnknown(ix, context = ctx)
                } else {
                    assertTrue(actual.flags.isEmpty(), "Semantic Percolator action should not emit flags: $name")
                    val description = renderer.describe(actual.actions.single())
                    assertTrue(description.title.isNotEmpty(), "Missing title for $name")
                    assertTrue(description.lines.isNotEmpty(), "Missing lines for $name")
                }
            }
        }

    @TestFactory
    fun `truncated or extended semantic layouts fail closed to unknown`(): List<DynamicTest> =
        cases().filter {
            val name = it.getValue("name").jsonPrimitive.content
            name != "close_to_other_recipient" &&
                it.getValue("expected").jsonObject.getValue("kind").jsonPrimitive.content != "unknown"
        }
            .map { case ->
                val name = case.getValue("name").jsonPrimitive.content
                val ctx = contextForCase(case)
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
    fun `altered privileges and missing or extra fixed accounts fail closed to unknown`(): List<DynamicTest> =
        cases().filter {
            val name = it.getValue("name").jsonPrimitive.content
            name != "close_to_other_recipient" &&
                it.getValue("expected").jsonObject.getValue("kind").jsonPrimitive.content != "unknown"
        }
            .map { case ->
                val name = case.getValue("name").jsonPrimitive.content
                val op = case.getValue("parameters").jsonObject.getValue("op").jsonPrimitive.int
                val ctx = contextForCase(case)
                DynamicTest.dynamicTest("accounts/$name") {
                    val ix = instruction(case)
                    for (index in ix.keys.indices) {
                        val flippedSigner = ix.keys.toMutableList().apply {
                            this[index] = this[index].copy(isSigner = !this[index].isSigner)
                        }
                        assertUnknown(ix.copy(keys = flippedSigner), context = ctx)

                        val flippedWritable = ix.keys.toMutableList().apply {
                            this[index] = this[index].copy(isWritable = !this[index].isWritable)
                        }
                        assertUnknown(ix.copy(keys = flippedWritable), context = ctx)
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
            // Substituting dex, authority ATA, USDC mint, dex vault or token program must fail closed.
            for (index in listOf(0, 3, 4, 5, 6)) {
                val tampered = ix.keys.toMutableList().apply { this[index] = this[index].copy(pubkey = systemKey) }
                assertUnknown(ix.copy(keys = tampered))
            }
            // Substituting another owner's ATA into keys[3] (withdrawal drain attack) must fail closed.
            val otherDeposit = instruction(caseNamed("deposit_from_other_owner"))
            val otherAta = otherDeposit.keys[3].pubkey
            assertNotEquals(ix.keys[3].pubkey, otherAta)
            val wrongAta = ix.keys.toMutableList().apply { this[3] = this[3].copy(pubkey = otherAta) }
            assertUnknown(ix.copy(keys = wrongAta))
        }

        val bilateralCase = caseNamed("bilateral_open")
        val bilateral = instruction(bilateralCase)
        val bilateralCtx = contextForCase(bilateralCase)
        for (index in listOf(0, 1)) {
            val tampered = bilateral.keys.toMutableList().apply { this[index] = this[index].copy(pubkey = systemKey) }
            assertUnknown(bilateral.copy(keys = tampered), context = bilateralCtx)
        }

        val matcher = instruction(caseNamed("matcher_open_short"))
        for (index in listOf(0, 3, 4, 5, 6)) {
            val tampered = matcher.keys.toMutableList().apply { this[index] = this[index].copy(pubkey = systemKey) }
            assertUnknown(matcher.copy(keys = tampered))
        }
        // Duplicating any account in op 23 (including trailing extraAccounts) must fail closed.
        val dupExtra = matcher.copy(keys = matcher.keys + IxKey(matcher.keys[6].pubkey, isSigner = false, isWritable = false))
        assertUnknown(dupExtra)
        val dupPortfolio = matcher.copy(keys = matcher.keys.toMutableList().apply {
            this[1] = this[1].copy(pubkey = matcher.keys[2].pubkey)
        })
        assertUnknown(dupPortfolio)
        // Adding a distinct readonly extra account stays valid.
        val validExtra = matcher.copy(keys = matcher.keys + IxKey(systemKey, isSigner = false, isWritable = false))
        assertIs<DecodedActionPerpOpen>(registry.decode(validExtra).actions.single())
    }

    @Test
    fun `invalid opcodes, modes, side tags, zero bounds and wrong program ids fail closed`() {
        val bilateralCase = caseNamed("bilateral_open")
        val bilateral = instruction(bilateralCase)
        val bilateralCtx = contextForCase(bilateralCase)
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

        // Unsupported Percolator ops (including SetPortfolioMatcher op 22 and Liquidate op 12) remain unknown.
        for (op in listOf(0, 1, 2, 3, 4, 8, 9, 10, 12, 13, 14, 15, 16, 17, 18, 20, 21, 22, 24, 255)) {
            val ix = Ix(Address(PercolatorDecoder.PROGRAM), emptyList(), b64(byteArrayOf(op.toByte())))
            assertUnknown(ix)
        }
        assertUnknown(Ix(Address(PercolatorDecoder.PROGRAM), emptyList(), ""))

        // Wrong program ID never decodes as Percolator, directly or through a registry.
        val wrongProgram = matcher.copy(programId = matcher.keys[2].pubkey)
        assertNull(PercolatorDecoder.decode(wrongProgram))
        assertUnknown(wrongProgram, reason = "unregisteredProgram")

        // Malformed envelope throws rather than inventing raw bytes.
        assertFailsWith<IllegalArgumentException> { PercolatorDecoder.decode(matcher.copy(dataB64 = "Ag")) }
        assertFailsWith<IllegalArgumentException> { PercolatorDecoder.decode(matcher.copy(programId = Address("not-base58!"))) }
    }

    @Test
    fun `bilateral perspective projects onto the vault side without affecting matcher trades`() {
        val openCase = caseNamed("bilateral_open")
        val closeCase = caseNamed("bilateral_close")
        val params = openCase.getValue("parameters").jsonObject
        val longPortfolio = params.getValue("longPortfolio").jsonPrimitive.content
        val shortPortfolio = params.getValue("shortPortfolio").jsonPrimitive.content
        val openIx = instruction(openCase)
        val closeIx = instruction(closeCase)

        // Counterparty sits on the long side -> vault views the short side and short portfolio.
        val shortView = createDecoderRegistry().registerPercolator(longPortfolio)
        val openShort = assertIs<DecodedActionPerpOpen>(shortView.decode(openIx).actions.single())
        assertEquals(Side.V_short, openShort.side)
        assertEquals(Address(shortPortfolio), openShort.account)
        val closeShort = assertIs<DecodedActionPerpClose>(shortView.decode(closeIx).actions.single())
        assertEquals(Side.V_short, closeShort.side)
        assertEquals(Address(shortPortfolio), closeShort.account)

        // Counterparty sits on the short side -> vault views the long side and long portfolio.
        val longView = createDecoderRegistry().registerPercolator(shortPortfolio)
        val openLong = assertIs<DecodedActionPerpOpen>(longView.decode(openIx).actions.single())
        assertEquals(Side.V_long, openLong.side)
        assertEquals(Address(longPortfolio), openLong.account)

        // Unrelated counterparty fails closed to unknown.
        val unrelated = createDecoderRegistry().registerPercolator(PercolatorDecoder.LP)
        assertUnknown(openIx, target = unrelated)

        // Aliased bilateral trade where both portfolios equal counterparty fails closed.
        val aliasedKeys = openIx.keys.toMutableList().apply { this[4] = this[4].copy(pubkey = Address(longPortfolio)) }
        assertUnknown(openIx.copy(keys = aliasedKeys), target = shortView)

        // Matcher trades keep their own taker side even when bilateral counterparty is configured.
        val matcherIx = instruction(caseNamed("matcher_open_short"))
        val matcherAction = assertIs<DecodedActionPerpOpen>(shortView.decode(matcherIx).actions.single())
        assertEquals(Side.V_short, matcherAction.side)
        assertEquals(matcherIx.keys[1].pubkey, matcherAction.account)

        assertFailsWith<IllegalArgumentException> { PercolatorDecoder.bilateral("not-valid-base58") }
    }

    @Test
    fun `registration rules, third-party close preservation and wording match the product contract`() {
        val baseRegistry = createDecoderRegistry()
        val initIx = instruction(caseNamed("init_portfolio"))
        assertUnknown(initIx, target = baseRegistry, reason = "unregisteredProgram")
        assertFailsWith<IllegalArgumentException> { registry.registerPercolator() }

        // Close with third-party rent destination fails closed to unknown so keys[2] is preserved.
        val closeOther = instruction(caseNamed("close_to_other_recipient"))
        assertNotEquals(closeOther.keys[1].pubkey, closeOther.keys[2].pubkey)
        assertTrue(closeOther.keys[2].isWritable)
        assertUnknown(closeOther)

        // Close returning rent to authority (and expected vault) decodes cleanly.
        val closeOwner = instruction(caseNamed("close_to_owner"))
        val closeAction = assertIs<DecodedActionPerpAccount>(
            registry.decode(closeOwner, DecodeContext(vault = closeOwner.keys[1].pubkey.value)).actions.single(),
        )
        assertEquals(DecodedActionPerpAccountOp.V_close, closeAction.op)
        assertEquals(closeOwner.keys[0].pubkey, closeAction.account)

        // Verify wording titles and lines for every semantic Percolator action kind.
        val openText = renderer.describe(registry.decode(instruction(caseNamed("matcher_open_short"))).actions.single())
        assertEquals("Open a short BTC position on Percolator", openText.title)
        assertEquals(
            listOf(
                "Size 0.0001 BTC",
                "Limit price 49670.418 USD",
                "Fills in the same step.",
                "Account 8L7S8A6CjA2SwUGiqsRN2414rC7GuQuTD2mS9Gb2sE9A",
            ),
            openText.lines,
        )

        val closeLongText = renderer.describe(registry.decode(instruction(caseNamed("matcher_close_long"))).actions.single())
        assertEquals("Close a long BTC position on Percolator", closeLongText.title)
        assertTrue(closeLongText.lines.contains("Fills in the same step."))

        val depositAction = assertIs<DecodedActionPerpCollateral>(
            registry.decode(instruction(caseNamed("deposit_three_usdc"))).actions.single(),
        )
        assertEquals(DecodedActionPerpCollateralDirection.V_deposit, depositAction.direction)
        val depositText = renderer.describe(depositAction)
        assertEquals("Add 3 USDC to the Percolator account", depositText.title)
        assertEquals(
            listOf(
                "Amount 3 USDC",
                "The money leaves the vault and backs your positions.",
                "Account 8L7S8A6CjA2SwUGiqsRN2414rC7GuQuTD2mS9Gb2sE9A",
            ),
            depositText.lines,
        )

        val withdrawText = renderer.describe(registry.decode(instruction(caseNamed("withdraw_three_usdc"))).actions.single())
        assertEquals("Take 3 USDC out of the Percolator account", withdrawText.title)
        assertTrue(withdrawText.lines.contains("The money returns to the vault."))

        val createText = renderer.describe(registry.decode(initIx).actions.single())
        assertEquals("Open a Percolator account", createText.title)

        val closeText = renderer.describe(closeAction)
        assertEquals("Close a Percolator account", closeText.title)
        assertFalse(closeText.lines.isEmpty())
    }

    @Test
    fun `stored message with lookup-table loaded Percolator program id decodes end to end`() {
        val ix = instruction(caseNamed("matcher_eth_precision"))
        val dataBytes = Base64.getDecoder().decode(ix.dataB64).map { it.toInt() and 0xff }
        // Static accounts: [0] signer readonly (taker), [1] writable nonsigner (takerPortfolio).
        // Lookup table writable: [2] DEX, [3] LP, [4] MATCHER_CONTEXT, [5] ETH market.
        // Lookup table readonly: [6] MATCHER, [7] Percolator program ID.
        val tableKey = AddressLookupTable(
            key = PercolatorDecoder.USDC_MINT,
            addresses = listOf(
                PercolatorDecoder.DEX,
                PercolatorDecoder.LP,
                PercolatorDecoder.MATCHER_CONTEXT,
                ix.keys[6].pubkey.value,
                PercolatorDecoder.MATCHER,
                PercolatorDecoder.PROGRAM,
            ),
        )
        val message = StoredMessage(
            numSigners = 1,
            numWritableSigners = 0,
            numWritableNonSigners = 1,
            accountKeys = listOf(ix.keys[2].pubkey.value, ix.keys[1].pubkey.value),
            instructions = listOf(
                StoredInstruction(
                    programIdIndex = 7,
                    accountIndexes = listOf(2, 1, 0, 3, 6, 4, 5),
                    data = dataBytes,
                ),
            ),
            addressTableLookups = listOf(
                StoredAddressTableLookup(
                    accountKey = tableKey.key,
                    writableIndexes = listOf(0, 1, 2, 3),
                    readonlyIndexes = listOf(4, 5),
                ),
            ),
        )
        val decompiled = StoredMessages.decompile(message, listOf(tableKey))
        val decoded = registry.decodeAll(decompiled)
        assertTrue(decoded.flags.isEmpty())
        val expected = caseNamed("matcher_eth_precision").getValue("expected")
        assertEquals(JsonArray(listOf(expected)), ContractJson.encodeToElement(decoded.actions))
    }

    @Test
    fun `bilateral vault perspective selects vault leg and enforces verified portfolio ownership`() {
        val openCase = caseNamed("bilateral_open")
        val params = openCase.getValue("parameters").jsonObject
        val longPortfolio = params.getValue("longPortfolio").jsonPrimitive.content
        val longOwner = params.getValue("longOwner").jsonPrimitive.content
        val shortPortfolio = params.getValue("shortPortfolio").jsonPrimitive.content
        val shortOwner = params.getValue("shortOwner").jsonPrimitive.content
        val openIx = instruction(openCase)

        // Default decode without vault context fails closed instead of defaulting to long.
        assertNull(PercolatorDecoder.decode(openIx))
        assertUnknown(openIx)

        // Vault owning short leg decodes as short on shortPortfolio.
        val shortCtx = DecodeContext(
            vault = shortOwner,
            percolatorPortfolioOwners = mapOf(longPortfolio to longOwner, shortPortfolio to shortOwner),
            requireVerifiedPortfolioOwners = true,
        )
        val shortAction = assertIs<DecodedActionPerpOpen>(registry.decode(openIx, shortCtx).actions.single())
        assertEquals(Side.V_short, shortAction.side)
        assertEquals(Address(shortPortfolio), shortAction.account)

        // Vault owning long leg decodes as long on longPortfolio.
        val longCtx = shortCtx.copy(vault = longOwner)
        val longAction = assertIs<DecodedActionPerpOpen>(registry.decode(openIx, longCtx).actions.single())
        assertEquals(Side.V_long, longAction.side)
        assertEquals(Address(longPortfolio), longAction.account)

        // Missing or mismatched verified portfolio owner fails closed.
        assertUnknown(openIx, context = DecodeContext(vault = shortOwner, requireVerifiedPortfolioOwners = true))
        assertUnknown(
            openIx,
            context = shortCtx.copy(percolatorPortfolioOwners = mapOf(longPortfolio to longOwner, shortPortfolio to longOwner)),
        )

        // Ambiguous self-trade where vault signs both legs fails closed.
        val selfKeys = openIx.keys.toMutableList().apply { this[3] = this[3].copy(pubkey = Address(shortOwner)) }
        assertUnknown(openIx.copy(keys = selfKeys), context = DecodeContext(vault = shortOwner))

        // Unrelated vault fails closed.
        assertUnknown(openIx, context = DecodeContext(vault = PercolatorDecoder.LP))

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
    fun `close account requires rent to authority and expected vault and preserves third-party recipients`() {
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

        // When rent returns to a non-vault authority, vault context rejects it.
        assertUnknown(closeOwner, context = DecodeContext(vault = recipientA.value))

        // When rent returns to the expected vault and portfolio ownership is verified, close decodes cleanly.
        val verifiedCtx = DecodeContext(
            vault = vault.value,
            percolatorPortfolioOwners = mapOf(portfolio.value to vault.value),
            requireVerifiedPortfolioOwners = true,
        )
        val ok = assertIs<DecodedActionPerpAccount>(registry.decode(closeTo(vault), verifiedCtx).actions.single())
        assertEquals(DecodedActionPerpAccountOp.V_close, ok.op)
        assertEquals(portfolio, ok.account)
        // Missing verified ownership fails closed when required.
        assertUnknown(closeTo(vault), context = DecodeContext(vault = vault.value, requireVerifiedPortfolioOwners = true))
    }
}
