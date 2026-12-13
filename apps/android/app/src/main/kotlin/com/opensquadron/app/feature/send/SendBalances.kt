package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.SourceState
import com.opensquadron.app.feature.assets.TokenSources
import com.opensquadron.app.feature.assets.VaultReader
import com.opensquadron.app.feature.assets.sourceFor
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import opensquadron.chaincore.rpc.HttpRpcTransport
import opensquadron.chaincore.rpc.RpcTransport
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.create.TransferAsset

internal data class SendBalances(
    val assets: List<Holding>,
    val minSlot: Long,
    val missing: Boolean,
    /** Read-only explanations. Amounts and drafts always come from [assets]. */
    val sources: Map<String, TokenSources> = emptyMap(),
    /** Set only after checking both genesis hashes, the member and this exact vault. */
    val mainnetScope: SendScope? = null,
    /** The paired SOL floor can predate a later independent ATA lookup. */
    val nativeSlot: Long = minSlot,
)

internal suspend fun loadSendBalances(
    scope: SendScope,
    transport: RpcTransport = HttpRpcTransport(),
): SendBalances {
    val rpc = DualTransferRpc(scope.endpoints, transport)
    rpc.mainnet()
    val identity = when (val read = readSquadronIdentity(scope.multisig, scope.endpoints, transport)) {
        is IdentityRead.Verified -> read.identity
        IdentityRead.Mismatch -> throw SendStop(STOP)
        else -> throw SendStop(UNAVAILABLE)
    }
    ensureTransfer(scope.creator in identity.members && scope.creator in identity.initiators, NOT_INITIATOR)
    val found = when (val read = VaultReader(scope.endpoints, transport)
        .readForSend(scope.multisig, scope.vaultIndex, identity.slot)) {
        is BalanceRead.Verified -> read
        BalanceRead.Mismatch -> throw SendStop(STOP)
        BalanceRead.Unavailable -> throw SendStop(UNAVAILABLE)
    }
    return withContext(Dispatchers.Default) { spendableAccounts(scope, found, rpc).copy(mainnetScope = scope) }
}

/** Re-resolve the derived ATA independently of discovery. A complete split balance is not an
 * incomplete lookup. Only its verified associated amount can become a transfer input. */
internal suspend fun spendableAccounts(scope: SendScope, found: BalanceRead.Verified, rpc: TransferRpc): SendBalances {
    val index = scope.vaultIndex
    ensureTransfer(rpc.pair == scope.endpoints && found.items.all { it.vault == index } &&
        (found.checkedMainnetSquadron == null || found.checkedMainnetSquadron == scope.multisig) &&
        found.items.distinctBy { it.mint }.size == found.items.size, CHANGED)
    ensureTransfer(index !in found.restrictedNative, "Send can’t use this vault’s system account.")
    val sol = found.items.singleOrNull { it.mint == "SOL" } ?: throw SendStop(CHANGED)
    ensureTransfer(sol.decimals == 9 && !sol.frozen && !sol.token2022, CHANGED)
    val result = mutableListOf(sol)
    val details = linkedMapOf<String, TokenSources>()
    var partial = found.incompleteVaults.isNotEmpty()
    var slot = found.earliestSlot
    val candidates = found.items.filterNot { it.mint == "SOL" }.mapNotNull { item ->
        val source = found.sourceFor(item, scope.vault)
        when {
            source == null -> {
                partial = true
                null
            }
            source.associated == null || !source.mintSupported || source.invalid -> {
                details[item.mint] = source
                if (source.invalid) partial = true
                null
            }
            else -> {
                // A failed or interrupted second read must never leave an available label.
                details[item.mint] = source.copy(invalid = true)
                source
            }
        }
    }
    for (group in candidates.chunked(50)) {
        try {
            val tokens = group.map { TransferAsset.Token(it.mint, it.decimals, it.program, false) }
            val keys = group.flatMap { listOf(it.mint, requireNotNull(it.associated).value) }
            ensureTransfer(keys.distinct().size == keys.size, CHANGED)
            val floor = maxOf(slot, group.maxOf { it.verifiedSlot })
            val accounts = rpc.verified(keys, floor)
            ensureTransfer(accounts.slot >= floor && accounts.entries.keys == keys.toSet(), CHANGED)
            slot = accounts.slot
            for ((i, token) in tokens.withIndex()) {
                try {
                    checkMint(accounts[token.mint], token)
                    val info = accounts[keys[2 * i + 1]]
                    val checked = group[i].withAssociated(info).copy(verifiedSlot = accounts.slot)
                    if (checked.state == SourceState.Available) {
                        val available = checkedToken(info, token, scope.vault.value)
                        ensureTransfer(available.signum() > 0 && available == checked.source?.raw, CHANGED)
                        result += checked.aggregate(index).copy(raw = available.toString(), frozen = false)
                    }
                    details[token.mint] = checked
                    if (checked.state == SourceState.Unverified) partial = true
                } catch (_: IllegalArgumentException) {
                    partial = true
                } catch (_: SendStop) {
                    partial = true
                }
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (stop: VerificationMismatchException) {
            throw stop
        } catch (stop: SendStop) {
            if (stop.detail == STOP || stop.detail == CHANGED) throw stop
            partial = true
        } catch (_: Exception) {
            partial = true
        }
    }
    return SendBalances(result, slot, partial, details, nativeSlot = found.earliestSlot)
}
