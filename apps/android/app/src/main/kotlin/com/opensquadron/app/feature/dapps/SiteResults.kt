package com.opensquadron.app.feature.dapps

import android.os.SystemClock
import com.opensquadron.app.feature.send.TransferJournal
import com.opensquadron.app.feature.send.TransferRpc
import com.opensquadron.app.feature.send.multisigAccount
import com.opensquadron.app.feature.swap.SwapJournal
import com.opensquadron.app.feature.swap.SwapReceipt
import com.opensquadron.app.feature.swap.matchesVaultReceipt
import java.math.BigInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import opensquadron.chaincore.model.Address
import opensquadron.chaincore.model.SquadronSnapshot
import opensquadron.chaincore.tx.create.TransferProposal

/** A reference to a canonical mainnet vault transaction. The existing swap receipt is
 * just its PDAs, creator, vault number and compact message hash. No site, grant, signature,
 * transfer fields, quote or website reply can be recovered from this reference. */
internal data class VaultResult(val vault: BrowserVault, val proof: SwapReceipt, val swap: Boolean) {
    init {
        require(proof.multisig == vault.multisig.value && proof.vaultIndex == vault.index)
    }

    fun belongsTo(selected: BrowserVault, member: Address?) =
        vault == selected && proof.creator == member?.value
}

internal class RecentResult(
    val result: VaultResult,
    val confirmed: Boolean,
    val started: Long,
    private val intentHash: String,
) {
    fun repeats(intent: String) = intentHash == intent
}

/** One native, process-local slot independent of the browser and all site permissions.
 * The elapsed clock includes sleep. Reboot and process death discard the entire slot. */
internal class RecentResults(private val now: () -> Long = SystemClock::elapsedRealtime) {
    private var last: RecentResult? = null
    private var hidden = false

    fun record(result: VaultResult, confirmed: Boolean, intent: String): RecentResult {
        val entry = RecentResult(result, confirmed, now(), intent)
        hidden = false
        last = entry
        return entry
    }

    fun remaining(entry: RecentResult): Long {
        if (last !== entry) return 0L
        val age = now() - entry.started
        val limit = 15 * 60 * 1000L
        if (age in 0L until limit) return limit - age
        last = null
        return 0L
    }

    private fun current() = last?.takeIf { remaining(it) > 0 }

    fun retain(member: Address?, multisig: Address?, vault: BrowserVault? = null) {
        val prior = current()?.result ?: return
        if (prior.proof.creator != member?.value || prior.vault.multisig != multisig ||
            (vault != null && prior.vault != vault)) last = null
    }

    fun visible(): RecentResult? = current()?.takeUnless { hidden }

    fun hide(entry: RecentResult) {
        // Keep the short duplicate guard even if the user hides the card.
        if (last === entry) hidden = true
    }

    fun repeated(vault: BrowserVault, member: Address?, intent: String) =
        current()?.let { it.result.belongsTo(vault, member) && it.repeats(intent) } == true
}

internal data class SavedResult(val result: VaultResult, val minSlot: Long, val expires: Long)

/** A pending proposal can only route to the owning native status flow. No guessed index. */
internal data class ResultChoice(val recent: RecentResult?, val saved: SavedResult? = null) {
    val result = recent?.result ?: requireNotNull(saved).result
    val confirmed get() = recent?.confirmed == true

    init {
        require(saved == null || (!confirmed && saved.result == result))
    }
}

internal sealed interface ResultRoute {
    data class Open(val path: String) : ResultRoute
    data object CheckSwap : ResultRoute
}

internal class ResultReader(private val payments: TransferJournal, private val swaps: SwapJournal) {
    /** Read only unresolved, existing mainnet receipts. An interrupted manual operation is
     * indistinguishable from a site's operation here, so never attribute one to a website. */
    suspend fun saved(vault: BrowserVault, member: Address): SavedResult? = withContext(Dispatchers.IO) {
        val m = vault.multisig.value
        val payment = payments.load(m)
        val swap = swaps.load(m)
        require(payment == null || swap == null)
        if (payment != null) {
            val p = payment.proposal
            if (p.multisig != m || p.creator != member.value || p.vaultIndex != vault.index ||
                p.vault != vault.address.value) return@withContext null
            val proof = SwapReceipt(m, p.index, p.creator, p.vaultIndex, TransferProposal.sha256Hex(p.compactMessage()))
            SavedResult(VaultResult(vault, proof, false), payment.minSlot, payment.expires)
        } else if (swap != null) {
            val p = swap.proposal
            if (p.multisig != m || p.creator != member.value || p.vaultIndex != vault.index) return@withContext null
            SavedResult(VaultResult(vault, p, true), swap.minSlot, swap.expires)
        } else null
    }

    /** Only called after the person taps the native action. Verify the creator, both PDAs
     * and original compact message. The destination still does its own fresh read. */
    suspend fun check(
        choice: ResultChoice,
        memory: RecentResults,
        selected: BrowserVault,
        member: Address,
        squad: SquadronSnapshot,
        rpc: TransferRpc,
        current: () -> Boolean,
    ): ResultRoute {
        fun active() = current() && (choice.recent == null || memory.visible() === choice.recent)
        require(active() && choice.result.belongsTo(selected, member) && selected.matches(squad) &&
            squad.members.singleOrNull { it.key == member } != null)
        rpc.mainnet()
        require(active())
        val p = choice.result.proof
        val route = if (choice.confirmed) {
            val keys = listOf(p.multisig, p.transactionAddress, p.proposalAddress)
            val rows = rpc.verified(keys, squad.slot)
            require(rows.slot >= squad.slot && rows.entries.keys == keys.toSet() &&
                keys.all { key -> rows[key]?.let { it.address.value == key && it.slot == rows.slot } == true })
            val roster = multisigAccount(rows[p.multisig], p.multisig)
            require(roster.members.singleOrNull { it.key == p.creator } != null &&
                BigInteger(roster.transactionIndex) >= BigInteger(p.index) &&
                rows.matchesVaultReceipt(p, creating = false, problem = "Couldn’t match this proposal."))
            ResultRoute.Open("proposal/${p.multisig}/${p.index}")
        } else {
            val status = requireNotNull(saved(selected, member))
            require(choice.result == status.result && (choice.saved == null || status == choice.saved))
            if (choice.result.swap) ResultRoute.CheckSwap
            else ResultRoute.Open("send/${p.multisig}/${p.vaultIndex}")
        }
        require(active())
        return route
    }
}
