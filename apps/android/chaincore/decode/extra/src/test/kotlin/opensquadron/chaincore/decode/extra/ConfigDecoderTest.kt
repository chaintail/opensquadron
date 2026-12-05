package opensquadron.chaincore.decode.extra

import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.accounts.AccountDecodeException
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.StoredMember
import opensquadron.chaincore.accounts.StoredPermissions
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.testsupport.VectorLoader
import opensquadron.chaincore.tx.wire.SquadsPda
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.*

class ConfigDecoderTest {
    private val root = VectorLoader.repositoryRoot()
    private val loader = VectorLoader()
    private val fixtures = CoreFixtureLoader { name ->
        Files.readString(root.resolve("packages/contracts/fixtures/core/$name"))
    }
    private val snapshot = fixtures.snapshot()
    private val treasurer = snapshot.members[0].key
    private val controller = snapshot.members[1].key
    private val director = snapshot.members[2].key
    private val agent = snapshot.members[3].key
    private val limit = snapshot.spendingLimits[0]
    private val usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    private val assets = mapOf(usdc to AssetRef(AssetMint(usdc), "USDC", 6L))
    private val newKey = Address("BZ2azrCVtHjfMVCPi7DefsMTS9xcHzVrZwnPZFogCjBj")
    private val wording = WordingRenderer()

    private val verifiedContext = ConfigContext(assets, SpendingLimitBaseline.Verified)

    private fun describeOne(action: ConfigAction, context: ConfigContext = verifiedContext): DecodedActionConfig {
        val decoded = describeConfigActions(listOf(action), snapshot, context).single()
        ContractJson.validate("DecodedAction", ContractJson.encodeToElement<DecodedAction>(decoded))
        return decoded
    }

    @Test
    fun `addMember lists the new key and its permissions`() {
        val decoded = describeOne(
            ConfigActionAddMember(newMember = MemberPermissions(newKey, initiate = true, vote = false, execute = false))
        )
        assertEquals(ConfigOp.V_addMember, decoded.op)
        assertEquals("4 members", decoded.before)
        assertEquals("5 members; ${newKey.value} with Initiate only", decoded.after)
        assertEquals(
            "5 members; ${newKey.value} with all permissions",
            describeOne(
                ConfigActionAddMember(newMember = MemberPermissions(newKey, initiate = true, vote = true, execute = true))
            ).after,
        )
        assertTrue(
            describeOne(
                ConfigActionAddMember(newMember = MemberPermissions(treasurer, initiate = true, vote = false, execute = false))
            ).after.contains("already a member")
        )
        assertEquals("no permissions", permissionWords(initiate = false, vote = false, execute = false))
        assertEquals("Vote only", permissionWords(initiate = false, vote = true, execute = false))
        assertEquals("Execute only", permissionWords(initiate = false, vote = false, execute = true))
        assertEquals("Initiate and Vote", permissionWords(initiate = true, vote = true, execute = false))
        assertEquals("Initiate and Execute", permissionWords(initiate = true, vote = false, execute = true))
        assertEquals("Vote and Execute", permissionWords(initiate = false, vote = true, execute = true))
        assertEquals("all permissions", permissionWords(initiate = true, vote = true, execute = true))
    }

    @Test
    fun `removeMember names spending limits still referencing key and insufficient remaining voters`() {
        val decoded = describeOne(ConfigActionRemoveMember(oldMember = treasurer))
        assertEquals(ConfigOp.V_removeMember, decoded.op)
        assertEquals("4 members; ${treasurer.value} has all permissions", decoded.before)
        assertEquals("3 members; 1 spending limit still names this key", decoded.after)
        assertEquals("3 members", describeOne(ConfigActionRemoveMember(oldMember = agent)).after)
        assertTrue(describeOne(ConfigActionRemoveMember(oldMember = newKey)).after.contains("not a member"))

        val highThreshold = snapshot.copy(threshold = 3L)
        val tooFew = describeConfigActions(
            listOf(ConfigActionRemoveMember(oldMember = director)),
            highThreshold,
            verifiedContext,
        ).single()
        assertTrue(tooFew.after.contains("3 approvals are needed but only 2 voters would remain, so the action fails"))

        val twoLimits = snapshot.copy(spendingLimits = listOf(limit, limit.copy(address = newKey)))
        val pluralNaming = describeConfigActions(
            listOf(ConfigActionRemoveMember(oldMember = treasurer)),
            twoLimits,
            verifiedContext,
        ).single()
        assertEquals("3 members; 2 spending limits still name this key", pluralNaming.after)
    }

    @Test
    fun `changeThreshold shows approvals against voters and flags invalid bounds`() {
        val decoded = describeOne(ConfigActionChangeThreshold(newThreshold = 3L))
        assertEquals(ConfigOp.V_changeThreshold, decoded.op)
        assertEquals("2 approvals of 3 voters", decoded.before)
        assertEquals("3 approvals of 3 voters", decoded.after)
        assertTrue(describeOne(ConfigActionChangeThreshold(newThreshold = 4L)).after.endsWith("so the action fails"))
        assertTrue(describeOne(ConfigActionChangeThreshold(newThreshold = 0L)).after.endsWith("so the action fails"))
    }

    @Test
    fun `setTimeLock shows the wait in words`() {
        val decoded = describeOne(ConfigActionSetTimeLock(newTimeLock = 90000L))
        assertEquals(ConfigOp.V_setTimeLock, decoded.op)
        assertEquals("10 minutes", decoded.before)
        assertEquals("1 day 1 hour", decoded.after)
        assertEquals("no wait", describeOne(ConfigActionSetTimeLock(newTimeLock = 0L)).after)
        assertEquals("1 day 1 hour 1 minute 1 second", durationWords(90061L))
        assertEquals("49710 days 6 hours 28 minutes 15 seconds", durationWords(4294967295L))
        assertFailsWith<IllegalArgumentException> { durationWords(-1L) }
    }

    @Test
    fun `setRentCollector shows both collectors and the cleared case`() {
        val decoded = describeOne(ConfigActionSetRentCollector(newRentCollector = newKey))
        assertEquals(ConfigOp.V_setRentCollector, decoded.op)
        assertEquals(snapshot.rentCollector?.value, decoded.before)
        assertEquals(newKey.value, decoded.after)
        val cleared = describeOne(ConfigActionSetRentCollector(newRentCollector = null))
        assertEquals("none; returned rent goes to the proposal's creator", cleared.after)
        val fromNone = describeConfigActions(
            listOf(ConfigActionSetRentCollector(newRentCollector = newKey)),
            snapshot.copy(rentCollector = null),
        ).single()
        assertEquals("none; returned rent goes to the proposal's creator", fromNone.before)
        assertEquals(newKey.value, fromNone.after)
    }

    @Test
    fun `addSpendingLimit shows token SOL and raw units across periods`() {
        val decoded = describeOne(
            ConfigActionAddSpendingLimit(
                createKey = newKey,
                vaultIndex = 1L,
                mint = AssetMint(usdc),
                amount = U64("1500000"),
                period = SpendingLimitPeriod.V_week,
                members = listOf(controller),
                destinations = emptyList(),
            )
        )
        assertEquals(ConfigOp.V_addSpendingLimit, decoded.op)
        assertEquals("1 spending limit", decoded.before)
        assertEquals(
            "2 spending limits; new: 1.5 USDC per week from vault 1 for 1 member (${controller.value}) to any destination",
            decoded.after,
        )
        val sol = describeOne(
            ConfigActionAddSpendingLimit(
                createKey = newKey,
                vaultIndex = 0L,
                mint = AssetMint("SOL"),
                amount = U64("2500000000"),
                period = SpendingLimitPeriod.V_oneTime,
                members = emptyList(),
                destinations = listOf(newKey),
            ),
            ConfigContext(spendingLimitBaseline = SpendingLimitBaseline.Verified),
        )
        assertTrue(sol.after.contains("new: 2.5 SOL once from vault 0 for no members () to 1 destination (${newKey.value})"))

        val raw = describeOne(
            ConfigActionAddSpendingLimit(
                createKey = newKey,
                vaultIndex = 0L,
                mint = AssetMint(usdc),
                amount = U64("7"),
                period = SpendingLimitPeriod.V_day,
                members = emptyList(),
                destinations = emptyList(),
            ),
            ConfigContext(spendingLimitBaseline = SpendingLimitBaseline.Verified),
        )
        assertTrue(raw.after.contains("7 raw units of $usdc per day"))
    }

    @Test
    fun `removeSpendingLimit shows the limit removed and handles unknown limits`() {
        val decoded = describeOne(ConfigActionRemoveSpendingLimit(spendingLimit = limit.address))
        assertEquals(ConfigOp.V_removeSpendingLimit, decoded.op)
        assertTrue(decoded.before.startsWith("1 spending limit; 5000 USDC per month from vault 0 for 1 member"))
        assertEquals("0 spending limits; ${limit.address.value} removed", decoded.after)
        assertTrue(
            describeOne(ConfigActionRemoveSpendingLimit(spendingLimit = newKey))
                .after.contains("not a spending limit of this squadron")
        )
    }

    @Test
    fun `actions in one proposal build sequentially on each other`() {
        val decoded = describeConfigActions(
            listOf(
                ConfigActionAddMember(newMember = MemberPermissions(newKey, initiate = true, vote = true, execute = false)),
                ConfigActionChangeThreshold(newThreshold = 4L),
                ConfigActionRemoveMember(oldMember = newKey),
            ),
            snapshot,
            verifiedContext,
        )
        assertEquals("2 approvals of 4 voters", decoded[1].before)
        assertEquals("5 members; ${newKey.value} has Initiate and Vote", decoded[2].before)
        assertTrue(decoded[2].after.contains("4 approvals are needed but only 3 voters would remain"))
    }

    @Test
    fun `contract fixture config proposal matches exact decoded action and wording`() {
        val fixtureAction = assertIs<DecodedActionConfig>(fixtures.proposals()[0].actions[0])
        val beforeAgent = snapshot.copy(members = snapshot.members.filter { it.key != agent })
        val decoded = describeConfigActions(
            listOf(ConfigActionAddMember(newMember = MemberPermissions(agent, initiate = true, vote = false, execute = false))),
            beforeAgent,
        ).single()
        assertEquals(fixtureAction, decoded)

        val rendered = wording.describe(decoded)
        assertEquals("Add a member", rendered.title)
        assertEquals(listOf("Now: 3 members", "After: 4 members; ${agent.value} with Initiate only"), rendered.lines)
    }

    @Test
    fun `config proposal created by Initiate-only key raises AGENT_CONFIG_PROPOSAL`() {
        val flags = configProposalFlags(agent, snapshot)
        assertEquals(1, flags.size)
        val expected = RiskFlag(
            code = RiskCode.V_AGENT_CONFIG_PROPOSAL,
            severity = Severity.V_danger,
            enforcement = RiskFlagEnforcement.V_advisory,
            evidence = mapOf(
                "creator" to agent.value,
                "permissions" to "Initiate only",
                "memberKind" to "agent",
                "label" to "Treasury agent",
            ),
        )
        assertEquals(expected, flags.single())
        ContractJson.validate("RiskFlag", ContractJson.encodeToElement(flags.single()))

        val result = decodeConfigProposal(
            ConfigProposalInput(
                creator = agent,
                actions = listOf(ConfigActionChangeThreshold(newThreshold = 1L)),
                snapshot = snapshot,
            )
        )
        assertEquals(listOf(RiskCode.V_AGENT_CONFIG_PROPOSAL), result.flags.map { it.code })
        assertEquals(1, result.actions.size)

        // Human member with Initiate-only permissions also raises the flag without relying on kind or label.
        val humanInitiateOnly = snapshot.copy(
            members = snapshot.members + Member(newKey, initiate = true, vote = false, execute = false, kind = MemberKind.V_human)
        )
        val humanFlag = configProposalFlags(newKey, humanInitiateOnly).single()
        assertEquals("human", humanFlag.evidence["memberKind"])
        assertNull(humanFlag.evidence["label"])

        for (key in listOf(treasurer, controller, director, newKey)) {
            assertTrue(configProposalFlags(key, snapshot).isEmpty())
        }
        assertFalse(isInitiateOnly(initiate = true, vote = false, execute = true))
        assertFalse(isInitiateOnly(initiate = false, vote = false, execute = false))
    }

    @TestFactory
    fun `all eight ConfigTransaction golden vectors decode end-to-end with wording`(): List<DynamicTest> {
        val cases = (loader.load("squads/accounts.json").getValue("cases") as JsonArray)
            .map { it.jsonObject }
            .filter { it.getValue("input").jsonObject.getValue("accountType").jsonPrimitive.content == "ConfigTransaction" }
        assertEquals(8, cases.size)
        return cases.map { case ->
            val name = case.getValue("name").jsonPrimitive.content
            DynamicTest.dynamicTest("vector/$name") {
                val input = case.getValue("input").jsonObject
                val expected = case.getValue("expected").jsonObject
                val multisig = Address(expected.getValue("multisig").jsonPrimitive.content)
                val creator = Address(expected.getValue("creator").jsonPrimitive.content)
                val index = expected.getValue("index").jsonPrimitive.content
                val rawHex = input.getValue("dataHex").jsonPrimitive.content
                val rawBytes = rawHex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
                val txPda = Address(SquadsPda.transaction(multisig.value, index).pubkey)
                val accountInfo = AccountInfo(
                    address = txPda,
                    owner = Address(SquadsAccounts.PROGRAM_ID),
                    lamports = U64("1000000"),
                    executable = false,
                    dataB64 = Base64.getEncoder().encodeToString(rawBytes),
                    slot = 1L,
                )
                val vectorSnapshot = snapshot.copy(
                    multisig = multisig,
                    members = listOf(
                        Member(creator, initiate = true, vote = false, execute = false, kind = MemberKind.V_agent),
                        Member(Address("HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz"), initiate = true, vote = true, execute = true, kind = MemberKind.V_human),
                        Member(controller, initiate = true, vote = true, execute = true, kind = MemberKind.V_human),
                    ),
                    spendingLimits = listOf(
                        limit.copy(address = Address("6o236GfdaRQC5U4nTv4zYaVhFZyjyiAGoM4fSNTDQyq6")),
                    ),
                )
                val decoded = decodeConfigTransaction(accountInfo, vectorSnapshot, verifiedContext)
                assertEquals(creator, decoded.creator)
                assertEquals(U64(index), decoded.index)
                assertEquals(1, decoded.actions.size)
                assertEquals(1, decoded.configActions.size)
                assertEquals(listOf(RiskCode.V_AGENT_CONFIG_PROPOSAL), decoded.flags.map { it.code })
                ContractJson.validate("DecodedAction[]", ContractJson.encodeToElement<List<DecodedAction>>(decoded.actions))
                ContractJson.validate("ConfigAction", ContractJson.encodeToElement(decoded.configActions.single()))
                val description = wording.describe(decoded.actions.single())
                assertTrue(description.title.isNotEmpty())
                assertEquals(2, description.lines.size)
            }
        }
    }

    @Test
    fun `combined seven-action ConfigTransaction account decodes all ops and rejects mismatches`() {
        val data = buildConfigTransactionBytes(
            multisig = snapshot.multisig.value,
            creator = agent.value,
            index = 9L,
            actions = listOf(
                encodeAddMember(newKey.value, 1),
                encodeRemoveMember(treasurer.value),
                encodeChangeThreshold(3),
                encodeSetTimeLock(3600L),
                encodeAddSpendingLimit(
                    createKey = newKey.value,
                    vaultIndex = 0,
                    mint = SquadsPda.SYSTEM_PROGRAM,
                    amount = 1_000_000_000L,
                    period = 1,
                    members = listOf(controller.value),
                    destinations = emptyList(),
                ),
                encodeRemoveSpendingLimit(limit.address.value),
                encodeSetRentCollector(newKey.value),
            ),
        )
        val pda = Address(SquadsPda.transaction(snapshot.multisig.value, "9").pubkey)
        val info = AccountInfo(
            address = pda,
            owner = Address(SquadsAccounts.PROGRAM_ID),
            lamports = U64("1000000"),
            executable = false,
            dataB64 = Base64.getEncoder().encodeToString(data),
            slot = 1L,
        )
        val decoded = decodeConfigTransaction(info, snapshot, verifiedContext)
        assertEquals(
            listOf(
                ConfigOp.V_addMember,
                ConfigOp.V_removeMember,
                ConfigOp.V_changeThreshold,
                ConfigOp.V_setTimeLock,
                ConfigOp.V_addSpendingLimit,
                ConfigOp.V_removeSpendingLimit,
                ConfigOp.V_setRentCollector,
            ),
            decoded.actions.map { it.op },
        )
        assertEquals(agent, decoded.creator)
        assertEquals(U64("9"), decoded.index)
        assertEquals(listOf(RiskCode.V_AGENT_CONFIG_PROPOSAL), decoded.flags.map { it.code })
        val addLimit = assertIs<ConfigActionAddSpendingLimit>(decoded.configActions[4])
        assertEquals(AssetMint("SOL"), addLimit.mint)
        assertEquals(SpendingLimitPeriod.V_day, addLimit.period)
        assertEquals(U64("1000000000"), addLimit.amount)
        assertEquals(ConfigActionSetRentCollector(newRentCollector = newKey), decoded.configActions[6])
        ContractJson.validate("DecodedAction[]", ContractJson.encodeToElement<List<DecodedAction>>(decoded.actions))
        decoded.configActions.forEach { ContractJson.validate("ConfigAction", ContractJson.encodeToElement(it)) }

        // Tampering and mismatch rejections.
        assertFailsWith<IllegalArgumentException> { decodeConfigTransaction(info.copy(address = newKey), snapshot) }
        assertFailsWith<IllegalArgumentException> { decodeConfigTransaction(info, snapshot.copy(multisig = newKey)) }
        assertFailsWith<AccountDecodeException> { decodeConfigTransaction(info.copy(owner = newKey), snapshot) }
        assertFailsWith<IllegalArgumentException> { decodeConfigTransaction(info.copy(dataB64 = "Ag"), snapshot) }
        assertFailsWith<IllegalArgumentException> {
            configActionFromChain(StoredConfigAction.AddMember(StoredMember(newKey.value, StoredPermissions(8))))
        }
        assertFailsWith<IllegalArgumentException> {
            configActionFromChain(
                StoredConfigAction.AddSpendingLimit(
                    createKey = newKey.value,
                    vaultIndex = 0,
                    mint = usdc,
                    amount = "10",
                    period = 4,
                    members = emptyList(),
                    destinations = emptyList(),
                )
            )
        }
    }

    @Test
    fun `unverified spending-limit baseline shows unknown effect and raises incomplete flag`() {
        val partial = snapshot.copy(spendingLimits = emptyList())

        val removeLimit = decodeConfigProposal(
            ConfigProposalInput(
                creator = treasurer,
                actions = listOf(ConfigActionRemoveSpendingLimit(spendingLimit = limit.address)),
                snapshot = partial,
            ),
        )
        val removeLimitAction = assertIs<DecodedActionConfig>(removeLimit.actions.single())
        assertFalse(removeLimitAction.before.contains("0 spending limits"))
        assertFalse(removeLimitAction.after.contains("No change:"))
        assertFalse(removeLimitAction.after.contains("the action fails"))
        assertTrue(removeLimitAction.after.contains("Unknown effect"))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), removeLimit.flags.map { it.code })
        assertEquals("unverifiedSpendingLimitBaseline", removeLimit.flags.single().evidence["reason"])

        val removeMember = decodeConfigProposal(
            ConfigProposalInput(
                creator = treasurer,
                actions = listOf(ConfigActionRemoveMember(oldMember = controller)),
                snapshot = partial,
            ),
        )
        val removeMemberAction = assertIs<DecodedActionConfig>(removeMember.actions.single())
        assertTrue(removeMemberAction.after.contains("retained spending rights are unknown"))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), removeMember.flags.map { it.code })

        val addLimit = decodeConfigProposal(
            ConfigProposalInput(
                creator = treasurer,
                actions = listOf(
                    ConfigActionAddSpendingLimit(
                        createKey = newKey,
                        vaultIndex = 0L,
                        mint = AssetMint("SOL"),
                        amount = U64("1000000000"),
                        period = SpendingLimitPeriod.V_day,
                        members = listOf(controller),
                        destinations = emptyList(),
                    ),
                ),
                snapshot = partial,
            ),
        )
        val addLimitAction = assertIs<DecodedActionConfig>(addLimit.actions.single())
        assertFalse(addLimitAction.before.contains("0 spending limits"))
        assertEquals(listOf(RiskCode.V_UNKNOWN_PROGRAM), addLimit.flags.map { it.code })

        // Non-spending-limit actions do not depend on the spending-limit baseline.
        val changeThreshold = decodeConfigProposal(
            ConfigProposalInput(
                creator = treasurer,
                actions = listOf(ConfigActionChangeThreshold(newThreshold = 3L)),
                snapshot = partial,
            ),
        )
        assertTrue(changeThreshold.flags.isEmpty())
    }

    private fun buildConfigTransactionBytes(
        multisig: String,
        creator: String,
        index: Long,
        actions: List<ByteArray>,
    ): ByteArray {
        val disc = MessageDigest.getInstance("SHA-256").digest("account:ConfigTransaction".toByteArray()).copyOf(8)
        val header = ByteBuffer.allocate(8 + 32 + 32 + 8 + 1 + 4).order(ByteOrder.LITTLE_ENDIAN)
        header.put(disc)
        header.put(Base58.address(multisig))
        header.put(Base58.address(creator))
        header.putLong(index)
        header.put(255.toByte())
        header.putInt(actions.size)
        return actions.fold(header.array()) { acc, item -> acc + item }
    }

    private fun encodeAddMember(key: String, mask: Int): ByteArray =
        byteArrayOf(0) + Base58.address(key) + byteArrayOf(mask.toByte())

    private fun encodeRemoveMember(key: String): ByteArray =
        byteArrayOf(1) + Base58.address(key)

    private fun encodeChangeThreshold(threshold: Int): ByteArray =
        ByteBuffer.allocate(3).order(ByteOrder.LITTLE_ENDIAN).put(2.toByte()).putShort(threshold.toShort()).array()

    private fun encodeSetTimeLock(timeLock: Long): ByteArray =
        ByteBuffer.allocate(5).order(ByteOrder.LITTLE_ENDIAN).put(3.toByte()).putInt(timeLock.toInt()).array()

    private fun encodeAddSpendingLimit(
        createKey: String,
        vaultIndex: Int,
        mint: String,
        amount: Long,
        period: Int,
        members: List<String>,
        destinations: List<String>,
    ): ByteArray {
        val size = 1 + 32 + 1 + 32 + 8 + 1 + 4 + members.size * 32 + 4 + destinations.size * 32
        val buf = ByteBuffer.allocate(size).order(ByteOrder.LITTLE_ENDIAN)
        buf.put(4.toByte())
        buf.put(Base58.address(createKey))
        buf.put(vaultIndex.toByte())
        buf.put(Base58.address(mint))
        buf.putLong(amount)
        buf.put(period.toByte())
        buf.putInt(members.size)
        members.forEach { buf.put(Base58.address(it)) }
        buf.putInt(destinations.size)
        destinations.forEach { buf.put(Base58.address(it)) }
        return buf.array()
    }

    private fun encodeRemoveSpendingLimit(limit: String): ByteArray =
        byteArrayOf(5) + Base58.address(limit)

    private fun encodeSetRentCollector(collector: String?): ByteArray =
        if (collector == null) byteArrayOf(6, 0) else byteArrayOf(6, 1) + Base58.address(collector)
}
