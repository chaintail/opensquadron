package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.assets.PaymentAsset
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.ADD
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.CLEAR
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.COLLECT
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.DROP
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.GRANT
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.LOCK
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.NOW
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.REMOVE
import com.opensquadron.app.feature.proposals.ConfigRecordFixture.Companion.THRESHOLD
import com.opensquadron.app.feature.sign.*
import kotlin.test.*
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.decode.core.WordingRenderer
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import org.junit.Test

internal const val CONFIG_MINT = "BQFy66vkDSfd7ZHGVHP7WqvPTgNPvaLHqbeuAABwxaAK"
internal const val CONFIG_MEMBER = "HagoJu8inM3Wyxfti6bHDyNqVMo28L2Y3JWHgGTmJdJz"
internal const val CONFIG_RECIPIENT = "Dw3csjtS1PbDCrcpApnodqe36gdPsBSNNCo8ig9PdA2A"
internal const val CONFIG_CREATED = "5upfBsjs9B1G8kg8NGgohnFBBE8q57ANFrVqeALV6fup"
internal const val CONFIG_CAP = "Original cap · 18446744073709551615 raw units per month (30 days)"

internal fun VerifiedProposalSnapshot.altered(
    view: ProposalView = proposal, actions: List<StoredConfigAction> = configActions,
    bytes: ByteArray = transactionAccountBytes, data: ByteArray = payload,
) = VerifiedProposalSnapshot(view, voters, executors, timeLockSec, slot, data, bytes,
    lookupTables, actions, chainNowMs, readAtLocalMs, members.toList())

class ConfigRecordTest {
    private fun ProposalReview.summary() = SignRules.toSummary(snapshot, projection = projection)
    private fun ProposalReview.lines() = summary().actions.single().description.lines

    @Test fun grantIdentifiesEveryTargetAndTheOriginalCapNeverCurrentRemaining() {
        val source = ConfigRecordFixture(hasLimit = true)
        val expected = listOf("Vault 255", CONFIG_CAP, "Token mint", CONFIG_MINT,
            "Allowed members", CONFIG_MEMBER, "Allowed destinations", CONFIG_RECIPIENT,
            "Spending limit account", source.limit, "Creation key", CONFIG_CREATED)
        val first = source.review()
        assertEquals(expected, first.lines())
        assertEquals(2, first.summary().approvedCount)
        assertEquals("Original settings request", first.summary().summaryTitle)
        assertEquals(emptyList(), first.choices(first.snapshot.voters.first(), NOW))
        // Adding a present-day display precision cannot rewrite an unpinned historic token amount.
        source.mintAccount = CONFIG_MINT to ByteArray(82).also { it[44] = 6; it[45] = 1 }
        assertEquals(expected, source.review().lines())
    }

    @Test fun grantReportsAllPeriodsPinnedUnitsAndOpenRecipientsWithoutRoundingU64() {
        val samples = listOf(
            Programs.SYSTEM to "18446744073.709551615 SOL once",
            PaymentAsset.USDC.mint to "18446744073709.551615 USDC per day",
            PaymentAsset.USDT.mint to "18446744073709.551615 USDT per week",
            CONFIG_MINT to "18446744073709551615 raw units per month (30 days)",
        )
        samples.forEachIndexed { period, (mint, display) ->
            val f = ConfigRecordFixture()
            // Borsh AddSpendingLimit with one member and the empty destinations vector.
            f.transaction = f.transaction.copyOf(200).also {
                Base58.address(mint).copyInto(it, 119)
                it[159] = period.toByte()
                it[196] = 0
            }
            val lines = f.review().lines()
            assertEquals("Original cap · $display", lines[1])
            assertEquals(mint != Programs.SYSTEM, mint in lines)
            assertTrue("Any destination" in lines && CONFIG_RECIPIENT !in lines)
        }
    }

    @Test fun removalReportsJustTheLimitKeyEvenIfThatAddressIsOccupiedToday() {
        val f = ConfigRecordFixture(actions = listOf(REMOVE), hasLimit = true)
        assertEquals(listOf("Spending limit account", f.limit), f.review().lines())
    }

    @Test fun multipleActionsPreserveOrderPermissionsDelayThresholdCollectorAndRemovalTargets() {
        val f = ConfigRecordFixture(actions = listOf(ADD, THRESHOLD, DROP, LOCK, COLLECT, GRANT, REMOVE, CLEAR))
        val read = f.review()
        val original = read.snapshot.payload
        val actions = read.summary().actions
        assertEquals(listOf(ConfigOp.V_addMember, ConfigOp.V_changeThreshold, ConfigOp.V_removeMember,
            ConfigOp.V_setTimeLock, ConfigOp.V_setRentCollector, ConfigOp.V_addSpendingLimit,
            ConfigOp.V_removeSpendingLimit, ConfigOp.V_setRentCollector),
            actions.map { assertIs<DecodedActionConfig>(it.action).op })
        val lines = actions.map { it.description.lines }
        assertEquals(listOf("Member", "aESvADc5FaDUo8yZHGkEpAutoScRQ4nLKH2XTKxH34g",
            "Permissions · Initiate only"), lines[0])
        assertEquals(listOf("1 approval required"), lines[1])
        assertEquals(listOf("Member", CONFIG_MEMBER), lines[2])
        assertEquals(listOf("Time lock · 1 day"), lines[3])
        assertEquals(listOf("Rent collector", "C77F3mvcGp5Lriu7Lx9byrvimdB64iAveTPoqgJQjQ7B"), lines[4])
        assertTrue(CONFIG_CAP in lines[5])
        assertEquals(listOf("Spending limit account", f.limit), lines[6])
        assertEquals(listOf("No collector. Account rent can’t be reclaimed."), lines[7])
        assertContentEquals(original, read.snapshot.payload)
        assertTrue(actions.all { it.requested != null })
    }

    @Test fun everyInactiveStatusShowsOriginalFieldsAndOnlyStaleApprovedCanStillCancel() {
        for ((status, label) in listOf("executed" to "Executed", "rejected" to "Rejected",
            "cancelled" to "Cancelled", "approved" to "Stale", "active" to "Stale", "draft" to "Stale")) {
            val read = ConfigRecordFixture(status, listOf(THRESHOLD), stale = true).review()
            assertEquals(label, read.proposal.stateLabel(NOW))
            assertEquals(listOf("1 approval required"), read.lines())
            for (voter in read.snapshot.voters) {
                val allowed = if (status == "approved") listOf(SignFlowAction.Cancel) else emptyList()
                assertEquals(allowed, read.choices(voter, NOW))
            }
        }
    }

    @Test fun currentProposalProjectionWarningsAndSigningChecksStayIntact() {
        for (status in listOf("active", "approved", "draft")) {
            val read = ConfigRecordFixture(status, listOf(THRESHOLD, LOCK)).review()
            assertTrue(read.proposal.isOpen())
            val summary = read.summary()
            val renderer = WordingRenderer()
            assertEquals(read.proposal.actions.map(renderer::describe), summary.actions.map { it.description })
            assertTrue(summary.actions.all { it.requested == null })
            assertEquals(read.proposal.flags, summary.flags)
            assertEquals(SignRules.summaryOf(read.proposal.actions), summary.summaryTitle)
            val member = read.snapshot.voters.first()
            val expected = when (status) {
                "active" -> listOf(SignFlowAction.Reject, SignFlowAction.Approve)
                "approved" -> listOf(SignFlowAction.Cancel, SignFlowAction.Execute)
                else -> emptyList()
            }
            assertEquals(expected, read.choices(member, NOW))
        }
    }

    @Test fun changingCurrentRoleDoesNotAlterHistoricApprovalsOrReconstructMemberRights() {
        val old = ConfigRecordFixture(actions = listOf(DROP)).review()
        val changed = ConfigRecordFixture(actions = listOf(DROP)).also {
            it.roster[72] = 1 // new threshold
            it.roster[132] = 1 // the proposer now has Initiate permission only
        }.review()
        assertEquals(1, changed.snapshot.voters.size)
        assertEquals(2, changed.summary().approvedCount)
        assertEquals(old.lines(), changed.lines())
        assertEquals(listOf("Member", CONFIG_MEMBER), changed.lines())
        assertTrue(changed.summary().flags.any { it.code == RiskCode.V_AGENT_CONFIG_PROPOSAL })
        assertEquals(changed.proposal.flags, changed.summary().flags)
    }

    @Test fun incompleteRecordsCannotInventDetailsFromTodaysMembershipOrPartialPayload() {
        val read = ConfigRecordFixture(actions = listOf(ADD, THRESHOLD)).review()
        val s = read.snapshot
        val p = s.proposal
        val missing = p.read.copy(accounts = p.read.accounts.filter { it.address != p.pdas.transaction })
        val replaced = p.actions.reversed()
        val candidates = listOf(
            s.altered(actions = emptyList()), s.altered(actions = s.configActions.reversed()),
            s.altered(bytes = byteArrayOf()), s.altered(data = s.payload.copyOf(1)),
            s.altered(view = p.copy(read = missing)),
            s.altered(view = p.copy(read = p.read.copy(match = false))),
            s.altered(view = p.copy(actions = replaced)), s.altered(view = p.copy(actions = emptyList())),
            s.altered(view = p.copy(index = U64("1"))), s.altered(view = p.copy(creator = Address(CONFIG_MEMBER))),
            s.altered(view = p.copy(pdas = p.pdas.copy(proposal = p.pdas.transaction))),
        )
        for (snapshot in candidates) {
            val summary = SignRules.toSummary(snapshot)
            assertTrue(summary.actions.isEmpty())
            assertEquals("Settings details unavailable", summary.summaryTitle)
            assertNull(summary.amountDisplay)
            assertNull(summary.fromDisplay)
        }
        val invented = p.actions.map { (it as DecodedActionConfig).copy(before = "role now", after = "fake grant") }
        val isolated = SignRules.toSummary(s.altered(view = p.copy(actions = invented)))
        assertEquals(read.summary().actions, isolated.actions)
    }

    @Test fun pairedReadersMustAgreeBeforeThereIsARecordOrAnAction() {
        val f = ConfigRecordFixture().also { it.disagree = true }
        assertEquals(DISAGREEMENT, assertIs<DetailRead.Problem>(f.read()).message)
    }
}
