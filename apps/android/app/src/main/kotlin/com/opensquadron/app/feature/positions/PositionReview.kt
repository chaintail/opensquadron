package com.opensquadron.app.feature.positions

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.opensquadron.app.feature.connect.ConnectFeature
import com.opensquadron.app.feature.proposals.ProposalTarget
import com.opensquadron.app.feature.send.sol
import com.opensquadron.app.feature.squadrons.Heading
import com.opensquadron.app.feature.squadrons.Message
import com.opensquadron.app.feature.squadrons.Note
import com.opensquadron.app.feature.squadrons.Panel
import com.opensquadron.app.feature.swap.PendingSwap
import com.opensquadron.app.feature.swap.SwapResult
import com.opensquadron.app.shell.ShellNavigator
import com.opensquadron.app.ui.kit.ButtonTone
import com.opensquadron.app.ui.kit.HoldToConfirm
import com.opensquadron.app.ui.kit.HoldVerb
import com.opensquadron.app.ui.kit.KeyText
import com.opensquadron.app.ui.kit.OsButton
import java.math.BigDecimal
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.U64

@Composable
internal fun TradeReview(
    review: PositionReview, seconds: Long, edit: () -> Unit, refresh: () -> Unit, submit: () -> Unit,
) {
    val packet = review.packet
    val plan = review.plan
    val p = packet.receipt
    val state = review.snapshot
    val cost = review.cost
    Heading("Review proposal #${p.index}")
    Note("Jupiter Perps · Solana mainnet · Verified at slot ${state.pinned.slot}")
    Terms(state, plan)
    Panel {
        Heading("Vault ${p.vaultIndex} at execution")
        KeyText(packet.scope.vault, full = true)
        plan.hedge?.let {
            PortfolioLine("Share of ${state.heldSol.plain()} SOL", "${it.ratio}%")
            PortfolioLine("Current exposure", state.exposure.money())
            PortfolioLine("After fill", (state.exposure - BigDecimal(plan.notional, 6)).money())
            Note("Native SOL and Jupiter positions in this vault only.")
        }
        PortfolioLine("Venue account rent", sol(cost.tokenRent))
        PortfolioLine("SOL left after rent", sol(state.native - cost.tokenRent))
        Note("Jupiter position")
        KeyText(packet.contract.position, full = true)
        Note("${packet.contract.backing.symbol} account · ${if (plan.opening) "funds collateral" else "receives proceeds"}")
        KeyText(packet.vaultToken, full = true)
    }
    Panel {
        Heading("Wallet cost now")
        LargeAmount(sol(cost.walletCost), "s19-cost")
        PortfolioLine("Network fee", sol(cost.fee))
        PortfolioLine("Proposal account rent", sol(cost.proposalRent))
        Note("Signing member")
        KeyText(p.creator, full = true)
        Note("Rent stays in the proposal accounts until they are closed. Execution has a separate network fee.")
    }
    var details by remember(review) { mutableStateOf(false) }
    TextButton(onClick = { details = !details }, modifier = Modifier.testTag("s19-details")) {
        Text(if (details) "Hide accounts and message" else "Show accounts and message")
    }
    if (details) Panel {
        for ((label, address) in listOf("Squadron" to p.multisig, "Proposal" to p.proposalAddress,
            "Vault transaction" to p.transactionAddress, "Jupiter request" to packet.request,
            "Request escrow" to packet.escrow, "Collateral mint" to packet.token.mint,
            "Jupiter pool" to JUP_POOL)) {
            Note(label)
            KeyText(address, full = true)
        }
        for (m in listOf(packet.contract.market, packet.contract.backing).distinct()) {
            Note("${m.symbol} custody")
            KeyText(m.custody, full = true)
            Note("${m.symbol} oracle")
            KeyText(state.book[m].oracle, full = true)
        }
        Note("Vault message SHA-256")
        KeyText(p.digest, full = true)
        Note("Last valid block height · ${review.block.expires}")
    }
    val count = state.roster.threshold
    val votes = if (count == 1) "one approval" else "$count approvals"
    val lock = state.roster.timeLock.takeIf { it > 0 }?.let { " and a $it-second time lock" }.orEmpty()
    Note("Signing creates one proposal. It needs $votes$lock before a member can execute it.")
    Note("Execution posts a request to Jupiter. A keeper must fill it within ${state.book.requestLife} seconds. Prices and fees can change, and a fill is not guaranteed.")
    if (seconds > 0) {
        HoldToConfirm(HoldVerb.Propose, "${plan.title} · ${plan.notional.units()} USD", submit,
            Modifier.fillMaxWidth().testTag("s19-create"))
        Note("$seconds seconds left to sign this review. The market is checked again before sending.")
    } else Message(MARK_STALE)
    OsButton("Refresh positions", refresh, wide = true)
    OsButton("Edit proposal", edit, wide = true)
}

@Composable
internal fun PositionReceipt(
    result: SwapResult, workflow: PositionWorkflow, nav: ShellNavigator, refresh: () -> Unit,
    check: (PendingSwap) -> Unit,
) {
    val attempt = when (result) {
        is SwapResult.Stopped -> {
            Message(result.detail)
            OsButton("Refresh positions", refresh, wide = true)
            return
        }
        is SwapResult.Pending -> {
            val pending = result.attempt
            Heading("Checking proposal #${pending.proposal.index}")
            if (workflow.owns(pending)) {
                Note("Confirmation is uncertain. Checking the saved request won’t send another transaction.")
                OsButton("Check status", { check(pending) }, Modifier.testTag("s19-status"),
                    tone = ButtonTone.Pass, wide = true)
            } else {
                Note("Reconnect the signing wallet to check this proposal.")
                OsButton("Connect wallet", { nav.open(ConnectFeature.route) }, wide = true)
            }
            pending
        }
        is SwapResult.Created -> {
            val p = result.attempt.proposal
            Heading(if (result.confirmedSignature) "Proposal #${p.index} created" else "Matching proposal #${p.index} found")
            Note("Verified at slot ${result.slot}. Review votes and execution in Proposals. Check Jupiter for the final fill.")
            OsButton("View proposal", { nav.open(ProposalTarget(Address(p.multisig), U64(p.index)).route) },
                Modifier.testTag("s19-created"), tone = ButtonTone.Pass, wide = true)
            OsButton("Done", { nav.back() }, wide = true)
            result.attempt
        }
    }
    Panel {
        Note("Vault ${attempt.proposal.vaultIndex} · Signing wallet")
        KeyText(attempt.proposal.creator, full = true)
        Note("Proposal account")
        KeyText(attempt.proposal.proposalAddress, full = true)
        attempt.signature?.let {
            Note(if (result is SwapResult.Created && result.confirmedSignature) "Confirmed signature" else "Wallet signature")
            KeyText(it.value, full = true)
        }
        Note("Vault message SHA-256")
        KeyText(attempt.proposal.digest, full = true)
    }
}
