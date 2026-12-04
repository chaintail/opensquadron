package opensquadron.chaincore.decode.extra

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.accounts.StoredInstruction
import opensquadron.chaincore.accounts.StoredMessage
import opensquadron.chaincore.decode.core.DecodeContext
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.StoredMessages
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.Pda
import opensquadron.chaincore.testsupport.VectorLoader
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.*

class JupiterSwapDecoderTest {
    private val registry = createExtraDecoderRegistry()
    private val wording = WordingRenderer()
    private val root = VectorLoader.repositoryRoot()

    private val usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    private val wsol = "So11111111111111111111111111111111111111112"
    private val jup = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"
    private val pyusd = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo"
    private val vault = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL"
    private val attacker = "BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj"
    private val dexProgram = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc"

    private val usdcAsset = AssetRef(AssetMint(usdc), "USDC", 6L)
    private val wsolAsset = AssetRef(AssetMint(wsol), "SOL", 9L)
    private val pyusdAsset = AssetRef(AssetMint(pyusd), "PYUSD", 6L)

    private val fixtureDoc: JsonObject by lazy {
        val stream = requireNotNull(
            javaClass.getResourceAsStream("/opensquadron/chaincore/decode/extra/swap-fixtures.json")
        ) { "Missing swap-fixtures.json" }
        stream.bufferedReader(Charsets.UTF_8).use { ContractJson.codec.parseToJsonElement(it.readText()).jsonObject }
    }

    private fun parseContext(obj: JsonObject): DecodeContext {
        fun assets(field: String) = obj.getValue(field).jsonObject.mapValues { (_, v) ->
            ContractJson.codec.decodeFromJsonElement(AssetRef.serializer(), v)
        }
        return DecodeContext(assets("assets"), assets("tokenAccounts"))
    }

    private fun parseIx(obj: JsonObject): Ix =
        ContractJson.codec.decodeFromJsonElement(Ix.serializer(), obj)

    private fun ata(owner: String, mint: String, tokenProgram: String = Programs.TOKEN): String =
        Pda.findProgramAddress(
            listOf(Base58.address(owner), Base58.address(tokenProgram), Base58.address(mint)),
            Programs.ATA,
        ).first

    private fun ByteArray.hex(): String = joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    @TestFactory
    fun `recorded mainnet and Jupiter API exact-in swap fixtures decode with minimum received`(): List<DynamicTest> =
        fixtureDoc.getValue("exactInCases").jsonArray.map { item ->
            val case = item.jsonObject
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("fixture/$name") {
                val ix = parseIx(case.getValue("instruction").jsonObject)
                val ctx = parseContext(case.getValue("context").jsonObject)
                val result = registry.decode(ix, ctx)
                assertTrue(result.flags.isEmpty(), "Expected no flags for $name")
                val action = assertIs<DecodedActionSwap>(result.actions.single())
                val actualJson = ContractJson.encodeToElement<DecodedAction>(action)
                assertEquals(case.getValue("expected"), actualJson)
                ContractJson.validate("DecodedAction", actualJson)

                val desc = wording.describe(action)
                assertTrue(desc.title.contains(action.sellAmount.value))
                assertTrue(desc.lines.contains("Get at least ${action.minBuyAmount.value} ${action.buy.symbol}"))
                assertTrue(desc.lines.contains("Route: ${action.route}"))
            }
        }

    @Test
    fun `proposal 5 swap fixture matches core proposals fixture action verbatim`() {
        val coreFixtures = CoreFixtureLoader { name ->
            Files.readString(root.resolve("packages/contracts/fixtures/core/$name"))
        }
        val expectedAction = assertIs<DecodedActionSwap>(coreFixtures.proposals()[4].actions[1])
        val case = fixtureDoc.getValue("exactInCases").jsonArray
            .map { it.jsonObject }
            .single { it.getValue("name").jsonPrimitive.content == "proposal_5_shared_accounts_route_usdc_jup_meteora_dlmm" }
        val result = registry.decode(
            parseIx(case.getValue("instruction").jsonObject),
            parseContext(case.getValue("context").jsonObject),
        )
        assertEquals(expectedAction, result.actions.single())
    }

    @Test
    fun `decompiled StoredMessage with duplicated user signer in remaining accounts decodes cleanly`() {
        val case = fixtureDoc.getValue("exactInCases").jsonArray
            .map { it.jsonObject }
            .single { it.getValue("name").jsonPrimitive.content == "jupiter_api_direct_route_usdc_sol_whirlpool" }
        val ix = parseIx(case.getValue("instruction").jsonObject)
        val ctx = parseContext(case.getValue("context").jsonObject)

        // Compile into a Squads StoredMessage (which propagates isSigner to every occurrence of user).
        val signers = ix.keys.filter { it.isSigner }.map { it.pubkey.value }.distinct()
        val nonSignersWritable = ix.keys.filter { !it.isSigner && it.isWritable && it.pubkey.value !in signers }
            .map { it.pubkey.value }.distinct()
        val readonlySet = (ix.keys.map { it.pubkey.value } + ix.programId.value)
            .filter { it !in signers && it !in nonSignersWritable }.distinct()
        val allKeys = signers + nonSignersWritable + readonlySet
        val keyIndex = allKeys.withIndex().associate { it.value to it.index }
        val dataBytes = Base64.getDecoder().decode(ix.dataB64).map { it.toInt() and 0xFF }
        val stored = StoredMessage(
            numSigners = signers.size,
            numWritableSigners = 0,
            numWritableNonSigners = nonSignersWritable.size,
            accountKeys = allKeys,
            instructions = listOf(
                StoredInstruction(
                    programIdIndex = keyIndex.getValue(ix.programId.value),
                    accountIndexes = ix.keys.map { keyIndex.getValue(it.pubkey.value) },
                    data = dataBytes,
                )
            ),
            addressTableLookups = emptyList(),
        )
        val decompiled = StoredMessages.decompile(stored).single()
        // Confirm the duplicated user key at index 11 now carries isSigner = true after decompilation.
        assertTrue(decompiled.keys[1].isSigner)
        assertTrue(decompiled.keys[11].isSigner)
        assertEquals(decompiled.keys[1].pubkey, decompiled.keys[11].pubkey)

        val decoded = registry.decode(decompiled, ctx)
        assertTrue(decoded.flags.isEmpty())
        val swap = assertIs<DecodedActionSwap>(decoded.actions.single())
        assertEquals(Exact("2"), swap.sellAmount)
        assertEquals(Exact("0.032292475"), swap.minBuyAmount)
    }

    @Test
    fun `unsupported Jupiter instructions stay unknown with UNKNOWN_PROGRAM flag`() {
        for (item in fixtureDoc.getValue("unsupportedCases").jsonArray) {
            val case = item.jsonObject
            val ix = parseIx(case.getValue("instruction").jsonObject)
            val ctx = parseContext(case.getValue("context").jsonObject)
            val res = registry.decode(ix, ctx)
            assertIs<DecodedActionUnknown>(res.actions.single(), case.getValue("name").jsonPrimitive.content)
            assertEquals(RiskCode.V_UNKNOWN_PROGRAM, res.flags.single().code)
        }
        val base = fixtureDoc.getValue("exactInCases").jsonArray[0].jsonObject
        val baseIx = parseIx(base.getValue("instruction").jsonObject)
        val baseCtx = parseContext(base.getValue("context").jsonObject)
        val unsupportedDiscs = listOf(
            "96564774a75d0e68", // route_with_token_ledger
            "e6798f50779f6aaa", // shared_accounts_route_with_token_ledger
            "b0d169a89a7d453e", // shared_accounts_exact_out_route
            "9d8ab85215f4f324", // exact_out_route_v2
            "3560e5cad8bbfa18", // shared_accounts_exact_out_route_v2
            "a0752c34dc4d5140", // route_with_attestation
            "252ef97ec9a238ca", // shared_accounts_route_with_attestation
            "e455b9704e4f4d02", // set_token_ledger
            "0102030405060708", // unknown discriminator
        )
        for (hex in unsupportedDiscs) {
            val bytes = Base64.getDecoder().decode(baseIx.dataB64)
            val disc = hex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            disc.copyInto(bytes, 0)
            val res = registry.decode(baseIx.copy(dataB64 = Base64.getEncoder().encodeToString(bytes)), baseCtx)
            assertIs<DecodedActionUnknown>(res.actions.single(), hex)
            assertEquals(RiskCode.V_UNKNOWN_PROGRAM, res.flags.single().code)
        }
    }

    @Test
    fun `route_v2 shared_accounts_route_v2 and Token-2022 swaps decode accurately`() {
        val ctx = DecodeContext(
            assets = mapOf(usdc to usdcAsset, pyusd to pyusdAsset, wsol to wsolAsset),
        )
        // 1. route_v2 swapping USDC (SPL Token) -> PYUSD (Token-2022) via WhirlpoolSwapV2 (with RemainingAccountsInfo) + DynamicV1
        val routeV2Step1 = byteArrayOf(47, 1, 1) + u32Le(1) + byteArrayOf(0, 2) + u16Le(6000) + byteArrayOf(0, 1)
        val routeV2Step2 = byteArrayOf(111) + u32Le(2) + byteArrayOf(4, 5, 1) + byteArrayOf(1, 0) + u16Le(4000) + byteArrayOf(0, 1)
        val routeV2Data = hex("bb64facc31c4af14") +
            u64Le(BigInteger("500000000")) + // 500 USDC
            u64Le(BigInteger("500500000")) + // quoted 500.5 PYUSD
            u16Le(50) + // 0.50% slippage -> floor(500500000 * 9950 / 10000) = 497997500 -> "497.9975"
            u16Le(0) + // platform_fee_bps
            u16Le(0) + // positive_slippage_bps
            u32Le(2) + routeV2Step1 + routeV2Step2
        val routeV2Ix = Ix(
            programId = Address(JupiterSwap.PROGRAM),
            keys = listOf(
                IxKey(Address(vault), isSigner = true, isWritable = false),
                IxKey(Address(ata(vault, usdc, Programs.TOKEN)), isSigner = false, isWritable = true),
                IxKey(Address(ata(vault, pyusd, Programs.TOKEN_2022)), isSigner = false, isWritable = true),
                IxKey(Address(usdc), isSigner = false, isWritable = false),
                IxKey(Address(pyusd), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN_2022), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.EVENT_AUTHORITY), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(dexProgram), isSigner = false, isWritable = false),
            ),
            dataB64 = Base64.getEncoder().encodeToString(routeV2Data),
        )
        val v2Res = registry.decode(routeV2Ix, ctx)
        assertTrue(v2Res.flags.isEmpty())
        val v2Swap = assertIs<DecodedActionSwap>(v2Res.actions.single())
        assertEquals(Exact("500"), v2Swap.sellAmount)
        assertEquals(Exact("497.9975"), v2Swap.minBuyAmount)
        assertEquals("Jupiter: USDC > PYUSD via Whirlpool, Raydium CLMM", v2Swap.route)
        ContractJson.validate("DecodedAction", ContractJson.encodeToElement<DecodedAction>(v2Swap))

        // 2. shared_accounts_route_v2 with DynamicV2, HumidiFiRouterV3, and u64::MAX boundary check
        val progAuth = JupiterSwap.programAuthority(3)
        val humidiFiV3Payload = ByteArray(80) + byteArrayOf(1)
        val candWithBps = byteArrayOf(17) + humidiFiV3Payload + u32Le(10000)
        val dynV2Step = byteArrayOf(146.toByte()) + u32Le(1) + candWithBps + byteArrayOf(2, 1) + u16Le(10_000) + byteArrayOf(0, 1)
        val sharedV2Data = hex("d19853937cfed8e9") +
            byteArrayOf(3) +
            u64Le(BigInteger("18446744073709551615")) + // u64::MAX
            u64Le(BigInteger("18446744073709551615")) +
            u16Le(100) + // 1% slippage
            u16Le(0) +
            u16Le(0) +
            u32Le(1) + dynV2Step
        val sharedV2Ix = Ix(
            programId = Address(JupiterSwap.PROGRAM),
            keys = listOf(
                IxKey(Address(progAuth), isSigner = false, isWritable = false),
                IxKey(Address(vault), isSigner = true, isWritable = true),
                IxKey(Address(ata(vault, pyusd, Programs.TOKEN_2022)), isSigner = false, isWritable = true),
                IxKey(Address(ata(progAuth, pyusd, Programs.TOKEN_2022)), isSigner = false, isWritable = true),
                IxKey(Address(ata(progAuth, usdc, Programs.TOKEN)), isSigner = false, isWritable = true),
                IxKey(Address(ata(vault, usdc, Programs.TOKEN)), isSigner = false, isWritable = true),
                IxKey(Address(pyusd), isSigner = false, isWritable = false),
                IxKey(Address(usdc), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN_2022), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.EVENT_AUTHORITY), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(dexProgram), isSigner = false, isWritable = false),
            ),
            dataB64 = Base64.getEncoder().encodeToString(sharedV2Data),
        )
        val sharedV2Swap = assertIs<DecodedActionSwap>(registry.decode(sharedV2Ix, ctx).actions.single())
        assertEquals(Exact("18446744073709.551615"), sharedV2Swap.sellAmount)
        assertEquals(Exact("18262276632972.456098"), sharedV2Swap.minBuyAmount)
        assertEquals("Jupiter: PYUSD > USDC via HumidiFi", sharedV2Swap.route)

        // 3. shared_accounts_route v1 with Token-2022 destination mint
        val sharedV1T22Data = hex("c1209b3341d69c81") +
            byteArrayOf(3) +
            u32Le(1) + byteArrayOf(75) + u32Le(0) + byteArrayOf(100, 0, 1) + // MeteoraDlmmSwapV2
            u64Le(BigInteger("10000000")) +
            u64Le(BigInteger("9990000")) +
            u16Le(0) +
            byteArrayOf(0)
        val sharedV1T22Ix = Ix(
            programId = Address(JupiterSwap.PROGRAM),
            keys = listOf(
                IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
                IxKey(Address(progAuth), isSigner = false, isWritable = false),
                IxKey(Address(vault), isSigner = true, isWritable = false),
                IxKey(Address(ata(vault, usdc, Programs.TOKEN)), isSigner = false, isWritable = true),
                IxKey(Address(ata(progAuth, usdc, Programs.TOKEN)), isSigner = false, isWritable = true),
                IxKey(Address(ata(progAuth, pyusd, Programs.TOKEN_2022)), isSigner = false, isWritable = true),
                IxKey(Address(ata(vault, pyusd, Programs.TOKEN_2022)), isSigner = false, isWritable = true),
                IxKey(Address(usdc), isSigner = false, isWritable = false),
                IxKey(Address(pyusd), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(Programs.TOKEN_2022), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.EVENT_AUTHORITY), isSigner = false, isWritable = false),
                IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
                IxKey(Address(dexProgram), isSigner = false, isWritable = false),
            ),
            dataB64 = Base64.getEncoder().encodeToString(sharedV1T22Data),
        )
        val t22Swap = assertIs<DecodedActionSwap>(registry.decode(sharedV1T22Ix, ctx).actions.single())
        assertEquals(Exact("10"), t22Swap.sellAmount)
        assertEquals(Exact("9.99"), t22Swap.minBuyAmount)
        assertEquals("Jupiter: USDC > PYUSD via Meteora DLMM", t22Swap.route)
    }

    @Test
    fun `minimumOutRaw applies explicit floor rounding across full u64 range`() {
        assertEquals(BigInteger("32292475"), JupiterSwap.minimumOutRaw(BigInteger("32454749"), 50))
        assertEquals(BigInteger("32454749"), JupiterSwap.minimumOutRaw(BigInteger("32454749"), 0))
        assertEquals(BigInteger.ZERO, JupiterSwap.minimumOutRaw(BigInteger("32454749"), 10_000))
        assertEquals(BigInteger.ZERO, JupiterSwap.minimumOutRaw(BigInteger.ZERO, 50))
        assertEquals(
            BigInteger("18262276632972456098"),
            JupiterSwap.minimumOutRaw(BigInteger("18446744073709551615"), 100),
        )
        assertFailsWith<IllegalArgumentException> { JupiterSwap.minimumOutRaw(BigInteger.ONE, 10_001) }
        assertFailsWith<IllegalArgumentException> { JupiterSwap.minimumOutRaw(BigInteger.ONE, -1) }
        assertFailsWith<IllegalArgumentException> { JupiterSwap.minimumOutRaw(BigInteger("-1"), 50) }
    }

    @TestFactory
    fun `truncated prefixes and trailing bytes fail closed to unknown`(): List<DynamicTest> =
        fixtureDoc.getValue("exactInCases").jsonArray.map { item ->
            val case = item.jsonObject
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("bounds/$name") {
                val ix = parseIx(case.getValue("instruction").jsonObject)
                val ctx = parseContext(case.getValue("context").jsonObject)
                val full = Base64.getDecoder().decode(ix.dataB64)
                fun assertUnknown(mutated: ByteArray) {
                    val res = registry.decode(ix.copy(dataB64 = Base64.getEncoder().encodeToString(mutated)), ctx)
                    val raw = assertIs<DecodedActionUnknown>(res.actions.single())
                    assertEquals(mutated.hex(), raw.dataHex)
                    assertEquals(ix.keys, raw.accounts)
                    assertEquals(RiskCode.V_UNKNOWN_PROGRAM, res.flags.single().code)
                }
                for (len in full.indices) assertUnknown(full.copyOf(len))
                assertUnknown(full + byteArrayOf(0))
            }
        }

    @Test
    fun `tampered destinations fees PDAs privileges metadata and route plans fail closed`() {
        val directCase = fixtureDoc.getValue("exactInCases").jsonArray[2].jsonObject
        val directIx = parseIx(directCase.getValue("instruction").jsonObject)
        val directCtx = parseContext(directCase.getValue("context").jsonObject)

        val sharedCase = fixtureDoc.getValue("exactInCases").jsonArray[4].jsonObject
        val sharedIx = parseIx(sharedCase.getValue("instruction").jsonObject)
        val sharedCtx = parseContext(sharedCase.getValue("context").jsonObject)

        fun assertUnknown(ix: Ix, ctx: DecodeContext, label: String) {
            val res = registry.decode(ix, ctx)
            assertIs<DecodedActionUnknown>(res.actions.single(), label)
            assertEquals(RiskCode.V_UNKNOWN_PROGRAM, res.flags.single().code, label)
        }

        // 1. Hijacked user destination token account (attacker ATA) -> unknown
        assertUnknown(
            directIx.copy(keys = directIx.keys.toMutableList().apply {
                this[3] = this[3].copy(pubkey = Address(ata(attacker, wsol)))
            }),
            directCtx,
            "direct hijacked destination ATA",
        )
        assertUnknown(
            sharedIx.copy(keys = sharedIx.keys.toMutableList().apply {
                this[6] = this[6].copy(pubkey = Address(ata(attacker, jup)))
            }),
            sharedCtx,
            "shared hijacked destination ATA",
        )

        // 2. Non-sentinel optional redirect destination or platform fee account -> unknown
        assertUnknown(
            directIx.copy(keys = directIx.keys.toMutableList().apply {
                this[4] = this[4].copy(pubkey = Address(ata(attacker, wsol)), isWritable = true)
            }),
            directCtx,
            "direct redirect destination set",
        )
        assertUnknown(
            directIx.copy(keys = directIx.keys.toMutableList().apply {
                this[6] = this[6].copy(pubkey = Address(ata(attacker, wsol)), isWritable = true)
            }),
            directCtx,
            "direct fee account set",
        )
        assertUnknown(
            sharedIx.copy(keys = sharedIx.keys.toMutableList().apply {
                this[9] = this[9].copy(pubkey = Address(ata(attacker, jup)), isWritable = true)
            }),
            sharedCtx,
            "shared fee account set",
        )

        // 3. Non-zero platform_fee_bps or slippage_bps > 10_000 or in_amount == 0 -> unknown
        val sharedBytes = Base64.getDecoder().decode(sharedIx.dataB64)
        assertUnknown(
            sharedIx.copy(dataB64 = Base64.getEncoder().encodeToString(sharedBytes.copyOf().also { it[it.lastIndex] = 1 })),
            sharedCtx,
            "non-zero platform_fee_bps",
        )
        assertUnknown(
            sharedIx.copy(dataB64 = Base64.getEncoder().encodeToString(sharedBytes.copyOf().also {
                it[it.size - 3] = 0x11; it[it.size - 2] = 0x27 // 10_001
            })),
            sharedCtx,
            "slippage_bps 10001",
        )
        assertUnknown(
            sharedIx.copy(dataB64 = Base64.getEncoder().encodeToString(sharedBytes.copyOf().also {
                for (i in 17..24) it[i] = 0
            })),
            sharedCtx,
            "zero in_amount",
        )

        // 4. Wrong program_authority, program ATAs, event_authority, program, or unexpected signer in remaining accounts
        for (idx in listOf(0, 1, 4, 5, 11, 12)) {
            assertUnknown(
                sharedIx.copy(keys = sharedIx.keys.toMutableList().apply {
                    this[idx] = this[idx].copy(pubkey = Address(attacker))
                }),
                sharedCtx,
                "substituted fixed account $idx",
            )
        }
        assertUnknown(
            sharedIx.copy(keys = sharedIx.keys.toMutableList().apply {
                this[2] = this[2].copy(isSigner = false)
            }),
            sharedCtx,
            "user not signer",
        )
        assertUnknown(
            sharedIx.copy(keys = sharedIx.keys.toMutableList().apply {
                this[13] = this[13].copy(isSigner = true)
            }),
            sharedCtx,
            "unexpected remaining signer",
        )
        assertUnknown(
            sharedIx.copy(keys = sharedIx.keys.take(13)),
            sharedCtx,
            "zero remaining DEX accounts",
        )

        // 5. Missing or conflicting DecodeContext metadata -> unknown
        assertUnknown(directIx, DecodeContext(assets = directCtx.assets), "direct missing tokenAccounts")
        assertUnknown(sharedIx, DecodeContext(), "shared missing assets")
        assertUnknown(
            sharedIx,
            DecodeContext(
                assets = sharedCtx.assets,
                tokenAccounts = mapOf(sharedIx.keys[3].pubkey.value to usdcAsset.copy(decimals = 9L)),
            ),
            "assets vs tokenAccounts decimals disagreement",
        )
        assertUnknown(
            sharedIx,
            DecodeContext(assets = sharedCtx.assets + (usdc to wsolAsset)),
            "assets key vs mint disagreement",
        )
        assertUnknown(
            directIx,
            DecodeContext(
                assets = directCtx.assets,
                tokenAccounts = mapOf(directIx.keys[2].pubkey.value to AssetRef(AssetMint("SOL"), "SOL", 9L)),
            ),
            "native SOL sentinel in tokenAccounts",
        )

        // 6. Malicious route_plan length and invalid percent/connectivity/bool -> unknown
        val badLen = sharedBytes.copyOf()
        ByteBuffer.wrap(badLen).order(ByteOrder.LITTLE_ENDIAN).putInt(9, 0x7fffffff)
        assertUnknown(sharedIx.copy(dataB64 = Base64.getEncoder().encodeToString(badLen)), sharedCtx, "huge vec len")

        val badPct = sharedBytes.copyOf().also { it[14] = 99 }
        assertUnknown(sharedIx.copy(dataB64 = Base64.getEncoder().encodeToString(badPct)), sharedCtx, "percent sum 99")

        val selfLoop = sharedBytes.copyOf().also { it[16] = 0 }
        assertUnknown(sharedIx.copy(dataB64 = Base64.getEncoder().encodeToString(selfLoop)), sharedCtx, "inputIndex == outputIndex")

        val badBool = Base64.getDecoder().decode(directIx.dataB64).also { it[13] = 2 }
        assertUnknown(directIx.copy(dataB64 = Base64.getEncoder().encodeToString(badBool)), directCtx, "invalid Swap bool")

        // 7. Non-zero positive_slippage_bps in route_v2 -> unknown
        val posSlipData = hex("bb64facc31c4af14") +
            u64Le(BigInteger("1000000")) + u64Le(BigInteger("1000000")) +
            u16Le(50) + u16Le(0) + u16Le(10) +
            u32Le(1) + byteArrayOf(38) + u16Le(10_000) + byteArrayOf(0, 1)
        val v2Keys = listOf(
            IxKey(Address(vault), isSigner = true, isWritable = false),
            IxKey(Address(ata(vault, usdc)), isSigner = false, isWritable = true),
            IxKey(Address(ata(vault, wsol)), isSigner = false, isWritable = true),
            IxKey(Address(usdc), isSigner = false, isWritable = false),
            IxKey(Address(wsol), isSigner = false, isWritable = false),
            IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
            IxKey(Address(Programs.TOKEN), isSigner = false, isWritable = false),
            IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
            IxKey(Address(JupiterSwap.EVENT_AUTHORITY), isSigner = false, isWritable = false),
            IxKey(Address(JupiterSwap.PROGRAM), isSigner = false, isWritable = false),
            IxKey(Address(dexProgram), isSigner = false, isWritable = false),
        )
        assertUnknown(
            Ix(Address(JupiterSwap.PROGRAM), v2Keys, Base64.getEncoder().encodeToString(posSlipData)),
            DecodeContext(assets = mapOf(usdc to usdcAsset, wsol to wsolAsset)),
            "v2 non-zero positive_slippage_bps",
        )

        // 8. Duplicate registration rejected
        assertFailsWith<IllegalArgumentException> { registry.registerExtraDecoders() }
    }

    private fun hex(s: String): ByteArray = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun u16Le(v: Int): ByteArray = ByteBuffer.allocate(2).order(ByteOrder.LITTLE_ENDIAN).putShort(v.toShort()).array()
    private fun u32Le(v: Int): ByteArray = ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array()
    private fun u64Le(v: BigInteger): ByteArray {
        val raw = v.toByteArray()
        val out = ByteArray(8)
        for (i in 0 until minOf(8, raw.size)) {
            out[i] = raw[raw.size - 1 - i]
        }
        return out
    }
}
