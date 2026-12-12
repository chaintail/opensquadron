package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.create.CreationDraft
import com.opensquadron.app.feature.create.TemporaryCreationKey
import com.opensquadron.app.feature.health.healthChecks
import com.opensquadron.app.feature.limits.LimitDraft
import com.opensquadron.app.feature.limits.limitUnits
import com.opensquadron.app.feature.limits.vaultNumber
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.ui.kit.TagTone
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import opensquadron.chaincore.accounts.ProposalAccount
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.StoredProposalStatus
import opensquadron.chaincore.model.Address
import org.junit.Test

class GovernancePolicyTest {
    private val f = GovernanceFixture()

    @Test fun agentCanOnlyProposeAndIdentityMustBeConfirmedBeforeAnyOtherGrant() {
        val draft = MemberDraft(MemberChange.ADD, f.third, mask = 7)
        assertFailsWith<SendStop> { draft.request(f.snapshot).build(f.snapshot, f.actor) }
        val agent = draft.copy(automated = true, human = true).request(f.snapshot).build(f.snapshot, f.actor)
        assertEquals(listOf(addMember(f.third, 1)), agent.actions)
        val person = draft.copy(human = true).request(f.snapshot).build(f.snapshot, f.actor)
        assertEquals(listOf(addMember(f.third, 7)), person.actions)
        assertFailsWith<SendStop> { draft.copy(input = f.vault).request(f.snapshot) }
        assertFailsWith<SendStop> { ChangeRequest(addMember(f.other, 1)).build(f.snapshot, f.actor) }
    }

    @Test fun authorityOrObserverOrUnreachableThresholdRejectBeforeProposal() {
        val change = ChangeRequest(StoredConfigAction.ChangeThreshold(1))
        val controlled = f.snapshot.copy(roster = f.roster.copy(configAuthority = f.third))
        assertFalse(controlled.roster.canPropose(f.actor))
        assertFalse(f.roster.canPropose(null))
        assertFailsWith<SendStop> { change.build(controlled, f.actor) }
        assertFailsWith<SendStop> { change.build(f.snapshot, Address(f.third)) }
        assertFailsWith<SendStop> { ChangeRequest(StoredConfigAction.RemoveMember(f.other)).build(f.snapshot, f.actor) }
        for (text in listOf("0", "01", "+2", "3", " 1")) {
            assertFailsWith<SendStop> { MemberDraft(MemberChange.THRESHOLD, text).request(f.snapshot) }
        }
        assertEquals(7_776_000L, parseDelay("7776000"))
        for (text in listOf("", "-1", "7776001", "1.2", "00", "01")) {
            assertFailsWith<SendStop> { parseDelay(text) }
        }
    }

    @Test fun removalAndRoleChangeRevokeEverySharedAllowanceAndRetainOthers() {
        val shared = f.addLimit(f.limitRow(members = listOf(f.other, f.actor.value)))
        val owned = f.addLimit(f.limitRow(key = f.payee))
        f.addLimit(f.limitRow(members = listOf(f.actor.value), key = f.actor.value))
        val snapshot = f.snapshot.copy(roster = f.roster.copy(threshold = 1))
        val revoked = listOf(shared, owned).sortedBy { it.address }.map { StoredConfigAction.RemoveSpendingLimit(it.address) }
        val remove = StoredConfigAction.RemoveMember(f.other)
        val removal = ChangeRequest(remove).build(snapshot, f.actor)
        assertEquals(listOf(remove) + revoked, removal.actions)
        val replacement = MemberDraft(MemberChange.ROLES, f.other, mask = 1, automated = true)
        assertEquals(listOf(remove, addMember(f.other, 1)) + revoked,
            replacement.request(snapshot).build(snapshot, f.actor).actions)
        assertFailsWith<SendStop> { ChangeRequest(remove).build(snapshot.copy(limits = null), f.actor) }
    }

    @Test fun incompleteLimitsAreNeverShownAsEmptyOrUsedToAuthorizeAChange() = runBlocking<Unit> {
        f.unavailable = true
        val read = f.snapshot(f.transfer.scope.multisig)
        assertNull(read.limits)
        assertEquals(TagTone.Muted, healthChecks(read)[3].tone)
        assertFailsWith<SendStop> { ChangeRequest(StoredConfigAction.RemoveSpendingLimit(f.other)).build(read, f.actor) }
        val row = f.limitRow()
        assertFailsWith<SendStop> { decodeLimit(row.copy(address = Address(f.third)), f.id) }
        assertFails { decodeLimit(row.copy(owner = f.actor), f.id) }
        assertFailsWith<SendStop> { decodeLimit(f.limitRow(members = listOf(f.other, f.other)), f.id) }
        assertFailsWith<SendStop> { verifiedRoster(f.rosterRow(f.roster.copy(bump = f.roster.bump xor 1)), f.id) }
    }

    @Test fun exactLimitUnitsRejectPrecisionOverflowAndAmbiguousInput() {
        assertEquals("18446744073709551615", limitUnits("18446744073709.551615", 6))
        assertEquals("1", limitUnits("0.000000001", 9))
        assertEquals("1", limitUnits("0." + "0".repeat(254) + "1", 255))
        for (value in listOf("0", "01", "1.", ".3", "1,5", "0.0000001", "-2", "1e6", " 1", "18446744073709.551616")) {
            assertFailsWith<SendStop> { limitUnits(value, 6) }
        }
        assertEquals(0, vaultNumber("0"))
        assertEquals(255, vaultNumber("255"))
        for (value in listOf("-1", "00", "256", "+2")) assertNull(vaultNumber(value))
    }

    @Test fun directSpendingRequiresExplicitRecipientsOrAnExplicitUnrestrictedGrant() {
        val draft = LimitDraft(amount = "2.1", spenders = listOf(f.other), human = true)
        assertFailsWith<SendStop> { draft.request(LimitPrecision.Sol) }
        assertFailsWith<SendStop> { draft.copy(recipients = f.payee, human = false).request(LimitPrecision.Sol) }
        assertFailsWith<SendStop> { draft.copy(recipients = f.payee + "\n" + f.payee).request(LimitPrecision.Sol) }
        assertFailsWith<SendStop> { draft.copy(recipients = f.payee, unrestricted = true).request(LimitPrecision.Sol) }
        val grant = draft.copy(unrestricted = true).request(LimitPrecision.Sol) { f.third }
        val action = assertIs<StoredConfigAction.AddSpendingLimit>(grant.build(f.snapshot, f.actor).actions.single())
        assertTrue(action.destinations.isEmpty())
        assertEquals("2100000000", action.amount)
        assertFailsWith<SendStop> { grant.copy(action = action.copy(members = listOf(f.third))).build(f.snapshot, f.actor) }
    }

    @Test fun creationRejectsDuplicateWalletInvalidRolesAndUnreachableThresholds() {
        val form = f.form
        val first = form.members.first()
        val last = form.members.last()
        for (invalid in listOf(CreationDraft.initial(f.actor), form.copy(threshold = "3"), form.copy(human = false),
            form.copy(name = "A\u202eB"), form.update(last.copy(wallet = first.wallet)).copy(human = true),
            form.update(last.copy(wallet = f.vault)).copy(human = true),
            form.update(first.copy(mask = 0)).copy(human = true), form.copy(delaySeconds = "7776001"),
            form.copy(members = form.members.map { it.copy(mask = 2) }))) {
            assertFailsWith<SendStop> { invalid.validate(f.actor) }
        }
        val agent = form.update(last.copy(automated = true, mask = 7))
        assertFalse(agent.human)
        val roles = agent.copy(threshold = "1", human = true).validate(f.actor)
        assertTrue(roles.last().initiate && !roles.last().vote && !roles.last().execute)
        assertEquals(1, form.remove(1).copy(threshold = "1", human = true).validate(f.actor).size)
        assertEquals(2, form.remove(0).members.size)
    }

    @Test fun discardedCreationKeyCannotSign() {
        val ephemeral = TemporaryCreationKey.generate()
        assertEquals(Address(ephemeral.address), parseSigner(ephemeral.address))
        ephemeral.close()
        assertFails { ephemeral.signCreation(byteArrayOf()) }
    }

    @Test fun sevenHealthChecksCoverSoloSigningControlUnknownHistoryAndAbsentRentCollector() {
        val initial = healthChecks(f.snapshot)
        assertEquals(7, initial.size)
        assertEquals(listOf(TagTone.Pass, TagTone.Pass, TagTone.Pass, TagTone.Pass, TagTone.Pass,
            TagTone.Muted, TagTone.Pass), initial.map { it.tone })
        f.addLimit(f.limitRow(members = listOf(f.third)))
        val proposal = ProposalAccount(f.id, "1", StoredProposalStatus.Approved("1234"), 1,
            listOf(f.actor.value), emptyList(), emptyList())
        val recent = RecentProposal("1", proposal, stale = true, isConfig = false, nonce = true)
        val snapshot = f.snapshot.copy(roster = f.roster.copy(threshold = 1, timeLock = 0,
            configAuthority = f.third, rentCollector = null), recent = listOf(recent))
        val findings = healthChecks(snapshot)
        assertEquals(listOf(TagTone.Review, TagTone.Stop, TagTone.Stop, TagTone.Stop, TagTone.Stop,
            TagTone.Review, TagTone.Review), findings.map { it.tone })
        assertEquals(f.third, findings[3].address)
        assertEquals(listOf("1"), findings[4].proposals)
        assertFalse(recent.copy(isConfig = true).awaitingExecution)
        assertEquals(TagTone.Muted, healthChecks(f.snapshot.copy(roster = f.roster.copy(transactionIndex = "33")))[4].tone)
    }
}
