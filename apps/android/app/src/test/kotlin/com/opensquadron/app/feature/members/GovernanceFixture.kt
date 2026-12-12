package com.opensquadron.app.feature.members

import com.opensquadron.app.feature.create.CreationDraft
import com.opensquadron.app.feature.send.Accounts
import com.opensquadron.app.feature.send.RecentHash
import com.opensquadron.app.feature.send.SendStop
import com.opensquadron.app.feature.send.Simulated
import com.opensquadron.app.feature.send.TransferFixture
import com.opensquadron.app.feature.send.TransferSubmitter
import com.opensquadron.app.feature.send.multisigAccount
import com.opensquadron.app.feature.sign.SendResult
import com.opensquadron.app.feature.sign.SignatureCheckResult
import com.opensquadron.app.feature.squadrons.STOP
import com.opensquadron.app.wallet.SignOutcome
import com.opensquadron.app.wallet.WalletTestData
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import opensquadron.chaincore.accounts.MultisigAccount
import opensquadron.chaincore.accounts.SquadsAccounts
import opensquadron.chaincore.accounts.StoredConfigAction
import opensquadron.chaincore.accounts.StoredMember
import opensquadron.chaincore.accounts.StoredPermissions
import opensquadron.chaincore.decode.core.Programs
import opensquadron.chaincore.model.AccountInfo
import opensquadron.chaincore.model.Commitment
import opensquadron.chaincore.model.Sig
import opensquadron.chaincore.model.SignatureStatus
import opensquadron.chaincore.rpc.Base58
import opensquadron.chaincore.tx.create.ConfigBuilder
import opensquadron.chaincore.tx.create.ConfigProposal
import opensquadron.chaincore.tx.create.GovernanceEnvelope
import opensquadron.chaincore.tx.create.GovernancePda
import opensquadron.chaincore.tx.create.SquadronCreation
import opensquadron.chaincore.tx.wire.SquadsPda
import opensquadron.chaincore.tx.wire.UnsignedTransaction

private fun disc(name: String) = MessageDigest.getInstance("SHA-256").digest("account:$name".toByteArray()).copyOf(8)
private fun le(n: Long, length: Int = 8) = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN).putLong(n).array().copyOf(length)
private fun pk(key: String) = Base58.address(key)
private fun vec(keys: List<String>) = le(keys.size.toLong(), 4) + keys.fold(byteArrayOf()) { bytes, key -> bytes + pk(key) }

/** Isolated ledger. Only JVM fixture signers participate and no RPC or wallet app is used. */
internal class GovernanceFixture : GovernanceRpc, GovernanceWallet, TransferSubmitter, GovernanceJournal {
    val transfer = TransferFixture()
    private val owner = WalletTestData.keyPair(311)
    private val seed = WalletTestData.keyPair(452)
    val actor = transfer.scope.creator
    val id = transfer.p.multisig
    val other = WalletTestData.keyPair(453).address
    val third = WalletTestData.keyPair(454).address
    val payee = transfer.recipient.value
    val vault = transfer.p.vault
    val hash = transfer.hash
    val fees = ProgramTerms(hash.slot, payee, 1_500_000L.toBigInteger())
    private val rosterKey = multisigAccount(transfer.roster(false), id).createKey
    val roster = MultisigAccount(rosterKey, NATIVE, 2, 3600, "0", "0", vault,
        GovernancePda.multisig(rosterKey).bump, listOf(
            StoredMember(actor.value, StoredPermissions(7)), StoredMember(other, StoredPermissions(7))))
    val rows = mutableMapOf<String, AccountInfo?>(
        id to rosterRow(roster), actor.value to transfer.account(actor.value, 1_000_000_000L),
        vault to transfer.account(vault, 40_000_000_000L), payee to transfer.account(payee, 2_000_000L),
        GovernancePda.programConfig.pubkey to termsRow(fees.fee.toLong()),
    )
    var entries = LimitSet(emptyList(), hash.slot)
    val snapshot get() = GovernanceSnapshot(transfer.scope.multisig, roster, hash.slot, entries, emptyList())
    val form get() = CreationDraft.initial(actor).let { it.update(it.members.last().copy(wallet = other)).copy(human = true) }
    val signer = CreationSigner { seed.sign(it) }
    private lateinit var plan: GovernancePlan
    override val pair = transfer.pair
    var journal: GovernanceAttempt? = null
    var badStorage = false
    var active = true
    var pendingSend = false
    var expired = false
    var cluster = true
    var unavailable = false
    var status: SignatureCheckResult? = null
    var publish = true
    var result: SendResult? = null
    var wallet: SignOutcome? = null
    var beforeRelease: suspend () -> Unit = {}
    var afterSignature: () -> Unit = {}
    var afterSave: () -> Unit = {}
    var badFee = false
    var wrongProposal = false
    var tamper = false
    var bypass = false
    var now = 1_000L
    var simulations = 0
    var genesis = 0
    var releases = 0
    var walletCalls = 0
    var broadcasts = 0

    fun workflow() = GovernanceWorkflow(this, this, this, this, { active }, { pendingSend }, { now })
    fun config(change: ChangeRequest = ChangeRequest(StoredConfigAction.SetTimeLock(86_400))) =
        GovernancePlan.config(snapshot, actor, change).also { plan = it }
    fun creation(key: String = seed.address, draft: CreationDraft = form) =
        GovernancePlan.create(draft.order(actor, key, payee), fees).also { plan = it }

    fun rosterRow(data: MultisigAccount): AccountInfo {
        val key = GovernancePda.multisig(data.createKey)
        val collector = data.rentCollector?.let { byteArrayOf(1) + pk(it) } ?: byteArrayOf(0)
        val bytes = disc("Multisig") + pk(data.createKey) + pk(data.configAuthority) +
            le(data.threshold.toLong(), 2) + le(data.timeLock, 4) + le(data.transactionIndex.toLong()) +
            le(data.staleTransactionIndex.toLong()) + collector + data.bump.toByte() + le(data.members.size.toLong(), 4) +
            data.members.fold(byteArrayOf()) { raw, m -> raw + pk(m.key) + m.permissions.mask.toByte() }
        return transfer.account(key.pubkey, 9_000_000L, SquadsAccounts.PROGRAM_ID, bytes)
    }

    fun termsRow(value: Long) = transfer.account(GovernancePda.programConfig.pubkey, 3_000_000L, SquadsAccounts.PROGRAM_ID,
        disc("ProgramConfig") + pk(other) + le(value) + pk(payee) + ByteArray(64))

    fun limitRow(members: List<String> = listOf(other), destinations: List<String> = listOf(payee),
        mint: String = NATIVE, key: String = third): AccountInfo {
        val address = GovernancePda.spendingLimit(id, key)
        val bytes = disc("SpendingLimit") + pk(id) + pk(key) + byteArrayOf(0) + pk(mint) + le(20_000_000_000L) +
            byteArrayOf(1) + le(3_000_000_000L) + le(1_791_234_567L) +
            address.bump.toByte() + vec(members) + vec(destinations)
        return transfer.account(address.pubkey, 3_000_000L, SquadsAccounts.PROGRAM_ID, bytes)
    }

    fun addLimit(info: AccountInfo = limitRow()): VerifiedLimit {
        val entry = decodeLimit(info, id)
        rows[entry.address] = info
        entries = LimitSet((entries.entries + entry).sortedBy { it.address }, hash.slot)
        return entry
    }

    fun addMint(address: String = USD_COIN, decimals: Int = 6) {
        val data = ByteArray(82).also { it[44] = decimals.toByte(); it[45] = 1 }
        rows[address] = transfer.account(address, 1_500_000L, Programs.TOKEN, data)
    }

    override suspend fun limits(squadron: String, minSlot: Long): LimitSet {
        assertEquals(id, squadron)
        if (unavailable) throw IllegalStateException("disabled")
        return entries
    }
    override suspend fun mainnet() { genesis++; if (!cluster) throw SendStop(STOP) }
    override suspend fun verified(addresses: List<String>, minSlot: Long): Accounts {
        assertTrue(minSlot <= hash.slot)
        assertEquals(addresses.distinct(), addresses)
        return Accounts(hash.slot, addresses.associateWith(rows::get))
    }
    override suspend fun freshHash(minSlot: Long) = hash
    override suspend fun checkHash(hash: RecentHash, minSlot: Long) {
        assertEquals(this.hash, hash)
        if (expired) throw SendStop("expired")
    }
    override suspend fun expired(height: Long) = expired

    fun post(): Map<String, AccountInfo> = when (val tx = plan.order) {
        is ConfigProposal -> {
            val txBump = SquadsPda.transaction(id, tx.index).bump.toByte()
            val proposalBump = SquadsPda.proposal(id, tx.index).bump.toByte()
            val index = le(tx.index.toLong())
            val actions = if (wrongProposal) listOf(StoredConfigAction.SetTimeLock(1)) else tx.actions
            val config = disc("ConfigTransaction") + pk(id) + pk(actor.value) + index +
                txBump + ConfigBuilder.payload(actions)
            val proposal = disc("Proposal") + pk(id) + index + byteArrayOf(1) + le(1_800_000_000L) + proposalBump + ByteArray(12)
            mapOf(
                actor.value to transfer.account(actor.value, 1_000_000_000L - 5_000L - 7_000_000L),
                id to rosterRow(roster.copy(transactionIndex = tx.index)),
                tx.transactionAddress to transfer.account(tx.transactionAddress, 4_000_000L, SquadsAccounts.PROGRAM_ID, config),
                tx.proposalAddress to transfer.account(tx.proposalAddress, 3_000_000L, SquadsAccounts.PROGRAM_ID, proposal),
            )
        }
        is SquadronCreation -> {
            val members = tx.members.map { m ->
                StoredMember(m.key.value, StoredPermissions((if (m.initiate) 1 else 0) +
                    (if (m.vote) 2 else 0) + (if (m.execute) 4 else 0)))
            }
            val next = MultisigAccount(tx.createKey, NATIVE, tx.threshold, tx.timeLockSeconds, "0", "0",
                tx.rentCollector, GovernancePda.multisig(tx.createKey).bump, members)
            mapOf(
                actor.value to transfer.account(actor.value, 1_000_000_000L - 10_000L - 9_000_000L - fees.fee.toLong()),
                tx.multisig to rosterRow(next),
                payee to transfer.account(payee, 2_000_000L + fees.fee.toLong()),
            )
        }
    }

    override suspend fun simulate(tx: UnsignedTransaction, addresses: List<String>, minSlot: Long): Pair<Simulated, Simulated> {
        simulations++
        assertContentEquals(plan.order.transaction(hash.hash).wire, tx.wire)
        val after = post()
        assertEquals(after.keys, addresses.toSet())
        val network = if (plan.order is ConfigProposal) 5000L else 10_000L
        val result = Simulated(network.toBigInteger(), Accounts(hash.slot, after))
        return result to if (badFee) result.copy(fee = (network + 1).toBigInteger()) else result
    }

    override fun load(key: JournalKey) = journal?.takeIf { it.key == key }
    override fun replace(key: JournalKey, expected: GovernanceAttempt?, next: GovernanceAttempt?) {
        assertEquals(expected, load(key))
        if (badStorage) throw SendStop("storage")
        journal = next?.let { GovernanceAttempt.decode(key, it.encode()) }
        if (next?.signature != null) afterSave()
    }

    override suspend fun sign(envelope: GovernanceEnvelope, active: () -> Boolean, recheck: suspend () -> Boolean): SignOutcome {
        walletCalls++
        assertNotNull(journal)
        assertEquals(plan.order.intent(), envelope.order.intent())
        beforeRelease()
        if (!bypass && (!recheck() || !active())) return SignOutcome.Refused("declarationMismatch", "stale")
        releases++
        wallet?.let { return it }
        val signed = owner.signTransaction(envelope.wire())
        val signature = Base58.encode(signed.copyOfRange(1, 65))
        if (tamper) signed[65] = (signed[65].toInt() xor 1).toByte()
        afterSignature()
        return SignOutcome.Signed(signed, signature)
    }

    override suspend fun sendSigned(bytes: ByteArray): SendResult {
        broadcasts++
        assertEquals(requireNotNull(journal).signature?.value, Base58.encode(bytes.copyOfRange(1, 65)))
        if (publish) rows.putAll(post())
        return result ?: SendResult.Sent(assertNotNull(journal?.signature))
    }
    override suspend fun status(signature: Sig, expires: Long) = status ?:
        SignatureCheckResult.Landed(SignatureStatus(signature, hash.slot, Commitment.V_confirmed, null))
}
