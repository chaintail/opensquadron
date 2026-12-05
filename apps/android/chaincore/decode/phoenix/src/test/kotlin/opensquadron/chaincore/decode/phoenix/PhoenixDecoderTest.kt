package opensquadron.chaincore.decode.phoenix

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
import opensquadron.chaincore.model.AssetMint
import opensquadron.chaincore.model.AssetRef
import opensquadron.chaincore.model.ContractJson
import opensquadron.chaincore.model.DecodedActionComputeBudget
import opensquadron.chaincore.model.DecodedActionMemo
import opensquadron.chaincore.model.DecodedActionPerpClose
import opensquadron.chaincore.model.DecodedActionPerpCollateral
import opensquadron.chaincore.model.DecodedActionPerpCollateralDirection
import opensquadron.chaincore.model.DecodedActionPerpOpen
import opensquadron.chaincore.model.DecodedActionTokenAccountCreate
import opensquadron.chaincore.model.DecodedActionTokenAuthority
import opensquadron.chaincore.model.DecodedActionTokenAuthorityOp
import opensquadron.chaincore.model.DecodedActionUnknown
import opensquadron.chaincore.model.Ix
import opensquadron.chaincore.model.IxKey
import opensquadron.chaincore.model.RiskCode
import opensquadron.chaincore.model.Severity
import opensquadron.chaincore.model.SimReason
import opensquadron.chaincore.model.VenueId
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.wire.AddressLookupTable
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PhoenixDecoderTest {
    private val loader = VectorLoader()
    private val registry = createDecoderRegistry().registerPhoenix()
    private val renderer = WordingRenderer()

    private val vectorDir = VectorLoader.repositoryRoot().resolve("packages/vectors/out/decode-phoenix")

    private fun ixCases(): List<JsonObject> = loader.cases("decode-phoenix/ix.json").map { it.jsonObject }

    private fun ixCaseNamed(name: String): JsonObject =
        ixCases().single { it.getValue("name").jsonPrimitive.content == name }

    private fun sequenceDoc(): JsonObject =
        ContractJson.codec.parseToJsonElement(Files.readString(vectorDir.resolve("withdraw-approval.json"))).jsonObject

    private fun sequenceCases(): List<JsonObject> =
        sequenceDoc().getValue("cases").jsonArray.map { it.jsonObject }

    private fun ven07Doc(): JsonObject =
        ContractJson.codec.parseToJsonElement(Files.readString(vectorDir.resolve("ven07.json"))).jsonObject

    private fun ven07Cases(): List<JsonObject> =
        ven07Doc().getValue("cases").jsonArray.map { it.jsonObject }

    private fun ven07Messages(): List<JsonObject> =
        ven07Doc().getValue("storedMessages").jsonArray.map { it.jsonObject }

    private fun hexBytes(hex: String): ByteArray {
        require(hex.length % 2 == 0) { "Odd hex string length" }
        return ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    private fun instruction(case: JsonObject): Ix =
        ContractJson.codec.decodeFromJsonElement(Ix.serializer(), case.getValue("input"))

    private fun instructions(case: JsonObject): List<Ix> =
        case.getValue("inputs").jsonArray.map { ContractJson.codec.decodeFromJsonElement(Ix.serializer(), it) }

    private fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 0xff) }

    private fun b64(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

    private fun decodeB64(text: String): ByteArray = Base64.getDecoder().decode(text)

    private fun u64LeBytes(value: Long): ByteArray =
        ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(value).array()

    private fun assertUnknown(
        ix: Ix,
        target: DecoderRegistry = registry,
        reason: String = "unsupportedOrMalformedInstruction",
    ) {
        val result = target.decode(ix)
        val raw = assertIs<DecodedActionUnknown>(result.actions.single())
        assertEquals(ix.programId, raw.programId)
        assertEquals(ix.keys, raw.accounts)
        assertEquals(decodeB64(ix.dataB64).hex(), raw.dataHex)
        val flag = result.flags.single()
        assertEquals(RiskCode.V_UNKNOWN_PROGRAM, flag.code)
        assertEquals(Severity.V_danger, flag.severity)
        assertEquals(ix.programId.value, flag.evidence["programId"])
        assertEquals(reason, flag.evidence["reason"])
    }

    private fun assertSingleUnknown(ix: Ix, reason: String = "unsupportedOrMalformedInstruction") {
        val result = PhoenixDecoder.decodeInstruction(ix)
        val raw = assertIs<DecodedActionUnknown>(result.actions.single())
        assertEquals(ix.programId, raw.programId)
        assertEquals(ix.keys, raw.accounts)
        assertEquals(decodeB64(ix.dataB64).hex(), raw.dataHex)
        val flag = result.flags.single()
        assertEquals(RiskCode.V_UNKNOWN_PROGRAM, flag.code)
        assertEquals(Severity.V_danger, flag.severity)
        assertEquals(ix.programId.value, flag.evidence["programId"])
        assertEquals(reason, flag.evidence["reason"])
    }

    @Test
    fun `manifest pins the decode-phoenix vector corpus, hashes and derived PDAs`() {
        val manifest = ContractJson.codec.parseToJsonElement(Files.readString(vectorDir.resolve("manifest.json"))).jsonObject
        val ixDoc = loader.load("decode-phoenix/ix.json")
        val seqDoc = sequenceDoc()

        assertEquals("vectors-decode-v1", manifest.getValue("format").jsonPrimitive.content)
        assertEquals("vectors-decode-sequence-v1", seqDoc.getValue("format").jsonPrimitive.content)
        assertEquals(PhoenixDecoder.ETERNAL_PROGRAM, manifest.getValue("programId").jsonPrimitive.content)
        assertEquals(PhoenixDecoder.EMBER_PROGRAM, manifest.getValue("emberProgramId").jsonPrimitive.content)
        assertEquals(PhoenixDecoder.EMBER_STATE, manifest.getValue("emberState").jsonPrimitive.content)
        assertEquals(PhoenixDecoder.ETERNAL_PROGRAM, ixDoc.getValue("programId").jsonPrimitive.content)
        assertEquals(PhoenixDecoder.EMBER_PROGRAM, ixDoc.getValue("emberProgramId").jsonPrimitive.content)
        assertEquals(PhoenixDecoder.EMBER_STATE, ixDoc.getValue("emberState").jsonPrimitive.content)

        val coverage = manifest.getValue("coverage").jsonObject
        assertEquals(listOf("SOL", "BTC", "ETH"), coverage.getValue("symbols").jsonArray.map { it.jsonPrimitive.content })
        assertEquals(40, coverage.getValue("singleCases").jsonPrimitive.int)
        assertEquals(6, coverage.getValue("sequenceCases").jsonPrimitive.int)
        assertEquals(40, ixCases().size)
        assertEquals(6, sequenceCases().size)
        assertEquals(10, ven07Cases().size)
        assertEquals(8, ven07Messages().size)

        for ((name, entry) in manifest.getValue("files").jsonObject) {
            val bytes = Files.readAllBytes(vectorDir.resolve(name))
            val expectedSha = entry.jsonObject.getValue("sha256").jsonPrimitive.content
            assertEquals(expectedSha, MessageDigest.getInstance("SHA-256").digest(bytes).hex(), name)
            assertEquals(entry.jsonObject.getValue("bytes").jsonPrimitive.int, bytes.size, name)
        }

        // Verify derived PDAs match the golden corpus context and multi-arena vectors.
        val ctx = ixDoc.getValue("context").jsonObject
        assertEquals(PhoenixDecoder.CANONICAL_MINT, ctx.getValue("canonicalMint").jsonPrimitive.content)
        val solOpen = instruction(ixCaseNamed("sol_short_open_x1b"))
        val vault = solOpen.keys[3].pubkey.value
        assertEquals(ctx.getValue("traderPda").jsonPrimitive.content, PhoenixDecoder.traderAddress(vault, 0, 0))
        assertEquals(solOpen.keys.last().pubkey.value, PhoenixDecoder.MARKET_PINS.getValue("SOL").spline)
        assertEquals(instruction(ixCaseNamed("btc_long_open")).keys.last().pubkey.value, PhoenixDecoder.MARKET_PINS.getValue("BTC").spline)
        assertEquals(instruction(ixCaseNamed("eth_long_close")).keys.last().pubkey.value, PhoenixDecoder.MARKET_PINS.getValue("ETH").spline)

        val multiArena = instruction(ixCaseNamed("deposit_funds_multi_arena"))
        assertEquals(PhoenixDecoder.GTI_HEADER, multiArena.keys[8].pubkey.value)
        assertEquals(PhoenixDecoder.arenaAddress(PhoenixDecoder.ArenaKind.GTI, 1), multiArena.keys[9].pubkey.value)
        assertEquals(PhoenixDecoder.ATB_HEADER, multiArena.keys[10].pubkey.value)
        assertEquals(PhoenixDecoder.arenaAddress(PhoenixDecoder.ArenaKind.ATB, 1), multiArena.keys[11].pubkey.value)
    }

    @TestFactory
    fun `all 40 independent decode-phoenix single-instruction vectors match exact contract JSON`(): List<DynamicTest> =
        ixCases().map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("decode-phoenix/ix/$name") {
                val ix = instruction(case)
                val expectedAction = case.getValue("expected").jsonObject
                val expectedFlags = case.getValue("expectedFlags").jsonArray

                // 1. Direct single-instruction Phoenix decoder matches every vector identically to TypeScript.
                val actual = PhoenixDecoder.decodeInstruction(ix)
                val encodedActions = ContractJson.encodeToElement(actual.actions)
                val encodedFlags = ContractJson.encodeToElement(actual.flags)
                assertEquals(JsonArray(listOf(expectedAction)), encodedActions, "actions mismatch: $name")
                assertEquals(expectedFlags, encodedFlags, "flags mismatch: $name")
                ContractJson.validate("DecodedAction[]", encodedActions)
                actual.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }

                // 2. Registry decoding matches all Eternal, Ember, ATA and flagged Token vectors.
                val isPinnedSingleApprove = name == "approve_ember_state_x1b" || name == "approve_ember_state_u64_max"
                if (!isPinnedSingleApprove) {
                    val regResult = registry.decode(ix)
                    assertEquals(JsonArray(listOf(expectedAction)), ContractJson.encodeToElement(regResult.actions), "registry actions: $name")
                    assertEquals(expectedFlags, ContractJson.encodeToElement(regResult.flags), "registry flags: $name")
                } else {
                    // Standalone approval on DecoderRegistry remains conservative and raises TOKEN_DELEGATE_OR_CLOSE
                    // until collapsed inside a verified withdrawal sequence via decodeAllWithPhoenix.
                    val regResult = registry.decode(ix)
                    assertIs<DecodedActionTokenAuthority>(regResult.actions.single())
                    assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), regResult.flags.map { it.code })
                }

                // 3. Semantic actions render cleanly through the shared wording table.
                if (expectedAction.getValue("kind").jsonPrimitive.content != "unknown") {
                    val description = renderer.describe(actual.actions.single())
                    assertTrue(description.title.isNotEmpty(), "Missing title for $name")
                    assertTrue(description.lines.isNotEmpty(), "Missing lines for $name")
                }
            }
        }

    @TestFactory
    fun `all 6 decode-phoenix sequence vectors match exact contract JSON in standalone and registry modes`(): List<DynamicTest> =
        sequenceCases().map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("decode-phoenix/seq/$name") {
                val ixs = instructions(case)
                val expectedActions = case.getValue("expectedActions").jsonArray
                val expectedFlags = case.getValue("expectedFlags").jsonArray

                for ((mode, result) in listOf(
                    "standalone" to PhoenixDecoder.decodeInstructions(ixs),
                    "registry" to registry.decodeAllWithPhoenix(ixs),
                )) {
                    val encodedActions = ContractJson.encodeToElement(result.actions)
                    val encodedFlags = ContractJson.encodeToElement(result.flags)
                    assertEquals(expectedActions, encodedActions, "$mode actions mismatch: $name")
                    assertEquals(expectedFlags, encodedFlags, "$mode flags mismatch: $name")
                    ContractJson.validate("DecodedAction[]", encodedActions)
                    result.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
                    result.actions.forEach { action ->
                        val desc = renderer.describe(action)
                        assertTrue(desc.title.isNotEmpty(), "Missing title for $name/$mode")
                    }
                }
            }
        }

    @TestFactory
    fun `all 10 ven07 compiled Phoenix single-instruction vectors match exact contract JSON`(): List<DynamicTest> =
        ven07Cases().map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("decode-phoenix/ven07/$name") {
                val ix = instruction(case)
                val expectedAction = case.getValue("expected").jsonObject
                val expectedFlags = case.getValue("expectedFlags").jsonArray

                val actual = PhoenixDecoder.decodeInstruction(ix)
                val encodedActions = ContractJson.encodeToElement(actual.actions)
                val encodedFlags = ContractJson.encodeToElement(actual.flags)
                assertEquals(JsonArray(listOf(expectedAction)), encodedActions, "actions mismatch: $name")
                assertEquals(expectedFlags, encodedFlags, "flags mismatch: $name")
                ContractJson.validate("DecodedAction[]", encodedActions)
                actual.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }

                val isPinnedSingleApprove =
                    name == "ven07_withdraw_approve_ember" || name == "ven07_withdraw_approve_checked_ember"
                val regResult = registry.decode(ix)
                if (!isPinnedSingleApprove) {
                    assertEquals(JsonArray(listOf(expectedAction)), ContractJson.encodeToElement(regResult.actions), "registry actions: $name")
                    assertEquals(expectedFlags, ContractJson.encodeToElement(regResult.flags), "registry flags: $name")
                } else {
                    assertIs<DecodedActionTokenAuthority>(regResult.actions.single())
                    assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), regResult.flags.map { it.code })
                }
            }
        }

    @TestFactory
    fun `all 8 ven07 compiled Squads stored messages decode directly through StoredMessages`(): List<DynamicTest> =
        ven07Messages().map { msg ->
            val name = msg.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("decode-phoenix/ven07-msg/$name") {
                val bytes = hexBytes(msg.getValue("compactHex").jsonPrimitive.content)
                val encoding = if (msg.getValue("encoding").jsonPrimitive.content == "compact") {
                    StoredMessages.Encoding.COMPACT
                } else {
                    StoredMessages.Encoding.BORSH
                }
                val ixs = StoredMessages.decompile(bytes, encoding = encoding)
                assertEquals(instructions(msg), ixs, "decompiled inputs mismatch: $name")
                val expectedActions = msg.getValue("expectedActions").jsonArray
                val expectedFlags = msg.getValue("expectedFlags").jsonArray

                for ((mode, result) in listOf(
                    "standalone" to PhoenixDecoder.decodeInstructions(ixs),
                    "registry" to registry.decodeAllWithPhoenix(ixs),
                )) {
                    val encodedActions = ContractJson.encodeToElement(result.actions)
                    val encodedFlags = ContractJson.encodeToElement(result.flags)
                    assertEquals(expectedActions, encodedActions, "$mode actions mismatch: $name")
                    assertEquals(expectedFlags, encodedFlags, "$mode flags mismatch: $name")
                    ContractJson.validate("DecodedAction[]", encodedActions)
                    result.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
                }
            }
        }

    @TestFactory
    fun `truncated or extended semantic Eternal and Ember layouts fail closed to unknown`(): List<DynamicTest> =
        ixCases().filter { case ->
            val ix = instruction(case)
            val kind = case.getValue("expected").jsonObject.getValue("kind").jsonPrimitive.content
            kind != "unknown" && (ix.programId.value == PhoenixDecoder.ETERNAL_PROGRAM || ix.programId.value == PhoenixDecoder.EMBER_PROGRAM)
        }.map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("bounds/$name") {
                val ix = instruction(case)
                val bytes = decodeB64(ix.dataB64)
                for (size in bytes.indices) {
                    val truncated = ix.copy(dataB64 = b64(bytes.copyOf(size)))
                    assertUnknown(truncated)
                    assertSingleUnknown(truncated)
                }
                val extended = ix.copy(dataB64 = b64(bytes + byteArrayOf(0)))
                assertUnknown(extended)
                assertSingleUnknown(extended)
            }
        }

    @TestFactory
    fun `altered privileges, missing or extra accounts and substituted fixed keys fail closed to unknown`(): List<DynamicTest> {
        val targetNames = listOf(
            "ember_deposit_five_usdc",
            "ember_withdraw_x1b",
            "deposit_funds_five_usdc",
            "deposit_funds_multi_arena",
            "withdraw_funds_x1b",
            "withdraw_funds_multi_arena",
            "sol_short_open_x1b",
            "sol_short_close_x1b",
            "btc_long_open",
            "eth_long_close",
            "sol_market_order_above_2p53",
            "sol_market_order_multi_arena",
        )
        val systemKey = Address(Programs.SYSTEM)
        val vault = instruction(ixCaseNamed("sol_short_open_x1b")).keys[3].pubkey
        val traderPda = instruction(ixCaseNamed("sol_short_open_x1b")).keys[4].pubkey

        return targetNames.map { name ->
            DynamicTest.dynamicTest("accounts/$name") {
                val ix = instruction(ixCaseNamed(name))
                val ownerIndex = if (ix.programId.value == PhoenixDecoder.EMBER_PROGRAM) 0 else 3
                val baseline = registry.decode(ix)
                for (index in ix.keys.indices) {
                    val flippedSigner = ix.keys.toMutableList().apply {
                        this[index] = this[index].copy(isSigner = !this[index].isSigner)
                    }
                    assertUnknown(ix.copy(keys = flippedSigner))

                    val flippedWritable = ix.keys.toMutableList().apply {
                        this[index] = this[index].copy(isWritable = !this[index].isWritable)
                    }
                    if (index == ownerIndex) {
                        // Compiled Squads messages promote the vault signer to writable (payerKey).
                        assertEquals(baseline, registry.decode(ix.copy(keys = flippedWritable)))
                    } else {
                        assertUnknown(ix.copy(keys = flippedWritable))
                    }

                    if (ix.keys[index].pubkey != vault && ix.keys[index].pubkey != traderPda) {
                        val substituted = ix.keys.toMutableList().apply {
                            this[index] = this[index].copy(pubkey = systemKey)
                        }
                        assertUnknown(ix.copy(keys = substituted))
                    }
                }
                // Dropping any required account fails closed.
                val minRequired = when {
                    ix.programId.value == PhoenixDecoder.EMBER_PROGRAM -> 8
                    name.startsWith("withdraw_funds") -> 12
                    else -> 10
                }
                for (count in 0 until minRequired) {
                    assertUnknown(ix.copy(keys = ix.keys.take(count)))
                }
                // Trailing unexpected account fails closed.
                assertUnknown(ix.copy(keys = ix.keys + IxKey(systemKey, isSigner = false, isWritable = false)))
            }
        }
    }

    @Test
    fun `ApproveChecked (tag 13) and zero-amount or malformed approvals obey pinned Ember vs TOKEN_DELEGATE_OR_CLOSE`() {
        val solOpen = instruction(ixCaseNamed("sol_short_open_x1b"))
        val vault = solOpen.keys[3].pubkey
        val phxAta = Address(PhoenixDecoder.associatedTokenAddress(vault.value, PhoenixDecoder.CANONICAL_MINT))
        val usdcAta = Address(PhoenixDecoder.associatedTokenAddress(vault.value, PhoenixDecoder.USDC_MINT))
        val otherDelegate = Address("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")
        val wf = instruction(ixCaseNamed("withdraw_funds_x1b"))
        val ew = instruction(ixCaseNamed("ember_withdraw_x1b"))

        fun makeChecked(
            tokenAccount: Address = phxAta,
            mint: String = PhoenixDecoder.CANONICAL_MINT,
            delegate: String = PhoenixDecoder.EMBER_STATE,
            amount: Long = 5_001_468L,
            decimals: Int = 6,
        ): Ix {
            val data = byteArrayOf(13) + u64LeBytes(amount) + byteArrayOf(decimals.toByte())
            return Ix(
                programId = Address(Programs.TOKEN),
                keys = listOf(
                    IxKey(tokenAccount, isSigner = false, isWritable = true),
                    IxKey(Address(mint), isSigner = false, isWritable = false),
                    IxKey(Address(delegate), isSigner = false, isWritable = false),
                    IxKey(vault, isSigner = true, isWritable = false),
                ),
                dataB64 = b64(data),
            )
        }

        // Valid ApproveChecked to pinned Ember state on Phoenix ATA.
        val validChecked = makeChecked()
        val singleOk = PhoenixDecoder.decodeInstruction(validChecked)
        val collateral = assertIs<DecodedActionPerpCollateral>(singleOk.actions.single())
        assertEquals(VenueId.V_phoenix, collateral.venue)
        assertEquals(DecodedActionPerpCollateralDirection.V_withdraw, collateral.direction)
        assertEquals("5.001468", collateral.amount.value)
        assertTrue(singleOk.flags.isEmpty())

        // Collapses cleanly inside a withdrawal triple (standalone and registry).
        for (res in listOf(
            PhoenixDecoder.decodeInstructions(listOf(validChecked, wf, ew)),
            registry.decodeAllWithPhoenix(listOf(validChecked, wf, ew)),
        )) {
            assertEquals(1, res.actions.size)
            assertIs<DecodedActionPerpCollateral>(res.actions.single())
            assertTrue(res.flags.isEmpty())
        }

        // Standalone ApproveChecked in a sequence raises TOKEN_DELEGATE_OR_CLOSE.
        val standaloneSeq = registry.decodeAllWithPhoenix(listOf(validChecked))
        assertIs<DecodedActionTokenAuthority>(standaloneSeq.actions.single())
        assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), standaloneSeq.flags.map { it.code })

        // Non-Ember delegate, wrong mint, wrong decimals, wrong ATA, or zero amount all raise TOKEN_DELEGATE_OR_CLOSE.
        for (bad in listOf(
            makeChecked(delegate = otherDelegate.value),
            makeChecked(mint = PhoenixDecoder.USDC_MINT),
            makeChecked(decimals = 9),
            makeChecked(tokenAccount = usdcAta),
            makeChecked(amount = 0L),
        )) {
            val singleFlagged = PhoenixDecoder.decodeInstruction(bad)
            val auth = assertIs<DecodedActionTokenAuthority>(singleFlagged.actions.single())
            assertEquals(DecodedActionTokenAuthorityOp.V_approve, auth.op)
            assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), singleFlagged.flags.map { it.code })

            val seqFlagged = registry.decodeAllWithPhoenix(listOf(bad, wf, ew))
            assertEquals(3, seqFlagged.actions.size)
            assertIs<DecodedActionTokenAuthority>(seqFlagged.actions[0])
            assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), seqFlagged.flags.map { it.code })
        }

        // ApproveChecked whose verified context disagrees on decimals fails closed to unknown in registry mode.
        val badContext = DecodeContext(
            assets = mapOf(PhoenixDecoder.CANONICAL_MINT to AssetRef(AssetMint(PhoenixDecoder.CANONICAL_MINT), "phUSD", 9L)),
        )
        val contradicted = registry.decodeAllWithPhoenix(listOf(validChecked, wf, ew), badContext)
        assertIs<DecodedActionUnknown>(contradicted.actions[0])
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), contradicted.flags.map { it.code })

        // Trailing bytes, truncated bytes, or non-signer owner on ApproveChecked fail closed on PhoenixDecoder.
        val rawChecked = decodeB64(validChecked.dataB64)
        assertSingleUnknown(validChecked.copy(dataB64 = b64(rawChecked + byteArrayOf(0))), reason = "unregisteredProgram")
        assertSingleUnknown(validChecked.copy(dataB64 = b64(rawChecked.copyOf(9))), reason = "unregisteredProgram")
        val noSignerKeys = validChecked.keys.toMutableList().apply { this[3] = this[3].copy(isSigner = false) }
        assertSingleUnknown(validChecked.copy(keys = noSignerKeys), reason = "unregisteredProgram")
    }

    @Test
    fun `sequence collapsing covers optional USDC ATA, partial WithdrawFunds, mismatched deposit and mixed bundles`() {
        val approve = instruction(ixCaseNamed("approve_ember_state_x1b"))
        val wf = instruction(ixCaseNamed("withdraw_funds_x1b"))
        val ew = instruction(ixCaseNamed("ember_withdraw_x1b"))
        val ed = instruction(ixCaseNamed("ember_deposit_five_usdc"))
        val df = instruction(ixCaseNamed("deposit_funds_five_usdc"))
        val dfMicro = instruction(ixCaseNamed("deposit_funds_one_micro"))
        val createPhxAta = instruction(ixCaseNamed("create_phoenix_ata"))
        val solOpen = instruction(ixCaseNamed("sol_short_open_x1b"))
        val vault = solOpen.keys[3].pubkey
        val usdcAta = Address(PhoenixDecoder.associatedTokenAddress(vault.value, PhoenixDecoder.USDC_MINT))

        val createUsdcAta = Ix(
            programId = Address(Programs.ATA),
            keys = listOf(
                IxKey(vault, isSigner = true, isWritable = true),
                IxKey(usdcAta, isSigner = false, isWritable = true),
                IxKey(vault, isSigner = false, isWritable = false),
                IxKey(Address(PhoenixDecoder.USDC_MINT), isSigner = false, isWritable = false),
                IxKey(Address(Programs.SYSTEM), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
            ),
            dataB64 = b64(byteArrayOf(1)),
        )

        // 1. Optional USDC ATA between Approve and WithdrawFunds collapses withdrawal cleanly.
        val withUsdcAta = registry.decodeAllWithPhoenix(listOf(approve, createUsdcAta, wf, ew))
        assertTrue(withUsdcAta.flags.isEmpty())
        assertEquals(2, withUsdcAta.actions.size)
        assertIs<DecodedActionTokenAccountCreate>(withUsdcAta.actions[0])
        val collapsedWithdraw = assertIs<DecodedActionPerpCollateral>(withUsdcAta.actions[1])
        assertEquals("5.001468", collapsedWithdraw.amount.value)
        assertEquals(PhoenixDecoder.decodeInstructions(listOf(approve, createUsdcAta, wf, ew)), withUsdcAta)

        // 2. WithdrawFunds amount < approve.amount == ew.amount collapses (zero dangling delegation).
        val wfSmaller = instruction(ixCaseNamed("withdraw_funds_one_micro"))
        val partialWf = registry.decodeAllWithPhoenix(listOf(approve, wfSmaller, ew))
        assertTrue(partialWf.flags.isEmpty())
        val partialAction = assertIs<DecodedActionPerpCollateral>(partialWf.actions.single())
        assertEquals("5.001468", partialAction.amount.value)

        // 3. WithdrawFunds amount > approve.amount fails to collapse and raises TOKEN_DELEGATE_OR_CLOSE.
        val approveMicro = approve.copy(dataB64 = b64(byteArrayOf(4) + u64LeBytes(1L)))
        val ewMicro = instruction(ixCaseNamed("ember_withdraw_one_micro"))
        val badWf = registry.decodeAllWithPhoenix(listOf(approveMicro, wf, ewMicro))
        assertEquals(3, badWf.actions.size)
        assertIs<DecodedActionTokenAuthority>(badWf.actions[0])
        assertEquals(listOf(RiskCode.V_TOKEN_DELEGATE_OR_CLOSE), badWf.flags.map { it.code })

        // 4. Mismatched EmberDeposit + DepositFunds amounts do not collapse.
        val mismatchDeposit = registry.decodeAllWithPhoenix(listOf(ed, dfMicro))
        assertTrue(mismatchDeposit.flags.isEmpty())
        assertEquals(2, mismatchDeposit.actions.size)
        assertEquals("5", assertIs<DecodedActionPerpCollateral>(mismatchDeposit.actions[0]).amount.value)
        assertEquals("0.000001", assertIs<DecodedActionPerpCollateral>(mismatchDeposit.actions[1]).amount.value)

        // 5. Full mixed bundle with ComputeBudget, ATA, collapsed deposit, market order and Memo.
        val cuLimit = Ix(
            programId = Address(Programs.COMPUTE),
            keys = emptyList(),
            dataB64 = b64(byteArrayOf(2) + ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(400_000).array()),
        )
        val memo = Ix(
            programId = Address(Programs.MEMOS.first()),
            keys = emptyList(),
            dataB64 = b64("Phoenix hedge".toByteArray(Charsets.UTF_8)),
        )
        val mixed = registry.decodeAllWithPhoenix(listOf(cuLimit, createPhxAta, ed, df, solOpen, memo))
        assertTrue(mixed.flags.isEmpty())
        assertEquals(5, mixed.actions.size)
        assertIs<DecodedActionComputeBudget>(mixed.actions[0])
        assertIs<DecodedActionTokenAccountCreate>(mixed.actions[1])
        assertIs<DecodedActionPerpCollateral>(mixed.actions[2])
        assertIs<DecodedActionPerpOpen>(mixed.actions[3])
        assertIs<DecodedActionMemo>(mixed.actions[4])
    }

    @Test
    fun `out-of-range order fields, arena tampering, zero amounts, wrong programs and malformed envelopes fail closed`() {
        val solOpen = instruction(ixCaseNamed("sol_short_open_x1b"))
        val bytes = decodeB64(solOpen.dataB64)
        // Layout of 65-byte IoC order (price=Some, numQuote=None, matchLimit=None, lastValidSlot=None):
        // [0..7]=disc, [8]=2(IoC), [9]=side, [10]=1(price Some), [11..18]=price, [19..26]=numBaseLots,
        // [27]=0(numQuote None), [28..35]=minBase, [36..43]=minQuote, [44]=selfTrade, [45]=0(matchLimit None),
        // [46..61]=clientOrderId, [62]=0(lastValidSlot None), [63]=orderFlags, [64]=cancelExisting.
        assertEquals(65, bytes.size)

        val badSingleByteOffsets = listOf(
            8 to 0, 8 to 1, 8 to 3, 8 to 255, // OrderPacket variant
            9 to 2, 9 to 255, // side
            10 to 2, // price Option tag
            27 to 2, // numQuote Option tag
            44 to 3, 44 to 255, // selfTradeBehavior
            45 to 2, // matchLimit Option tag
            62 to 2, // lastValidSlot Option tag
            63 to 1, 63 to 64, 63 to 129, 63 to 255, // orderFlags
            64 to 2, 64 to 255, // cancelExisting
        )
        for ((offset, value) in badSingleByteOffsets) {
            val mutated = bytes.copyOf().also { it[offset] = value.toByte() }
            assertUnknown(solOpen.copy(dataB64 = b64(mutated)))
        }
        // priceInTicks = Some(0) and numBaseLots = 0 fail closed.
        for (offset in listOf(11, 19)) {
            val zeroed = bytes.copyOf().also { it.fill(0, offset, offset + 8) }
            assertUnknown(solOpen.copy(dataB64 = b64(zeroed)))
        }
        // numQuoteLots = Some(1) (inserting 8 bytes after tag=1 at offset 27) fails closed.
        val withQuoteLots = bytes.copyOfRange(0, 27) + byteArrayOf(1) + u64LeBytes(1L) + bytes.copyOfRange(28, bytes.size)
        assertUnknown(solOpen.copy(dataB64 = b64(withQuoteLots)))

        // Swapped spline (SOL market with BTC spline) fails closed.
        val wrongSpline = solOpen.keys.toMutableList().apply {
            this[lastIndex] = this[lastIndex].copy(pubkey = Address(PhoenixDecoder.MARKET_PINS.getValue("BTC").spline))
        }
        assertUnknown(solOpen.copy(keys = wrongSpline))

        // Arena tampering: missing ATB header, duplicate arena, out-of-order arena index.
        val multiArena = instruction(ixCaseNamed("deposit_funds_multi_arena"))
        val dupArena = multiArena.keys.toMutableList().apply { this[9] = this[8] }
        assertUnknown(multiArena.copy(keys = dupArena))
        val wrongIndexArena = multiArena.keys.toMutableList().apply {
            this[9] = this[9].copy(pubkey = Address(PhoenixDecoder.arenaAddress(PhoenixDecoder.ArenaKind.GTI, 2)))
        }
        assertUnknown(multiArena.copy(keys = wrongIndexArena))
        val missingAtb = multiArena.keys.toMutableList().apply {
            this[10] = this[10].copy(pubkey = Address(PhoenixDecoder.arenaAddress(PhoenixDecoder.ArenaKind.GTI, 2)))
        }
        assertUnknown(multiArena.copy(keys = missingAtb))

        // Zero amounts on EmberDeposit, EmberWithdraw, DepositFunds, WithdrawFunds and invalid EmberWithdraw option tag.
        val ed = instruction(ixCaseNamed("ember_deposit_five_usdc"))
        assertUnknown(ed.copy(dataB64 = b64(decodeB64(ed.dataB64).copyOf().also { it.fill(0, 8, 16) })))
        val ew = instruction(ixCaseNamed("ember_withdraw_x1b"))
        assertUnknown(ew.copy(dataB64 = b64(decodeB64(ew.dataB64).copyOf().also { it.fill(0, 9, 17) })))
        assertUnknown(ew.copy(dataB64 = b64(decodeB64(ew.dataB64).copyOf().also { it[8] = 2 })))
        val df = instruction(ixCaseNamed("deposit_funds_five_usdc"))
        assertUnknown(df.copy(dataB64 = b64(decodeB64(df.dataB64).copyOf().also { it.fill(0, 8, 16) })))
        val wf = instruction(ixCaseNamed("withdraw_funds_x1b"))
        assertUnknown(wf.copy(dataB64 = b64(decodeB64(wf.dataB64).copyOf().also { it.fill(0, 8, 16) })))

        // Unregistered/wrong program ID never decodes as Phoenix.
        val wrongProgram = solOpen.copy(programId = solOpen.keys[3].pubkey)
        assertNull(PhoenixDecoder.decode(wrongProgram))
        assertSingleUnknown(wrongProgram, reason = "unregisteredProgram")
        assertUnknown(wrongProgram, reason = "unregisteredProgram")

        // Base registry without registerPhoenix treats Eternal and Ember as unregistered.
        val baseRegistry = createDecoderRegistry()
        assertUnknown(solOpen, target = baseRegistry, reason = "unregisteredProgram")
        assertUnknown(ed, target = baseRegistry, reason = "unregisteredProgram")

        // Duplicate registration throws.
        assertFailsWith<IllegalArgumentException> { registry.registerPhoenix() }

        // Malformed envelope throws rather than inventing raw bytes.
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.decode(solOpen.copy(dataB64 = "Ag")) }
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.decodeInstruction(solOpen.copy(dataB64 = "Ag")) }
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.decodeInstructions(listOf(solOpen.copy(dataB64 = "Ag"))) }
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.decode(solOpen.copy(programId = Address("not-base58!"))) }
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.arenaAddress(PhoenixDecoder.ArenaKind.GTI, 0) }
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.traderAddress(solOpen.keys[3].pubkey.value, 256, 0) }
        assertFailsWith<IllegalArgumentException> { PhoenixDecoder.traderAddress(solOpen.keys[3].pubkey.value, 0, 101) }
    }

    @Test
    fun `wording renderer and explainError match product contract`() {
        val openAction = assertIs<DecodedActionPerpOpen>(
            registry.decode(instruction(ixCaseNamed("sol_short_open_x1b"))).actions.single(),
        )
        val openText = renderer.describe(openAction)
        assertEquals("Open a short SOL position on Phoenix", openText.title)
        assertEquals(
            listOf(
                "Size 0.01 SOL",
                "Limit price 59.72 USD",
                "Fills in the same step.",
                "Account BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts",
            ),
            openText.lines,
        )

        val closeAction = assertIs<DecodedActionPerpClose>(
            registry.decode(instruction(ixCaseNamed("sol_short_close_x1b"))).actions.single(),
        )
        val closeText = renderer.describe(closeAction)
        assertEquals("Close a short SOL position on Phoenix", closeText.title)
        assertTrue(closeText.lines.contains("Fills in the same step."))

        val depositAction = assertIs<DecodedActionPerpCollateral>(
            registry.decode(instruction(ixCaseNamed("deposit_funds_five_usdc"))).actions.single(),
        )
        val depositText = renderer.describe(depositAction)
        assertEquals("Add 5 USDC to the Phoenix account", depositText.title)
        assertEquals(
            listOf(
                "Amount 5 USDC",
                "The money leaves the vault and backs your positions.",
                "Account BQCEyREG3E5igaCf9uSqhBVDAg3q5gfpc26ZuNnwLNts",
            ),
            depositText.lines,
        )

        val withdrawText = renderer.describe(
            registry.decode(instruction(ixCaseNamed("withdraw_funds_x1b"))).actions.single(),
        )
        assertEquals("Take 5.001468 USDC out of the Phoenix account", withdrawText.title)
        assertTrue(withdrawText.lines.contains("The money returns to the vault."))

        // Error mappings match TypeScript explainError.
        assertEquals(SimReason.V_staleOracle, PhoenixDecoder.explainError(12289))
        assertEquals(SimReason.V_staleOracle, PhoenixDecoder.explainError(12305))
        assertEquals(SimReason.V_priceBandPassed, PhoenixDecoder.explainError(24582))
        assertEquals(SimReason.V_insufficientFunds, PhoenixDecoder.explainError(6028))
        assertEquals(SimReason.V_insufficientFunds, PhoenixDecoder.explainError(20481))
        assertEquals(SimReason.V_venueRefusesFill, PhoenixDecoder.explainError(24580))
        assertEquals(SimReason.V_venueRefusesFill, PhoenixDecoder.explainError(37136))
        assertEquals(SimReason.V_programError, PhoenixDecoder.explainError(258))
        assertEquals(SimReason.V_programError, PhoenixDecoder.explainError(6000))
        assertEquals(SimReason.V_programError, PhoenixDecoder.explainError(24584))
        assertNull(PhoenixDecoder.explainError(-1))
        assertNull(PhoenixDecoder.explainError(999999))
    }

    @Test
    fun `stored message with lookup-table loaded Phoenix withdrawal triple decodes end to end`() {
        val withdrawSeqCase = sequenceCases().single {
            it.getValue("name").jsonPrimitive.content == "withdraw_with_pinned_ember_approval"
        }
        val ixs = instructions(withdrawSeqCase)
        val approve = ixs[0]
        val wf = ixs[1]
        val ew = ixs[2]

        val vault = approve.keys[2].pubkey.value
        val traderPda = wf.keys[4].pubkey.value
        val phxAta = approve.keys[0].pubkey.value
        val usdcAta = ew.keys[4].pubkey.value

        // Static accounts: [0] signer readonly (vault), [1..3] writable nonsigners (traderPda, phxAta, usdcAta).
        val staticKeys = listOf(vault, traderPda, phxAta, usdcAta)
        // Lookup table writable [0..8]: globalConfig, perpAssetMap, globalVault, gtiHeader, atbHeader, withdrawQueue, canonicalMint, emberVault.
        val lutWritable = listOf(
            PhoenixDecoder.GLOBAL_CONFIG,
            PhoenixDecoder.PERP_ASSET_MAP,
            PhoenixDecoder.GLOBAL_VAULT,
            PhoenixDecoder.GTI_HEADER,
            PhoenixDecoder.ATB_HEADER,
            PhoenixDecoder.WITHDRAW_QUEUE,
            PhoenixDecoder.CANONICAL_MINT,
            PhoenixDecoder.EMBER_VAULT,
        )
        // Lookup table readonly [8..13]: eternalProgram, logAuthority, emberProgram, emberState, usdcMint, tokenProgram.
        val lutReadonly = listOf(
            PhoenixDecoder.ETERNAL_PROGRAM,
            PhoenixDecoder.LOG_AUTHORITY,
            PhoenixDecoder.EMBER_PROGRAM,
            PhoenixDecoder.EMBER_STATE,
            PhoenixDecoder.USDC_MINT,
            Programs.TOKEN,
        )
        val table = AddressLookupTable(
            key = PhoenixDecoder.PERP_ASSET_MAP,
            addresses = lutWritable + lutReadonly,
        )
        val allKeys = staticKeys + lutWritable + lutReadonly
        fun idx(address: String): Int = allKeys.indexOf(address).also { require(it >= 0) { "Missing $address" } }
        fun storedIx(ix: Ix): StoredInstruction = StoredInstruction(
            programIdIndex = idx(ix.programId.value),
            accountIndexes = ix.keys.map { idx(it.pubkey.value) },
            data = decodeB64(ix.dataB64).map { it.toInt() and 0xff },
        )

        val message = StoredMessage(
            numSigners = 1,
            numWritableSigners = 0,
            numWritableNonSigners = 3,
            accountKeys = staticKeys,
            instructions = listOf(storedIx(approve), storedIx(wf), storedIx(ew)),
            addressTableLookups = listOf(
                StoredAddressTableLookup(
                    accountKey = table.key,
                    writableIndexes = lutWritable.indices.toList(),
                    readonlyIndexes = (lutWritable.size until (lutWritable.size + lutReadonly.size)).toList(),
                ),
            ),
        )

        val decompiled = StoredMessages.decompile(message, listOf(table))
        val decoded = registry.decodeAllWithPhoenix(decompiled)
        assertTrue(decoded.flags.isEmpty())
        assertEquals(withdrawSeqCase.getValue("expectedActions"), ContractJson.encodeToElement(decoded.actions))
    }
}
