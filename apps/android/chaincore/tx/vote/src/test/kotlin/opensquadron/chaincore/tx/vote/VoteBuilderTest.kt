package opensquadron.chaincore.tx.vote

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.tx.wire.assertInstruction
import opensquadron.chaincore.tx.wire.assertTransaction
import opensquadron.chaincore.tx.wire.obj
import opensquadron.chaincore.tx.wire.text
import opensquadron.chaincore.tx.wire.vectorCases
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.TestFactory
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class VoteBuilderTest {
    private val approval = vectorCases("tx").single { it.text("name") == "approve_legacy" }.obj("input")

    @TestFactory fun instructions(): List<DynamicTest> {
        val cases = vectorCases("ix").filter {
            val name = it.text("name")
            name.startsWith("proposal_approve") || name.startsWith("proposal_reject") || name.startsWith("proposal_cancel_v2")
        }
        assertEquals(9, cases.size, "All null, empty and UTF-8 memo cases must run")
        return cases.map { case -> DynamicTest.dynamicTest(case.text("name")) {
            val name = case.text("name")
            val input = case.obj("input")
            val accounts = input.obj("accounts")
            val cancel = name.startsWith("proposal_cancel_v2")
            val multisig = accounts.text(if (cancel) "proposalVoteItemMultisig" else "multisig")
            val member = accounts.text(if (cancel) "proposalVoteItemMember" else "member")
            val memoJson = input.obj("args").obj("args").getValue("memo")
            val memo = if (memoJson == JsonNull) null else memoJson.jsonPrimitive.content
            val index = approval.text("transactionIndex")
            val actual = when {
                cancel -> VoteBuilder.cancel(multisig, index, member, memo)
                name.startsWith("proposal_approve") -> VoteBuilder.approve(multisig, index, member, memo)
                else -> VoteBuilder.reject(multisig, index, member, memo)
            }
            assertInstruction(case.obj("expected"), actual)
        } }
    }

    @Test fun legacyApproval() {
        val case = vectorCases("tx").single { it.text("name") == "approve_legacy" }
        assertTransaction(case.obj("expected"), VoteBuilder.transaction(approval.text("multisig"),
            approval.text("transactionIndex"), approval.text("member"), "approve", approval.text("blockhash")))
    }

    @Test fun unknownVoteIsRefused() {
        assertFailsWith<IllegalArgumentException> {
            VoteBuilder.transaction(approval.text("multisig"), approval.text("transactionIndex"),
                approval.text("member"), "activate", approval.text("blockhash"))
        }
    }
}
