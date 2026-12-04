package opensquadron.chaincore.decode.core

import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.*
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.testsupport.VectorLoader
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.*

class DecoderVectorsTest {
    private val registry = createDecoderRegistry()
    private val loader = VectorLoader()
    private val files = listOf("system", "token", "token-2022", "ata", "compute-budget", "memo")
        .map { "decode-core/$it.json" } + "decode-jupiter/ix.json"

    private fun context(input: JsonObject): DecodeContext {
        val context = input["context"]?.jsonObject ?: return DecodeContext()
        fun assets(name: String) = context.getValue(name).jsonObject.mapValues { (_, value) ->
            ContractJson.codec.decodeFromJsonElement(AssetRef.serializer(), value)
        }
        return DecodeContext(assets("assets"), assets("tokenAccounts"))
    }

    private fun instruction(case: JsonObject): Ix {
        val input = case.getValue("input").jsonObject
        return ContractJson.codec.decodeFromJsonElement(Ix.serializer(), input["instruction"] ?: input)
    }

    @TestFactory
    fun `all 107 independent decode vectors match exact contract JSON`(): List<DynamicTest> = files.flatMap { path ->
        loader.cases(path).map { item ->
            val case = item.jsonObject
            DynamicTest.dynamicTest("$path/${case.getValue("name").jsonPrimitive.content}") {
                val actual = registry.decode(instruction(case), context(case.getValue("input").jsonObject))
                val encoded = ContractJson.encodeToElement(actual.actions)
                val expected = case.getValue("expected").let { if (it is JsonArray) it else JsonArray(listOf(it)) }
                assertEquals(expected, encoded)
                ContractJson.validate("DecodedAction[]", encoded)
                assertTrue(actual.actions.none { it is DecodedActionUnknown })
                actual.flags.forEach { ContractJson.validate("RiskFlag", ContractJson.encodeToElement(it)) }
            }
        }
    }

    @Test
    fun `vector manifests pin all inputs and coverage`() {
        assertEquals(107, files.sumOf { loader.cases(it).size })
        for (family in listOf("decode-core", "decode-jupiter")) {
            val base = VectorLoader.repositoryRoot().resolve("packages/vectors/out/$family")
            val manifest = ContractJson.codec.parseToJsonElement(Files.readString(base.resolve("manifest.json"))).jsonObject
            for ((name, entry) in manifest.getValue("files").jsonObject) {
                val expected = entry.jsonObject.getValue("sha256").jsonPrimitive.content
                assertEquals(expected, MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(base.resolve(name))).hex(), name)
            }
        }
    }

    @TestFactory
    fun `truncated or extended fixed layouts become unknown`(): List<DynamicTest> = files
        .filter { !it.endsWith("memo.json") && !it.endsWith("ata.json") }.flatMap { path ->
        loader.cases(path).map { item ->
            val case = item.jsonObject
            DynamicTest.dynamicTest("bounds/$path/${case.getValue("name").jsonPrimitive.content}") {
                val ix = instruction(case)
                val bytes = decodeBase64(ix.dataB64)
                val ctx = context(case.getValue("input").jsonObject)
                fun check(data: ByteArray) {
                    val changed = ix.copy(dataB64 = Base64.getEncoder().encodeToString(data))
                    val result = registry.decode(changed, ctx)
                    val raw = assertIs<DecodedActionUnknown>(result.actions.single())
                    assertEquals(data.hex(), raw.dataHex)
                    assertEquals(ix.keys, raw.accounts)
                    assertEquals(RiskCode.V_UNKNOWN_PROGRAM, result.flags.single().code)
                }
                for (size in bytes.indices) check(bytes.copyOf(size))
                check(bytes + byteArrayOf(0))
            }
        }
    }

    @Test
    fun `unregistered and unsupported programs preserve all raw bytes and flags`() {
        val ix = instruction(loader.cases("decode-core/system.json")[0].jsonObject)
        val empty = DecoderRegistry()
        val decoded = empty.decode(ix)
        val raw = assertIs<DecodedActionUnknown>(decoded.actions.single())
        assertEquals(ix.programId, raw.programId)
        assertEquals(ix.keys, raw.accounts)
        assertEquals(decodeBase64(ix.dataB64).hex(), raw.dataHex)
        assertEquals("unregisteredProgram", decoded.flags.single().evidence["reason"])
        assertFailsWith<IllegalArgumentException> { empty.register(Programs.SYSTEM) { _, _ -> null }.register(Programs.SYSTEM) { _, _ -> null } }
        val result = registry.decode(ix.copy(programId = Address(Programs.TOKEN_2022), dataB64 = "GgAB"))
        assertIs<DecodedActionUnknown>(result.actions.single())
        assertEquals("unsupportedOrMalformedInstruction", result.flags.single().evidence["reason"])
        assertFailsWith<IllegalArgumentException> { registry.decode(ix.copy(dataB64 = "Ag")) }
    }

    @Test
    fun `missing accounts and inconsistent token metadata fail closed`() {
        for (path in files.filter { !it.endsWith("compute-budget.json") && !it.endsWith("memo.json") }) {
            val case = loader.cases(path)[0].jsonObject
            assertIs<DecodedActionUnknown>(registry.decode(instruction(case).copy(keys = emptyList())).actions.single(), path)
        }
        val case = loader.cases("decode-core/token.json").map { it.jsonObject }.single {
            it.getValue("name").jsonPrimitive.content == "transfer_checked_fraction"
        }
        val ix = instruction(case)
        val ctx = context(case.getValue("input").jsonObject)
        val asset = ctx.assets.values.single()
        assertIs<DecodedActionUnknown>(registry.decode(ix, ctx.copy(assets = mapOf(asset.mint.value to asset.copy(decimals = 9)))).actions.single())
        assertIs<DecodedActionUnknown>(registry.decode(ix, ctx.copy(tokenAccounts = mapOf(ix.keys[2].pubkey.value to asset.copy(decimals = 9)))).actions.single())
        val unchecked = instruction(loader.cases("decode-core/token.json")[0].jsonObject)
        assertIs<DecodedActionUnknown>(registry.decode(unchecked).actions.single())
    }

    @Test
    fun `authority and takeover actions carry danger flags`() {
        for ((path, name, code) in listOf(
            Triple("token", "approve", RiskCode.V_TOKEN_DELEGATE_OR_CLOSE),
            Triple("token", "close_account", RiskCode.V_TOKEN_DELEGATE_OR_CLOSE),
            Triple("token", "set_remove_mint_authority", RiskCode.V_AUTHORITY_CHANGE),
            Triple("system", "assign", RiskCode.V_VAULT_TAKEOVER),
            Triple("system", "allocate", RiskCode.V_VAULT_TAKEOVER))) {
            val case = loader.cases("decode-core/$path.json").map { it.jsonObject }.single { it.getValue("name").jsonPrimitive.content == name }
            val flag = registry.decode(instruction(case)).flags.single()
            assertEquals(code, flag.code)
            assertEquals(Severity.V_danger, flag.severity)
            assertEquals(RiskFlagEnforcement.V_advisory, flag.enforcement)
        }
    }

    @Test
    fun `ATA substitution invalid UTF8 and reserved token authority types remain unknown`() {
        val ata = instruction(loader.cases("decode-core/ata.json")[0].jsonObject)
        for (index in listOf(1, 4, 5)) {
            val keys = ata.keys.toMutableList()
            keys[index] = keys[index].copy(pubkey = ata.keys[0].pubkey)
            assertIs<DecodedActionUnknown>(registry.decode(ata.copy(keys = keys)).actions.single())
        }
        val memo = instruction(loader.cases("decode-core/memo.json")[0].jsonObject)
        assertIs<DecodedActionUnknown>(registry.decode(memo.copy(dataB64 = "/w==")).actions.single())
        val set = loader.cases("decode-core/token-2022.json").map { it.jsonObject }.single {
            it.getValue("name").jsonPrimitive.content == "set_account_owner"
        }.let(::instruction)
        val data = decodeBase64(set.dataB64)
        data[1] = 255.toByte()
        assertIs<DecodedActionUnknown>(registry.decode(set.copy(dataB64 = Base64.getEncoder().encodeToString(data))).actions.single())
    }

    @Test
    fun `memo UTF8 BOM handling matches the TypeScript decoder`() {
        for (program in Programs.MEMOS) {
            fun decode(text: String): String = assertIs<DecodedActionMemo>(registry.decode(Ix(Address(program), emptyList(),
                Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8)))).actions.single()).detail
            assertEquals("Note", decode("\uFEFFNote"))
            assertEquals("\uFEFFNote", decode("\uFEFF\uFEFFNote"))
            assertEquals("In\uFEFFside", decode("In\uFEFFside"))
        }
    }

    @TestFactory
    fun `Jupiter rejects substituted accounts privileges and hidden option fields`(): List<DynamicTest> =
        loader.cases("decode-jupiter/ix.json").map { item ->
            val case = item.jsonObject
            DynamicTest.dynamicTest("Jupiter tamper/${case.getValue("name").jsonPrimitive.content}") {
                val ix = instruction(case)
                for (index in ix.keys.indices) {
                    val keys = ix.keys.toMutableList()
                    keys[index] = keys[index].copy(pubkey = Address(Programs.SYSTEM))
                    if (ix.keys[index].pubkey != Address(Programs.SYSTEM))
                        assertIs<DecodedActionUnknown>(registry.decode(ix.copy(keys = keys)).actions.single(), "key $index")
                    keys[index] = ix.keys[index].copy(isSigner = !ix.keys[index].isSigner)
                    assertIs<DecodedActionUnknown>(registry.decode(ix.copy(keys = keys)).actions.single(), "signer $index")
                    keys[index] = ix.keys[index].copy(isWritable = !ix.keys[index].isWritable)
                    assertIs<DecodedActionUnknown>(registry.decode(ix.copy(keys = keys)).actions.single(), "writable $index")
                }
                val bytes = decodeBase64(ix.dataB64)
                val increase = bytes.size == 42
                val option = if (increase) 33 else 32
                val invalid = bytes.copyOf().also { it[option] = 2 }
                assertIs<DecodedActionUnknown>(registry.decode(ix.copy(dataB64 = Base64.getEncoder().encodeToString(invalid))).actions.single())
                // A valid Some minimum-output option is unsupported, never hidden in an open/close label.
                val some = bytes.copyOfRange(0, option) + byteArrayOf(1) + ByteArray(8) + bytes.copyOfRange(option + 1, bytes.size)
                assertIs<DecodedActionUnknown>(registry.decode(ix.copy(dataB64 = Base64.getEncoder().encodeToString(some))).actions.single())
                if (!increase) {
                    val invalidBool = bytes.copyOf().also { it[34] = 2 }
                    assertIs<DecodedActionUnknown>(registry.decode(ix.copy(dataB64 = Base64.getEncoder().encodeToString(invalidBool))).actions.single())
                    val noEntire = bytes.copyOfRange(0, 33) + byteArrayOf(0) + bytes.copyOfRange(35, bytes.size)
                    assertIs<DecodedActionUnknown>(registry.decode(ix.copy(dataB64 = Base64.getEncoder().encodeToString(noEntire))).actions.single())
                }
            }
        }

    @Test
    fun `decoding a whole message preserves action and risk order`() {
        val cases = listOf("assign", "transfer_one_lamport").map { name -> loader.cases("decode-core/system.json")
            .map { it.jsonObject }.single { it.getValue("name").jsonPrimitive.content == name } }
        val decoded = registry.decodeAll(cases.map(::instruction))
        assertEquals(listOf("system.takeover", "transfer"), decoded.actions.map { it.kind })
        assertEquals(listOf(RiskCode.V_VAULT_TAKEOVER), decoded.flags.map { it.code })
    }

    private fun u32Le(v: Long): ByteArray = byteArrayOf(
        (v and 0xff).toByte(),
        ((v ushr 8) and 0xff).toByte(),
        ((v ushr 16) and 0xff).toByte(),
        ((v ushr 24) and 0xff).toByte(),
    )

    private fun u64Le(v: Long): ByteArray = ByteArray(8) { i -> ((v ushr (i * 8)) and 0xff).toByte() }

    private fun bincodeSeed(text: String): ByteArray {
        val bytes = text.toByteArray(Charsets.UTF_8)
        return u64Le(bytes.size.toLong()) + bytes
    }

    @Test
    fun `system nonce instructions keep raw bytes and raise NONCE_USE`() {
        val nonceAccount = Address(Base58.encode(ByteArray(32) { 11 }))
        val authority = Address(Base58.encode(ByteArray(32) { 12 }))
        val newAuth = Address(Base58.encode(ByteArray(32) { 13 }))
        val keys = listOf(
            IxKey(nonceAccount, isSigner = false, isWritable = true),
            IxKey(authority, isSigner = true, isWritable = false),
        )
        val cases = listOf(
            "Advance Nonce" to u32Le(4),
            "Withdraw From Nonce" to (u32Le(5) + u64Le(500)),
            "Initialize Nonce" to (u32Le(6) + Base58.address(authority.value)),
            "Authorize Nonce" to (u32Le(7) + Base58.address(newAuth.value)),
            "Upgrade Nonce" to u32Le(12),
        )
        for ((op, data) in cases) {
            val ix = Ix(Address(Programs.SYSTEM), keys, Base64.getEncoder().encodeToString(data))
            val res = registry.decode(ix)
            assertIs<DecodedActionUnknown>(res.actions.single(), op)
            assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM, RiskCode.V_NONCE_USE), res.flags.map { it.code }, op)
            assertEquals("unsupportedOrMalformedInstruction", res.flags[0].evidence["reason"], op)
            assertEquals(nonceAccount.value, res.flags[1].evidence["account"], op)
            assertEquals(op, res.flags[1].evidence["op"], op)
            // Trailing byte fails closed to UNKNOWN_PROGRAM only.
            val trailing = registry.decode(ix.copy(dataB64 = Base64.getEncoder().encodeToString(data + byteArrayOf(0))))
            assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), trailing.flags.map { it.code }, "$op trailing")
        }
        // Empty account list yields UNKNOWN_PROGRAM only.
        val emptyKeys = Ix(Address(Programs.SYSTEM), emptyList(), Base64.getEncoder().encodeToString(u32Le(4)))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), registry.decode(emptyKeys).flags.map { it.code })
    }

    @Test
    fun `loader stake and vote authority instructions carry AUTHORITY_CHANGE`() {
        val target = Address(Base58.encode(ByteArray(32) { 21 }))
        val current = Address(Base58.encode(ByteArray(32) { 22 }))
        val next = Address(Base58.encode(ByteArray(32) { 23 }))
        val program = Address(Base58.encode(ByteArray(32) { 24 }))
        val keys4 = listOf(
            IxKey(target, isSigner = false, isWritable = true),
            IxKey(current, isSigner = false, isWritable = false),
            IxKey(next, isSigner = true, isWritable = false),
            IxKey(program, isSigner = false, isWritable = true),
        )

        // BPF Upgradeable Loader: SetAuthority, SetAuthorityChecked, immutable removal, and Close program.
        val loaderSet = registry.decode(Ix(Address(Programs.BPF_UPGRADEABLE_LOADER), keys4.take(3), Base64.getEncoder().encodeToString(u32Le(4))))
        assertIs<DecodedActionUnknown>(loaderSet.actions.single())
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM, RiskCode.V_AUTHORITY_CHANGE), loaderSet.flags.map { it.code })
        assertEquals("program-upgrade-authority", loaderSet.flags[1].evidence["role"])
        assertEquals(next.value, loaderSet.flags[1].evidence["to"])

        val loaderImmutable = registry.decode(Ix(Address(Programs.BPF_UPGRADEABLE_LOADER), keys4.take(2), Base64.getEncoder().encodeToString(u32Le(4))))
        assertEquals("none", loaderImmutable.flags[1].evidence["to"])

        val loaderCloseProgram = registry.decode(Ix(Address(Programs.BPF_UPGRADEABLE_LOADER), keys4, Base64.getEncoder().encodeToString(u32Le(5))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM, RiskCode.V_AUTHORITY_CHANGE), loaderCloseProgram.flags.map { it.code })
        assertEquals(Programs.BPF_UPGRADEABLE_LOADER, loaderCloseProgram.flags[1].evidence["programId"])
        assertTrue(loaderCloseProgram.flags[1].evidence["detail"]!!.contains(program.value))

        val loaderCloseBuffer = registry.decode(Ix(Address(Programs.BPF_UPGRADEABLE_LOADER), keys4.take(3), Base64.getEncoder().encodeToString(u32Le(5))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), loaderCloseBuffer.flags.map { it.code })

        // Stake: Authorize, AuthorizeWithSeed, AuthorizeChecked, AuthorizeCheckedWithSeed.
        val stakeAuth = registry.decode(Ix(Address(Programs.STAKE), keys4.take(3),
            Base64.getEncoder().encodeToString(u32Le(1) + Base58.address(next.value) + u32Le(1))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM, RiskCode.V_AUTHORITY_CHANGE), stakeAuth.flags.map { it.code })
        assertEquals("stake-withdrawer", stakeAuth.flags[1].evidence["role"])
        assertEquals(next.value, stakeAuth.flags[1].evidence["to"])

        val stakeSeed = registry.decode(Ix(Address(Programs.STAKE), keys4.take(3),
            Base64.getEncoder().encodeToString(u32Le(8) + Base58.address(next.value) + u32Le(0) + bincodeSeed("stake-0") + Base58.address(program.value))))
        assertEquals("stake-staker", stakeSeed.flags[1].evidence["role"])

        val stakeChecked = registry.decode(Ix(Address(Programs.STAKE), keys4,
            Base64.getEncoder().encodeToString(u32Le(10) + u32Le(1))))
        assertEquals(program.value, stakeChecked.flags[1].evidence["to"])

        val stakeSeedTooLong = registry.decode(Ix(Address(Programs.STAKE), keys4,
            Base64.getEncoder().encodeToString(u32Le(11) + u32Le(1) + bincodeSeed("a".repeat(33)) + Base58.address(program.value))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), stakeSeedTooLong.flags.map { it.code })

        // Vote: Withdrawer authorize variants, non-withdrawer voter/BLS, and CommissionCollector redirect vs self.
        val voteWithdrawer = registry.decode(Ix(Address(Programs.VOTE), keys4.take(3),
            Base64.getEncoder().encodeToString(u32Le(1) + Base58.address(next.value) + u32Le(1))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM, RiskCode.V_AUTHORITY_CHANGE), voteWithdrawer.flags.map { it.code })
        assertEquals("vote-withdrawer", voteWithdrawer.flags[1].evidence["role"])

        val voteVoter = registry.decode(Ix(Address(Programs.VOTE), keys4.take(3),
            Base64.getEncoder().encodeToString(u32Le(1) + Base58.address(next.value) + u32Le(0))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), voteVoter.flags.map { it.code })

        val voteBls = registry.decode(Ix(Address(Programs.VOTE), keys4.take(3),
            Base64.getEncoder().encodeToString(u32Le(1) + Base58.address(next.value) + u32Le(2) + ByteArray(144))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), voteBls.flags.map { it.code })

        val voteRedirect = registry.decode(Ix(Address(Programs.VOTE), keys4.take(3),
            Base64.getEncoder().encodeToString(u32Le(17) + u32Le(0))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM, RiskCode.V_AUTHORITY_CHANGE), voteRedirect.flags.map { it.code })
        assertEquals("vote-commission-collector", voteRedirect.flags[1].evidence["role"])
        assertEquals(current.value, voteRedirect.flags[1].evidence["to"])

        val voteSelfKeys = listOf(keys4[0], keys4[0].copy(isWritable = false), keys4[2])
        val voteSelf = registry.decode(Ix(Address(Programs.VOTE), voteSelfKeys,
            Base64.getEncoder().encodeToString(u32Le(17) + u32Le(1))))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), voteSelf.flags.map { it.code })
    }
}
