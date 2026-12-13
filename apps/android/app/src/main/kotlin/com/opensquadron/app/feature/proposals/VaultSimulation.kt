package com.opensquadron.app.feature.proposals

import com.opensquadron.app.feature.sign.VerifiedProposalSnapshot
import java.math.BigInteger
import java.util.Base64
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.serialization.json.jsonPrimitive
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.*
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.rpc.SolanaRpc
import opensquadron.chaincore.rpc.VerificationMismatchException
import opensquadron.chaincore.tx.wire.AccountMeta
import opensquadron.chaincore.tx.wire.ComputeBudget
import opensquadron.chaincore.tx.wire.SolanaWire
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.TransactionInstruction

private val sol = AssetRef(AssetMint("SOL"), "SOL", 9)
private const val NO_SIM = "Couldn’t simulate this vault. Refresh before approving."

/**
 * Top-level, zero-signature probe only. The inner message and lookup tables are from the
 * device's verified read. The fee payer must be absent from the inner account list, since
 * compiling the probe must not grant an instruction that extra signing privilege.
 */
internal suspend fun simulateVault(
    rpc: SolanaRpc,
    snapshot: VerifiedProposalSnapshot,
    instructions: List<Ix>,
    member: Address?,
): SimulationCheck = runInterruptible(Dispatchers.IO) {
    val scope = SimulationCheckScope.V_innerAsVault
    fun unavailable(message: String = NO_SIM) = SimulationCheck(
        scope, SimulationCheckVerdict.V_unconfirmed, error = message, diffs = emptyList(),
    )
    try {
        val view = snapshot.proposal
        val vault = Address(SquadsPda.vault(view.multisig.value, requireNotNull(view.vaultIndex).toInt()).pubkey)
        val involved = instructions.flatMap { ix -> ix.keys.map { it.pubkey } + ix.programId }.toSet()
        val payer = listOfNotNull(member, view.creator).firstOrNull { it !in involved && it != vault }
            ?: return@runInterruptible unavailable("A separate fee payer is needed to simulate this vault.")
        val writable = (listOf(vault) + instructions.flatMap { ix ->
            ix.keys.filter { it.isWritable }.map { it.pubkey }
        }).distinct()
        if (writable.size > 100) return@runInterruptible unavailable()
        val addresses = writable.map { it.value }
        val read = rpc.readVerified(addresses, minContextSlot = snapshot.slot)
        val before = ContractJson.decode<ReadVerifiedResult>("ReadVerifiedResult", read.toString())
        if (!before.read.match || before.read.endpoints != view.read.endpoints ||
            before.read.accounts.map { it.address } != writable
        ) throw VerificationMismatchException(read)
        val slot = before.read.accounts.maxOf { it.slot }
        val blockhash = rpc.getLatestBlockhash(minContextSlot = slot).getValue("blockhash").jsonPrimitive.content
        val budget = if (instructions.none { it.programId.value == Programs.COMPUTE }) {
            listOf(ComputeBudget.unitLimit(1_400_000))
        } else emptyList()
        val calls = instructions.map { ix ->
            TransactionInstruction(
                ix.programId.value, ix.keys.map { AccountMeta(it.pubkey.value, it.isSigner, it.isWritable) },
                Base64.getDecoder().decode(ix.dataB64),
            )
        }
        val probe = SolanaWire.v0(payer.value, blockhash, budget + calls, snapshot.lookupTables)
        val result = rpc.simulate(
            txB64 = Base64.getEncoder().encodeToString(probe.wire),
            sigVerify = false, replaceRecentBlockhash = true, accounts = addresses,
        )
        val after = ContractJson.decode<SimulationResult>("SimulationResult", result.toString())
        val balances = after.accounts
        if (after.slot < slot) return@runInterruptible unavailable()
        if (after.err != null) {
            val funds = after.err.orEmpty().contains("insufficient", ignoreCase = true)
            return@runInterruptible SimulationCheck(
                scope, SimulationCheckVerdict.V_contradicted,
                reason = if (funds) SimReason.V_insufficientFunds else SimReason.V_programError,
                error = if (funds) "Insufficient funds in the simulation." else "The vault simulation failed.",
                unitsConsumed = after.unitsConsumed, diffs = emptyList(),
            )
        }
        if (balances == null || balances.size != writable.size || before.accounts.size != writable.size) {
            return@runInterruptible unavailable()
        }
        val changes = simulatedDiffs(vault, view.actions, writable, before.accounts, balances)
        val agree = transfersAgree(view.actions, changes)
        SimulationCheck(
            scope,
            if (agree) SimulationCheckVerdict.V_confirmed else SimulationCheckVerdict.V_contradicted,
            error = if (agree) null else "The simulated amounts differ from the transfer.",
            unitsConsumed = after.unitsConsumed, diffs = changes,
        )
    } catch (e: CancellationException) {
        throw e
    } catch (e: VerificationMismatchException) {
        throw e
    } catch (e: Exception) {
        unavailable(if (readError("", e.message.orEmpty()) == RATE_LIMIT) RATE_LIMIT else NO_SIM)
    }
}

private fun tokenBalance(account: AccountInfo?, asset: AssetRef, vault: Address, direct: Boolean): U64? {
    if (account == null) return U64("0")
    if (account.owner.value != Programs.TOKEN && account.owner.value != Programs.TOKEN_2022) return null
    val bytes = Base64.getDecoder().decode(account.dataB64)
    if (bytes.size < 165 || Base58.encode(bytes.copyOfRange(0, 32)) != asset.mint.value) return null
    if (!direct && Base58.encode(bytes.copyOfRange(32, 64)) != vault.value) return null
    return U64(BigInteger(1, bytes.copyOfRange(64, 72).reversedArray()).toString())
}

/** Include vault balances, plus recipients of explicit transfers. Other program accounts
 * (for instance, market pools) must not be attributed to this vault.
 */
internal fun simulatedDiffs(
    vault: Address, actions: List<DecodedAction>, keys: List<Address>, before: List<AccountInfo?>, after: List<AccountInfo?>,
): List<SimulationCheckDiffsItem> {
    val transfers = actions.filterIsInstance<DecodedActionTransfer>()
    val assets = actions.flatMap {
        when (it) {
            is DecodedActionTransfer -> listOf(it.asset)
            is DecodedActionSwap -> listOf(it.sell, it.buy)
            is DecodedActionPerpOpen -> listOfNotNull(it.collateral?.asset)
            is DecodedActionPerpClose -> listOfNotNull(it.collateral?.asset)
            is DecodedActionPerpCollateral -> listOf(it.asset)
            else -> emptyList()
        }
    }.filter { it.mint.value != "SOL" }.distinctBy { it.mint }
    return buildList {
        keys.forEachIndexed { i, key ->
            val old = before[i]
            val fresh = after[i]
            require((old == null || old.address == key) && (fresh == null || fresh.address == key))
            fun record(asset: AssetRef, from: U64?, to: U64?) {
                if (from != null && to != null && from != to) add(SimulationCheckDiffsItem(key, asset, from, to))
            }
            val direct = transfers.filter { it.from == key || it.to == key }
            if (key == vault || direct.any { it.asset.mint.value == "SOL" }) {
                record(sol, old?.lamports ?: U64("0"), fresh?.lamports ?: U64("0"))
            }
            for (asset in assets) {
                val explicit = direct.any { it.asset.mint == asset.mint }
                record(asset, tokenBalance(old, asset, vault, explicit), tokenBalance(fresh, asset, vault, explicit))
            }
        }
    }
}

internal fun transfersAgree(actions: List<DecodedAction>, changes: List<SimulationCheckDiffsItem>): Boolean {
    val expected = mutableMapOf<Pair<Address, AssetMint>, BigInteger>()
    val precision = mutableMapOf<AssetMint, Long>()
    for (transfer in actions.filterIsInstance<DecodedActionTransfer>()) {
        val asset = transfer.asset
        if (asset.decimals !in 0L..255L || precision.getOrPut(asset.mint) { asset.decimals } != asset.decimals ||
            transfer.amount.value.length > 276) return false
        val raw = try {
            transfer.amount.value.toBigDecimal().movePointRight(asset.decimals.toInt()).toBigIntegerExact()
        } catch (_: ArithmeticException) { return false }
        if (raw.signum() < 0 || raw.bitLength() > 64) return false
        fun add(key: Address, delta: BigInteger) {
            val id = key to transfer.asset.mint
            expected[id] = (expected[id] ?: BigInteger.ZERO) + delta
        }
        add(transfer.from, -raw)
        add(transfer.to, raw)
    }
    return expected.all { (id, value) ->
        val matching = changes.filter { it.account == id.first && it.asset.mint == id.second }
        if (matching.size > 1) return@all false
        val change = matching.singleOrNull()
        if (change != null && change.asset.decimals != precision[id.second]) return@all false
        val observed = change?.let { it.after.value.toBigInteger() - it.before.value.toBigInteger() } ?: BigInteger.ZERO
        observed == value
    }
}
