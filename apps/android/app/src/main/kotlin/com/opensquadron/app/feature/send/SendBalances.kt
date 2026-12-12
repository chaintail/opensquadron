package com.opensquadron.app.feature.send

import com.opensquadron.app.feature.assets.BalanceRead
import com.opensquadron.app.feature.assets.Holding
import com.opensquadron.app.feature.assets.VaultReader
import com.opensquadron.app.feature.squadrons.IdentityRead
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.feature.squadrons.readSquadronIdentity
import kotlin.coroutines.cancellation.CancellationException
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.create.CreateBuilder
import opensquadron.chaincore.tx.create.TransferAsset

internal data class SendBalances(
    val assets: List<Holding>,
    val minSlot: Long,
    val missing: Boolean,
)

/** Re-resolve discovery hints to a single, spendable ATA per mint. Never offer a sum across accounts. */
internal suspend fun loadSendBalances(scope: SendScope): SendBalances {
    val rpc = DualTransferRpc(scope.endpoints)
    rpc.mainnet()
    val identity = when (val read = readSquadronIdentity(scope.multisig, scope.endpoints)) {
        is IdentityRead.Verified -> read.identity
        IdentityRead.Mismatch -> throw SendStop(STOP)
        else -> throw SendStop(UNAVAILABLE)
    }
    ensureTransfer(scope.creator in identity.initiators, NOT_INITIATOR)
    val found = when (val read = VaultReader(scope.endpoints).read(scope.multisig, listOf(scope.vaultIndex), identity.slot)) {
        is BalanceRead.Verified -> read
        BalanceRead.Mismatch -> throw SendStop(STOP)
        BalanceRead.Unavailable -> throw SendStop(UNAVAILABLE)
    }
    return spendableAccounts(scope, found, rpc)
}

internal suspend fun spendableAccounts(scope: SendScope, found: BalanceRead.Verified, rpc: TransferRpc): SendBalances {
    ensureTransfer(rpc.pair == scope.endpoints && found.items.all { it.vault == scope.vaultIndex }, CHANGED)
    val candidates = found.items.filter { it.mint != "SOL" }
    ensureTransfer(candidates.distinctBy { it.mint }.size == candidates.size, CHANGED)
    val result = mutableListOf(found.items.single { it.mint == "SOL" })
    var partial = found.incompleteVaults.isNotEmpty()
    var slot = found.earliestSlot
    for (group in candidates.chunked(50)) {
        try {
            val tokens = group.map { item ->
                val program = if (item.token2022) CreateBuilder.TOKEN_2022_PROGRAM else CreateBuilder.TOKEN_PROGRAM
                TransferAsset.Token(item.mint, item.decimals, program, false)
            }
            val keys = tokens.flatMap { listOf(it.mint, it.associatedAddress(scope.vault.value)) }
            ensureTransfer(keys.distinct().size == keys.size, CHANGED)
            val accounts = rpc.verified(keys, slot)
            slot = accounts.slot
            for ((i, token) in tokens.withIndex()) {
                try {
                    checkMint(accounts[token.mint], token)
                    val available = checkedToken(accounts[keys[2 * i + 1]], token, scope.vault.value)
                    if (available.signum() > 0) result += group[i].copy(raw = available.toString(), frozen = false)
                    if (available.toString() != group[i].raw) partial = true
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
    return SendBalances(result, slot, partial)
}
